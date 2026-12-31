// Bounded, abort-safe child-process execution primitives for ffmpeg/ffprobe and similar media tools.
// Every primitive settles only after child close so callers can safely clean up temp files after abort or failure.
import { execFile, spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process"
import { basename } from "node:path"
import type { Readable } from "node:stream"

export const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024
export const DEFAULT_MAX_STREAMED_BYTES = 512 * 1024 * 1024
export const DEFAULT_MAX_LINE_CHARS = 64 * 1024
export const DEFAULT_MAX_STDERR_TAIL_CHARS = 4000
export const DEFAULT_KILL_GRACE_MS = 2000

export type MediaProcessErrorKind = "exit" | "timeout" | "max-buffer" | "stream-limit" | "spawn"

export type MediaProcessExit = {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

export type MediaProcessOptions = {
  readonly cwd?: string
  readonly signal?: AbortSignal
  /** Wall-clock timeout in milliseconds; must be a finite positive number when set. */
  readonly timeoutMs?: number
  /** Milliseconds between SIGTERM and SIGKILL escalation on abort, timeout, or caller failure. Default: 2000. */
  readonly killGraceMs?: number
}

export type RunMediaCommandOptions = MediaProcessOptions & {
  /** Maximum captured bytes per stream (stdout and stderr independently). Default: 8 MiB. */
  readonly maxBufferBytes?: number
}

export type MediaCommandResult = {
  readonly stdout: string
  readonly stderr: string
}

export type StreamMediaLinesOptions = MediaProcessOptions & {
  /** Which stream is split into lines and passed to `onLine`. Default: "stdout". */
  readonly stream?: "stdout" | "stderr"
  /** Maximum total bytes accepted from the streamed output. Default: 512 MiB. */
  readonly maxStreamedBytes?: number
  /** Maximum characters permitted in any single line. Default: 64 KiB. */
  readonly maxLineChars?: number
  /** Maximum stderr characters retained for error reporting. Default: 4000. */
  readonly maxStderrTailChars?: number
}

export type ManagedMediaProcess = {
  readonly child: ChildProcessByStdio<null, Readable, Readable>
  readonly stdout: Readable
  readonly stderr: Readable
  /** Records the first error, escalates SIGTERM -> SIGKILL, resumes streams, and causes `done` to reject after close. */
  readonly fail: (error: unknown) => void
  /** Returns whether termination/failure has already been triggered. */
  readonly isFailed: () => boolean
  /** Settles only after the child closes (or immediately when spawn fails before creating a PID). */
  readonly done: Promise<MediaProcessExit>
}

export class MediaProcessError extends Error {
  readonly kind: MediaProcessErrorKind
  readonly binary: string
  readonly exitCode: number | null
  readonly exitSignal: NodeJS.Signals | null
  readonly stderr: string
  readonly code?: string

  constructor(
    message: string,
    details: {
      readonly kind: MediaProcessErrorKind
      readonly binary: string
      readonly exitCode?: number | null
      readonly exitSignal?: NodeJS.Signals | null
      readonly stderr?: string
      readonly code?: string
      readonly cause?: unknown
    },
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = "MediaProcessError"
    this.kind = details.kind
    this.binary = details.binary
    this.exitCode = details.exitCode === undefined ? null : details.exitCode
    this.exitSignal = details.exitSignal === undefined ? null : details.exitSignal
    this.stderr = details.stderr === undefined ? "" : details.stderr
    if (details.code !== undefined) this.code = details.code
  }
}

function createAbortError(reason?: unknown): Error {
  const error = new Error("The operation was aborted", reason === undefined ? undefined : { cause: reason })
  error.name = "AbortError"
  ;(error as Error & { code: string }).code = "ABORT_ERR"
  return error
}

function assertPositiveFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${label} must be a finite positive number`)
  }
  return value
}

function assertPositiveSafeInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`)
  }
  return value
}

