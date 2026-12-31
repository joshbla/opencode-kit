// Client side of one supervised SSH session: control lines, heartbeats, command output, and shutdown.

import { randomBytes } from "node:crypto"
import type { Writable } from "node:stream"
import { spawnSshSession, type SshTransportConfig } from "./remote-run-ssh.ts"
import { controlPrefix } from "./remote-run-supervisor.ts"

export interface ReadyInfo {
  remoteTip: string
  os: string
  arch: string
  leftoverSecretsRemoved: number
  otherCopies: Array<{ key: string; localWorktree: string }>
}

export interface DoneInfo {
  childRc: number
  secretsOk: boolean
  reason: string
}

export interface FetchReport {
  /** Exit code of the remote tar, or undefined unless the whole archive arrived. */
  archiveRc: number | undefined
  missing: Set<string>
  refused: Set<string>
}

export interface SupervisedSession {
  /** Each resolves to undefined if the session closes before reaching that point, so no wait can hang. */
  ready: Promise<ReadyInfo | undefined>
  running: Promise<true | undefined>
  /** The supervisor's last word: processes, secrets, --fetch archive, and lock are all dealt with. */
  done: Promise<DoneInfo | undefined>
  archived: Promise<number | undefined>
  closed: Promise<void>
  fetchReport: () => FetchReport
  /** Why the session failed before the command started. */
  failure: () => string
  send: (lines: string[]) => void
  /** Closes stdin, which tells the supervisor to stop and clean up, and waits at most graceMs for that. */
  end: (graceMs?: number) => Promise<void>
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const PREPARE_TIMEOUT_MS = 30_000
// Covers the supervisor's TERM-then-KILL grace periods and secret removal.
const END_GRACE_MS = 15_000

// Splits control lines out of a stream. Other output may end without a newline, so a control line can start
// anywhere; only bytes that could still become a prefix are held until more arrive.
function controlSplitter(
  prefix: string,
  onBytes: (bytes: Buffer) => void,
  onControl: (line: string) => void,
): (chunk: Buffer, final?: boolean) => void {
  const marker = Buffer.from(prefix)
  let pending = Buffer.alloc(0)
  const heldLength = () => {
    let length = Math.min(marker.length - 1, pending.length)
    while (length > 0 && !pending.subarray(pending.length - length).equals(marker.subarray(0, length))) length--
    return length
  }
  const pass = (end: number) => {
    if (end > 0) onBytes(pending.subarray(0, end))
    pending = pending.subarray(end)
  }
  return (chunk, final = false) => {
    pending = Buffer.concat([pending, chunk])
    for (;;) {
      const at = pending.indexOf(marker)
      const end = at === -1 ? -1 : pending.indexOf("\n", at)
      if (end === -1) return pass(final ? pending.length : at === -1 ? pending.length - heldLength() : at)
      const line = pending.toString("utf8", at + marker.length, end)
      pass(at)
      pending = pending.subarray(end - at + 1)
      onControl(line)
    }
  }
}

export function startSupervisedSession(options: {
  alias: string
  script: string
  stdout: Writable
  stderr: Writable
  onArchive: (bytes: Buffer) => void
  heartbeatIntervalMs: number
  sshConfig?: SshTransportConfig
}): SupervisedSession {
  const { alias, stdout, stderr } = options
  const child = spawnSshSession(alias, options.script, options.sshConfig)
  const token = randomBytes(16).toString("hex")
  const prefix = controlPrefix(token)
  const diagnostics: string[] = []
  const otherCopies: ReadyInfo["otherCopies"] = []
  const fetchReport: FetchReport = { archiveRc: undefined, missing: new Set(), refused: new Set() }
  let commandRunning = false
  let archiving = false

  const closed = deferred<void>()
  const ready = deferred<ReadyInfo | undefined>()
  const running = deferred<true | undefined>()
  const done = deferred<DoneInfo | undefined>()
  const archived = deferred<number | undefined>()

  const send = (lines: string[]) => {
    if (child.stdin.writable) child.stdin.write(lines.map(line => `${line}\n`).join(""))
  }

  const splitStderr = controlSplitter(
    prefix,
    bytes => {
      if (commandRunning) stderr.write(bytes)
      else diagnostics.push(...bytes.toString("utf8").split("\n").filter(line => line.trim().length > 0))
    },
    line => {
      const [kind, ...fields] = line.split(":")
      const rest = fields.join(":")
      if (kind === "COPY") {
        const [key, localWorktree] = rest.split("\t")
        otherCopies.push({ key, localWorktree })
      } else if (kind === "READY") {
        clearTimeout(prepareTimer)
        const [remoteTip, os, arch, leftovers] = fields
        ready.resolve({ remoteTip, os, arch, leftoverSecretsRemoved: Number(leftovers), otherCopies })
      } else if (kind === "LOCKED") {
        diagnostics.unshift(`this copy is locked by ${rest}`)
      } else if (kind === "BUSY") {
        const [live, max] = fields
        diagnostics.unshift(`overloaded: ${live} other active run(s) reach maxActiveRuns ${max}. Run this elsewhere or defer it.`)
      } else if (kind === "NOTE") {
        stderr.write(`remote-run: ${rest}\n`)
      } else if (kind === "RUNNING") {
        commandRunning = true
        running.resolve(true)
      } else if (kind === "MISSING") {
        fetchReport.missing.add(rest)
      } else if (kind === "REFUSED") {
        fetchReport.refused.add(rest)
      } else if (kind === "DONE") {
        const [childRc, secretsOk, reason] = fields
        if (!commandRunning && reason !== "setup_failed") diagnostics.push(`the target ended the session (${reason})`)
        done.resolve({ childRc: Number(childRc), secretsOk: secretsOk === "1", reason })
      }
    },
  )
  // Command output until ARCHIVE, then the --fetch tar until END.
  const splitStdout = controlSplitter(
    prefix,
    bytes => { if (archiving) options.onArchive(bytes); else stdout.write(bytes) },
    line => {
      archiving = line === "ARCHIVE"
      if (!archiving) {
        fetchReport.archiveRc = Number(line.slice("END:".length))
        archived.resolve(fetchReport.archiveRc)
      }
    },
  )

  const prepareTimer = setTimeout(() => {
    diagnostics.unshift("timed out preparing the remote copy")
    child.kill()
  }, PREPARE_TIMEOUT_MS)
  const heartbeat = setInterval(() => send(["hb"]), options.heartbeatIntervalMs)

  child.stdout.on("data", (chunk: Buffer) => splitStdout(chunk))
  child.stderr.on("data", (chunk: Buffer) => splitStderr(chunk))
  // A write to a session that already ended is reported through "close".
  child.stdin.on("error", () => {})
  child.on("error", error => {
    diagnostics.push(error.message)
    closed.resolve()
  })
  // A process that escaped cleanup can hold the output pipes open after ssh itself has exited.
  child.on("exit", () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 1_000).unref())
  child.on("close", code => {
    splitStdout(Buffer.alloc(0), true)
    splitStderr(Buffer.alloc(0), true)
    if (diagnostics.length === 0) diagnostics.push(`ssh exited ${String(code)}`)
    closed.resolve()
  })
  void closed.promise.then(() => {
    clearTimeout(prepareTimer)
    clearInterval(heartbeat)
    ready.resolve(undefined)
    running.resolve(undefined)
    done.resolve(undefined)
    archived.resolve(undefined)
  })
  send([token])

  return {
    ready: ready.promise,
    running: running.promise,
    done: done.promise,
    archived: archived.promise,
    closed: closed.promise,
    fetchReport: () => fetchReport,
    failure: () => `${alias}: ${diagnostics[0]}`,
    send,
    end: async (graceMs = END_GRACE_MS) => {
      child.stdin.end()
      const killTimer = setTimeout(() => child.kill(), graceMs)
      await closed.promise
      clearTimeout(killTimer)
    },
  }
}