function assertNonNegativeFinite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite non-negative number`)
  }
  return value
}

/** Formats a non-zero child exit with the trailing stderr lines, matching media-prep and visual-diff diagnostics. */
export function mediaExitError(binary: string, stderr: string, exit: MediaProcessExit): MediaProcessError {
  const detail = stderr.trim().split("\n").slice(-4).join("\n").slice(-800)
  const fallback = `exit ${exit.code === null ? exit.signal : exit.code}`
  return new MediaProcessError(`${basename(binary)} failed: ${detail === "" ? fallback : detail}`, {
    kind: "exit",
    binary,
    exitCode: exit.code,
    exitSignal: exit.signal,
    stderr,
  })
}

const TASKKILL_TIMEOUT_MS = 5000

type TaskkillRunner = (args: readonly string[], done: (error: unknown) => void) => void

const runTaskkill: TaskkillRunner = (args, done) => {
  execFile("taskkill", [...args], { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS }, error => done(error))
}

/**
 * Ends a Windows process and its descendants, which `child.kill` alone would leave running with the output pipes open.
 * The child is killed on its own only when taskkill fails, because the tree cannot be found once its root is gone.
 */
export function killWindowsProcessTree(child: Pick<ChildProcess, "pid" | "kill">, taskkill: TaskkillRunner = runTaskkill): void {
  if (child.pid === undefined) return
  taskkill(["/PID", String(child.pid), "/T", "/F"], error => {
    if (error === null) return
    try { child.kill("SIGKILL") } catch {}
  })
}

/**
 * Spawns a media subprocess with shared abort, timeout, SIGTERM -> SIGKILL escalation, and close-only settlement.
 * Leaves `stdout` and `stderr` unconsumed so callers (such as binary frame/timestamp synchronizers) can attach
 * their own handlers without duplicating signal, timeout, or teardown plumbing.
 */
export function spawnMediaProcess(
  binary: string,
  args: readonly string[],
  options: MediaProcessOptions = {},
): ManagedMediaProcess {
  if (typeof binary !== "string" || binary.trim() === "") {
    throw new Error("spawnMediaProcess requires a non-empty binary path")
  }
  const timeoutMs = options.timeoutMs === undefined ? undefined : assertPositiveFinite(options.timeoutMs, "timeoutMs")
  const killGraceMs = options.killGraceMs === undefined ? DEFAULT_KILL_GRACE_MS : assertNonNegativeFinite(options.killGraceMs, "killGraceMs")
  const { signal, cwd } = options

  if (signal?.aborted) {
    throw createAbortError(signal.reason)
  }

  const child = spawn(binary, [...args], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  })

  let failed = false
  let failure: unknown
  let exited = false
  let closed = false
  let settled = false
  let terminating = false
  let timeoutTimer: NodeJS.Timeout | undefined
  let killTimer: NodeJS.Timeout | undefined

  const clearTimers = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  }

  const terminate = () => {
    if (terminating || exited || closed || child.pid === undefined) return
    terminating = true
    // Windows has no graceful signal, so there is no grace period to wait out.
    if (process.platform === "win32") {
      killWindowsProcessTree(child)
      return
    }
    if (killGraceMs === 0) {
      try { child.kill("SIGKILL") } catch {}
      return
    }
    try { child.kill("SIGTERM") } catch {}
    killTimer = setTimeout(() => {
      killTimer = undefined
      if (!exited && !closed) {
        try { child.kill("SIGKILL") } catch {}
      }
    }, killGraceMs)
    killTimer.unref()
  }

  let resolveDone!: (exit: MediaProcessExit) => void
  let rejectDone!: (error: unknown) => void
  const done = new Promise<MediaProcessExit>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })

  const cleanup = () => {
    clearTimers()
    if (signal !== undefined) signal.removeEventListener("abort", onAbort)
  }

  const fail = (error: unknown) => {
    if (failed) return
    failed = true
    failure = error
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    terminate()
    // Drain paused pipes so a child blocked on a full pipe can still close cleanly.
    child.stdout.resume()
    child.stderr.resume()
  }

  const onAbort = () => {
    fail(createAbortError(signal?.reason))
  }

  if (signal !== undefined) {
    signal.addEventListener("abort", onAbort, { once: true })
  }

  if (timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined
      fail(new MediaProcessError(`${basename(binary)} timed out after ${timeoutMs} ms`, {
        kind: "timeout",
        binary,
      }))
    }, timeoutMs)
    timeoutTimer.unref()
  }

  child.on("exit", () => {
    exited = true
    clearTimers()
  })

  child.on("error", error => {
    const errno = (error as NodeJS.ErrnoException).code
    const wrapped = new MediaProcessError(error.message, {
      kind: "spawn",
      binary,
      code: errno,
      cause: error,
    })
    fail(wrapped)
    if (child.pid === undefined && !settled) {
      settled = true
      cleanup()
      rejectDone(failure)
    }
  })

  child.on("close", (code, exitSignal) => {
    closed = true
    exited = true
    if (settled) return
    settled = true
    cleanup()
    if (failed) {
      rejectDone(failure)
      return
    }
    resolveDone({ code, signal: exitSignal })
  })

  return {
    child,
    stdout: child.stdout,
    stderr: child.stderr,
    fail,
    isFailed: () => failed,
    done,
  }
}

/** Runs a media command with bounded stdout/stderr capture, timeout/abort termination, and close-only settlement. */
export async function runMediaCommand(
  binary: string,
  args: readonly string[],
  options: RunMediaCommandOptions = {},
): Promise<MediaCommandResult> {
  const maxBufferBytes = options.maxBufferBytes === undefined
    ? DEFAULT_MAX_BUFFER_BYTES
    : assertPositiveSafeInteger(options.maxBufferBytes, "maxBufferBytes")

  const proc = spawnMediaProcess(binary, args, options)
  const stdoutChunks: Buffer[] = []
  const stderrChunks: Buffer[] = []
  let stdoutBytes = 0
  let stderrBytes = 0

  const overflow = () => new MediaProcessError(`${basename(binary)} produced more than ${maxBufferBytes} bytes of output`, {
    kind: "max-buffer",
    binary,
  })

  proc.stdout.on("data", (chunk: Buffer) => {
    if (proc.isFailed()) return
    stdoutBytes += chunk.length
    if (stdoutBytes > maxBufferBytes) {
      proc.fail(overflow())
      return
    }
    stdoutChunks.push(chunk)
  })

  proc.stderr.on("data", (chunk: Buffer) => {
    if (proc.isFailed()) return
    stderrBytes += chunk.length
    if (stderrBytes > maxBufferBytes) {
      proc.fail(overflow())
      return
    }
    stderrChunks.push(chunk)
  })

  const exit = await proc.done
  const stdout = Buffer.concat(stdoutChunks).toString("utf8")
  const stderr = Buffer.concat(stderrChunks).toString("utf8")
  if (exit.code !== 0) throw mediaExitError(binary, stderr, exit)
  return { stdout, stderr }
}

function withoutCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line
}

/** Streams lines from stdout (default) or stderr with byte/line caps, timeout/abort cleanup, and close-only settlement. */
export async function streamMediaLines(
  binary: string,
  args: readonly string[],
  onLine: (line: string) => void,
  options: StreamMediaLinesOptions = {},
): Promise<void> {
  const stream = options.stream === undefined ? "stdout" : options.stream
  if (stream !== "stdout" && stream !== "stderr") {
    throw new Error(`Invalid stream target: ${String(stream)}`)
  }
  const maxStreamedBytes = options.maxStreamedBytes === undefined
    ? DEFAULT_MAX_STREAMED_BYTES
    : assertPositiveSafeInteger(options.maxStreamedBytes, "maxStreamedBytes")
  const maxLineChars = options.maxLineChars === undefined
    ? DEFAULT_MAX_LINE_CHARS
    : assertPositiveSafeInteger(options.maxLineChars, "maxLineChars")
  const maxStderrTailChars = options.maxStderrTailChars === undefined
    ? DEFAULT_MAX_STDERR_TAIL_CHARS
    : assertPositiveSafeInteger(options.maxStderrTailChars, "maxStderrTailChars")

  const proc = spawnMediaProcess(binary, args, options)
  let pending = ""
  let stderrTail = ""
  let bytes = 0

  const handleChunk = (chunk: string) => {
    if (proc.isFailed()) return
    try {
      bytes += Buffer.byteLength(chunk, "utf8")
      const lines = (pending + chunk).split("\n")
      pending = lines.pop()!
      if (bytes > maxStreamedBytes || pending.length > maxLineChars || lines.some(line => line.length > maxLineChars)) {
        throw new MediaProcessError(`${basename(binary)} produced too much output`, {
          kind: "stream-limit",
          binary,
        })
      }
      for (const line of lines) onLine(withoutCarriageReturn(line))
    } catch (error) {
      proc.fail(error)
    }
  }

  if (stream === "stdout") {
    proc.stdout.setEncoding("utf8").on("data", handleChunk)
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-maxStderrTailChars)
    })
  } else {
    proc.stdout.resume()
    proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-maxStderrTailChars)
      handleChunk(chunk)
    })
  }

  const exit = await proc.done
  if (exit.code !== 0) throw mediaExitError(binary, stderrTail, exit)
  const last = withoutCarriageReturn(pending)
  if (last !== "") onLine(last)
}
