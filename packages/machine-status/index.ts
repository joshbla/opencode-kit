// Direct, service-independent machine load and process-memory snapshot for the
// `machine-status` CLI. Reuses machine-load probes and process-ownership
// environment-tag verification without depending on the OpenCode service.

import { spawn, type ChildProcess } from "node:child_process"
import { open as openFile } from "node:fs/promises"
import { cpus, freemem, loadavg, totalmem } from "node:os"
import {
  classifyProcess,
  cpuTimes,
  descendants,
  isEscapeCandidateRoot,
  meminfoSignal,
  psArguments,
  psIdentities,
  psi,
  tasklistProcesses,
  swapUsage,
  vmStat,
  WITHHELD_NAME,
  type BreakdownProcess,
  type ProcessCategory,
} from "@opencode-kit/machine-guard/probes"
import {
  applyFootprints,
  parseFootprints,
  verifyFootprintHelper,
  type FootprintHelper,
  type Footprints,
} from "@opencode-kit/machine-guard/footprint"
import {
  extractLinuxSessionTag,
  parseDarwinHelperOutput,
  verifyDarwinHelper,
  type VerifyDarwinHelperResult,
} from "@opencode-kit/machine-guard/process-scan"

const MB = 1024 * 1024
const DEFAULT_MAX_BUFFER = 16 * MB
export const MAX_PROC_TEXT_BYTES = 256 * 1024
export const MAX_ENVIRON_BYTES = 1 * MB
const PID_BATCH_SIZE = 200
const LINUX_ENV_CONCURRENCY = 24
const MAX_SESSIONS_SHOWN = 8
const OTHER_TOP_LIMIT = 4

export const DEFAULT_TIMEOUTS = {
  deadlineMs: 3_500,
  sampleWindowMs: 1_000,
  sysctlMs: 2_000,
  vmstatMs: 2_000,
  psMs: 2_000,
  envMs: 2_000,
  killGraceMs: 150,
} as const

export type Timeouts = {
  deadlineMs: number
  sampleWindowMs: number
  sysctlMs: number
  vmstatMs: number
  psMs: number
  envMs: number
  killGraceMs: number
}

export class TimeoutError extends Error {
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`Timed out after ${timeoutMs} ms`)
    this.name = "TimeoutError"
    this.timeoutMs = timeoutMs
  }
}

export type Reading<T> =
  | { status: "ok"; value: T }
  | { status: "timeout"; timeoutMs: number }
  | { status: "error"; reason: string }

export type ArgsStatus =
  | { status: "ok" }
  | { status: "timeout"; timeoutMs: number }
  | { status: "error"; reason: string }

export type DarwinMemorySnapshot = {
  platform: "darwin"
  kernelLevel: Reading<number>
  availablePercent: Reading<number>
  swap: Reading<{ swapUsedMB: number; swapTotalMB: number }>
  paging: Reading<{ swapinMBps: number; swapoutMBps: number; elapsedMs: number }>
}

export type LinuxMemorySnapshot = {
  platform: "linux"
  psi: Reading<{ some: number; full: number | undefined }>
  meminfo: Reading<{ availablePercent: number; availableMB: number; swapUsedMB?: number; swapTotalMB?: number }>
  paging: Reading<{ swapinPagesPerSec: number; swapoutPagesPerSec: number; elapsedMs: number }>
}

type WindowsPaging = { commitMB: number; limitMB: number; pagefileMB: number; allocatedMB: number }
export type WindowsMemorySnapshot = {
  platform: "win32"
  availableMB: number
  usedMB: number | undefined
  paging: Reading<WindowsPaging>
}

export type UnsupportedMemorySnapshot = {
  platform: Exclude<NodeJS.Platform, "darwin" | "linux" | "win32">
}

export type MemorySnapshot = DarwinMemorySnapshot | LinuxMemorySnapshot | WindowsMemorySnapshot | UnsupportedMemorySnapshot

export type CpuSnapshot = {
  busyPercent: number | undefined
  elapsedMs: number | undefined
  load1m: number | undefined
  cores: number | undefined
  queuePerCore: number | undefined
  linuxPsi?: Reading<{ some: number; full: number | undefined }>
}

export type CategoryTotals = {
  category: ProcessCategory
  memoryMB: number
  count: number
  agentMemoryMB: number
  agentCount: number
  otherMemoryMB: number
  otherCount: number
  unattributedMemoryMB: number
  unattributedCount: number
}

export type SessionCategorySummary = {
  category: ProcessCategory
  memoryMB: number
  count: number
}

export type SessionMemorySummary = {
  sessionID: string
  memoryMB: number
  count: number
  categories: SessionCategorySummary[]
}

export type InspectedTag = {
  owner: string | undefined
  envVerified: boolean
  exePath?: string
}

/** How process memory was measured. `rssCount`: processes macOS would not report a footprint for. */
export type MemorySource =
  | { metric: "footprint"; rssCount: number }
  | { metric: "rss"; footprint: "not used on this platform" }
  | { metric: "rss"; footprint: Exclude<Reading<never>, { status: "ok" }> }

export type ProcessSummary = {
  memorySource: MemorySource
  totalMemoryMB: number
  agentMemoryMB: number
  otherMemoryMB: number
  otherCount: number
  unattributedMemoryMB: number
  unattributedCount: number
  categories: CategoryTotals[]
  otherTop: { name: string; memoryMB: number; count: number }[]
  argsStatus: ArgsStatus
  sessions: Reading<{
    items: SessionMemorySummary[]
    unreadableEnvCount: number
  }>
}

export type MachineStatusReport = {
  platform: NodeJS.Platform
  totalRamMB: number | undefined
  cores: number | undefined
  deadlineMs: number
  deadlineExceeded: boolean
  memory: MemorySnapshot
  cpu: CpuSnapshot
  processes: Reading<ProcessSummary>
}

export type ExecResult = { stdout: string; stderr: string }
export type ExecOptions = {
  timeoutMs: number
  maxBuffer?: number
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
}
export type ExecFn = (
  file: string,
  args: readonly string[],
  options: ExecOptions,
) => Promise<ExecResult>

export type ReadTextFileFn = (
  path: string,
  options?: { maxBytes?: number; signal?: AbortSignal },
) => Promise<string>

export type MachineStatusDeps = {
  platform?: NodeJS.Platform
  uid?: number | undefined
  selfPid?: number
  timeouts?: Partial<Timeouts>
  childTracker?: ChildTracker
  exec?: ExecFn
  readTextFile?: ReadTextFileFn
  readCpuTimes?: () => { busy: number; total: number }
  readLoadAvg1m?: () => number
  readCores?: () => number
  readAvailableMB?: () => number
  readTotalRamMB?: () => number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  verifyDarwinHelper?: () => Promise<VerifyDarwinHelperResult>
  verifyFootprintHelper?: () => Promise<FootprintHelper>
}

const EXCLUDED_KERNEL_NAMES = new Set(["opencode-cli", "opencode-pty", "opencode-server", "opencode", "antigravity"])
const EXCLUDED_APP_BUNDLE = /^(?:\/[^\0\n]*\/)?(?:OpenCode(?:\s+V\d+)?|Antigravity)\.app\/Contents\//i

const CATEGORY_LABELS: Readonly<Record<ProcessCategory, string>> = {
  service: "OpenCode service",
  claude: "Claude",
  agy: "Antigravity",
  browser: "browser",
  buildTest: "build/test",
  devServer: "dev server",
  mcp: "MCP",
  pkgInstall: "pkg install",
  shell: "shell",
  other: "other",
}

const KERNEL_PRESSURE_LABELS: Readonly<Record<number, string>> = {
  1: "normal",
  2: "warning",
  4: "critical",
}

function isTimeoutError(error: unknown): error is TimeoutError {
  if (error instanceof TimeoutError) return true
  if (error === null || typeof error !== "object") return false
  const e = error as { name?: unknown; code?: unknown }
  return e.name === "AbortError" || e.code === "ETIMEDOUT" || e.code === "ABORT_ERR"
}

function timeoutMsFromError(error: unknown, fallbackMs: number): number {
  return error instanceof TimeoutError ? error.timeoutMs : fallbackMs
}

function psEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", LANG: "C" }
}

// ---- Tracked child processes with SIGTERM -> SIGKILL escalation ----

type TrackedChild = {
  child: ChildProcess
  exited: boolean
  termSent: boolean
  killTimer: ReturnType<typeof setTimeout> | undefined
  exitPromise: Promise<void>
}

export class ChildTracker {
  private readonly children = new Set<TrackedChild>()
  private readonly killGraceMs: number

  constructor(killGraceMs: number = DEFAULT_TIMEOUTS.killGraceMs) {
    this.killGraceMs = killGraceMs
  }

  track(child: ChildProcess): TrackedChild {
    let resolveExit!: () => void
    const exitPromise = new Promise<void>(resolve => {
      resolveExit = resolve
    })
    const entry: TrackedChild = {
      child,
      exited: false,
      termSent: false,
      killTimer: undefined,
      exitPromise,
    }
    this.children.add(entry)
    const markExited = () => {
      if (entry.exited) return
      entry.exited = true
      if (entry.killTimer !== undefined) {
        clearTimeout(entry.killTimer)
        entry.killTimer = undefined
      }
      this.children.delete(entry)
      resolveExit()
    }
    child.once("exit", markExited)
    child.once("error", markExited)
    return entry
  }

  terminate(entry: TrackedChild): void {
    if (entry.exited) return
    if (!entry.termSent) {
      entry.termSent = true
      try {
        entry.child.kill("SIGTERM")
      } catch {
        // Process already exited or cannot be signaled.
      }
    }
    if (entry.killTimer === undefined) {
      entry.killTimer = setTimeout(() => {
        entry.killTimer = undefined
        this.forceKill(entry)
      }, this.killGraceMs)
      entry.killTimer.unref()
    }
  }

  forceKill(entry: TrackedChild): void {
    if (entry.exited) return
    if (entry.killTimer !== undefined) {
      clearTimeout(entry.killTimer)
      entry.killTimer = undefined
    }
    try {
      entry.child.kill("SIGKILL")
    } catch {
      // Process already exited.
    }
  }

  /** Terminates every still-running tracked child: sends SIGTERM, waits up to
   * `killGraceMs` for clean exit, then escalates remaining survivors to SIGKILL. */
  async terminateAll(): Promise<void> {
    const alive = [...this.children].filter(entry => !entry.exited)
    if (alive.length === 0) return

    for (const entry of alive) this.terminate(entry)

    let graceTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(alive.map(entry => entry.exitPromise)),
      new Promise<void>(resolve => {
        graceTimer = setTimeout(resolve, this.killGraceMs)
      }),
    ])
    if (graceTimer !== undefined) clearTimeout(graceTimer)

    const survivors = alive.filter(entry => !entry.exited)
    if (survivors.length === 0) return
    for (const entry of survivors) this.forceKill(entry)

    let reapTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(survivors.map(entry => entry.exitPromise)),
      new Promise<void>(resolve => {
        reapTimer = setTimeout(resolve, 50)
      }),
    ])
    if (reapTimer !== undefined) clearTimeout(reapTimer)
  }
}

export function createTrackedExec(tracker: ChildTracker): ExecFn {
  return (file, args, options) => {
    if (options.signal?.aborted) {
      const reason = options.signal.reason
      return Promise.reject(reason instanceof TimeoutError ? reason : new TimeoutError(options.timeoutMs))
    }
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER
    return new Promise<ExecResult>((resolve, reject) => {
      let settled = false
      const child = spawn(file, [...args], trackedSpawnOptions(options.env))
      const entry = tracker.track(child)
      const chunks: Buffer[] = []
      let totalBytes = 0
      let timer: ReturnType<typeof setTimeout> | undefined

      const cleanupListeners = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        options.signal?.removeEventListener("abort", onAbort)
      }

      const fail = (error: Error, killChild: boolean) => {
        if (settled) return
        settled = true
        cleanupListeners()
        if (killChild) {
          child.stdout?.destroy()
          tracker.terminate(entry)
        }
        reject(error)
      }

      const onAbort = () => {
        const reason = options.signal?.reason
        fail(reason instanceof TimeoutError ? reason : new TimeoutError(options.timeoutMs), true)
      }

      options.signal?.addEventListener("abort", onAbort, { once: true })

      timer = setTimeout(() => {
        fail(new TimeoutError(options.timeoutMs), true)
      }, options.timeoutMs)
      timer.unref()

      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return
        totalBytes += chunk.length
        if (totalBytes > maxBuffer) {
          fail(new Error(`stdout exceeded ${maxBuffer} bytes`), true)
          return
        }
        chunks.push(chunk)
      })

      child.once("error", error => {
        fail(error, false)
      })

      child.once("close", (code, sig) => {
        if (settled) return
        settled = true
        cleanupListeners()
        if (code === 0 && sig === null) {
          resolve({ stdout: Buffer.concat(chunks, totalBytes).toString("utf8"), stderr: "" })
        } else {
          reject(new Error(`${file} exited with ${sig !== null ? `signal ${sig}` : `code ${code}`}`))
        }
      })
    })
  }
}

export function trackedSpawnOptions(env: NodeJS.ProcessEnv | undefined) {
  return {
    env,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
    windowsHide: true,
  }
}

/** Reads a text file (including zero-stat Linux `/proc` files) in chunks up to
 * `maxBytes`, aborting promptly if `signal` fires or the cap is exceeded. */
export async function readTextFileCapped(
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) {
    const reason = signal.reason
    throw reason instanceof Error ? reason : new TimeoutError(0)
  }
  const handle = await openFile(filePath, "r")
  try {
    const chunks: Buffer[] = []
    let totalBytes = 0
    const chunkSize = Math.min(64 * 1024, maxBytes + 1)
    while (true) {
      if (signal?.aborted) {
        const reason = signal.reason
        throw reason instanceof Error ? reason : new TimeoutError(0)
      }
      const remaining = maxBytes - totalBytes + 1
      const toRead = Math.min(chunkSize, remaining)
      const buf = Buffer.allocUnsafe(toRead)
      const { bytesRead } = await handle.read(buf, 0, toRead, null)
      if (bytesRead === 0) break
      totalBytes += bytesRead
      if (totalBytes > maxBytes) {
        throw new Error(`File exceeded ${maxBytes} bytes`)
      }
      chunks.push(buf.subarray(0, bytesRead))
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8")
  } finally {
    await handle.close().catch(() => {})
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise<void>(resolve => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

async function sleepOrAbort(
  ms: number,
  signal: AbortSignal,
  sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>,
): Promise<boolean> {
  if (signal.aborted) return false
  if (ms <= 0) return true
  return await new Promise<boolean>(resolve => {
    let settled = false
    const done = (completed: boolean) => {
      if (settled) return
      settled = true
      signal.removeEventListener("abort", onAbort)
      resolve(completed)
    }
    const onAbort = () => done(false)
    signal.addEventListener("abort", onAbort, { once: true })
    sleepFn(ms, signal).then(
      () => done(!signal.aborted),
      () => done(false),
    )
  })
}

function abortReasonAsTimeout(signal: AbortSignal, fallbackMs: number): TimeoutError {
  return signal.reason instanceof TimeoutError ? signal.reason : new TimeoutError(fallbackMs)
}

async function raceAbort<T>(work: Promise<T>, signal: AbortSignal, fallbackMs: number): Promise<T> {
  if (signal.aborted) throw abortReasonAsTimeout(signal, fallbackMs)
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = () => {
      if (settled) return
      settled = true
      reject(abortReasonAsTimeout(signal, fallbackMs))
    }
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      value => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      error => {
        if (settled) return
        settled = true
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}

async function raceWithTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parentSignal: AbortSignal,
): Promise<T> {
  if (parentSignal.aborted) throw abortReasonAsTimeout(parentSignal, timeoutMs)
  const opController = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const onParentAbort = () => {
    opController.abort(abortReasonAsTimeout(parentSignal, timeoutMs))
  }
  parentSignal.addEventListener("abort", onParentAbort, { once: true })

  try {
    return await Promise.race([
      work(opController.signal),
      new Promise<never>((_, reject) => {
        const onOpAbort = () => reject(abortReasonAsTimeout(opController.signal, timeoutMs))
        opController.signal.addEventListener("abort", onOpAbort, { once: true })
        timer = setTimeout(() => {
          opController.abort(new TimeoutError(timeoutMs))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    parentSignal.removeEventListener("abort", onParentAbort)
  }
}

async function captureReading<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  errorReason: string,
  parentSignal: AbortSignal,
): Promise<Reading<T>> {
  try {
    const value = await raceWithTimeout(work, timeoutMs, parentSignal)
    return { status: "ok", value }
  } catch (error) {
    if (isTimeoutError(error)) return { status: "timeout", timeoutMs: timeoutMsFromError(error, timeoutMs) }
    return { status: "error", reason: errorReason }
  }
}

// ---- Linux extra parsers ----

export function parseLinuxSwapFromMeminfo(text: string): { swapUsedMB: number; swapTotalMB: number } | undefined {
  const total = /^SwapTotal:\s+(\d+)\s+kB/m.exec(text)
  const free = /^SwapFree:\s+(\d+)\s+kB/m.exec(text)
  if (total === null || free === null) return undefined
  const totalKB = Number(total[1])
  const freeKB = Number(free[1])
  if (!Number.isFinite(totalKB) || !Number.isFinite(freeKB) || freeKB > totalKB) return undefined
  return { swapTotalMB: totalKB / 1024, swapUsedMB: (totalKB - freeKB) / 1024 }
}

export function parseLinuxVmstatSwap(text: string): { pswpin: number; pswpout: number } | undefined {
  const swapin = /^pswpin\s+(\d+)$/m.exec(text)
  const swapout = /^pswpout\s+(\d+)$/m.exec(text)
  if (swapin === null || swapout === null) return undefined
  return { pswpin: Number(swapin[1]), pswpout: Number(swapout[1]) }
}

// ---- Process attribution and grouping ----

function normalizedName(name: string): string {
  return name.trim().replace(/^-/, "").toLowerCase()
}

function isExcludedSessionHost(proc: BreakdownProcess, exePath?: string): boolean {
  if (EXCLUDED_KERNEL_NAMES.has(normalizedName(proc.kernelName))) return true
  if (exePath !== undefined && EXCLUDED_APP_BUNDLE.test(exePath)) return true
  if (proc.args !== undefined && EXCLUDED_APP_BUNDLE.test(proc.args)) return true
  return false
}

export function attributeProcesses(
  list: readonly BreakdownProcess[],
  options: {
    uid: number | undefined
    selfPid: number
    inspected?: ReadonlyMap<number, InspectedTag>
  },
): {
  filtered: BreakdownProcess[]
  agentPids: Set<number>
  sessionByPid: Map<number, string>
} {
  const selfTree = descendants(list, options.selfPid)
  selfTree.add(options.selfPid)
  const filtered = list.filter(proc => !selfTree.has(proc.pid))

  const byPid = new Map(filtered.map(proc => [proc.pid, proc]))
  const children = new Map<number, BreakdownProcess[]>()
  for (const proc of filtered) {
    const siblings = children.get(proc.ppid)
    if (siblings === undefined) children.set(proc.ppid, [proc])
    else siblings.push(proc)
  }

  // Host/service and desktop app-bundle processes (OpenCode.app, Antigravity.app,
  // opencode-cli) never receive or pass along a session owner, while agent
  // shells spawned underneath OpenCode.app -> opencode-cli remain eligible.
  const directOwner = new Map<number, string>()
  if (options.inspected !== undefined && options.uid !== undefined) {
    for (const proc of filtered) {
      if (proc.uid !== options.uid) continue
      const info = options.inspected.get(proc.pid)
      if (info === undefined || !info.envVerified || info.owner === undefined) continue
      if (isExcludedSessionHost(proc, info.exePath)) continue
      directOwner.set(proc.pid, info.owner)
    }
  }

  const sessionByPid = new Map<number, string>()
  if (options.inspected !== undefined && options.uid !== undefined) {
    for (const proc of filtered) {
      if (proc.uid !== options.uid) continue
      const info = options.inspected.get(proc.pid)
      if (isExcludedSessionHost(proc, info?.exePath)) continue
      const own = directOwner.get(proc.pid)
      if (own !== undefined) {
        sessionByPid.set(proc.pid, own)
        continue
      }
      // Walk up same-user ancestors to catch SIP-protected or env-scrubbed
      // child processes spawned inside a tagged session shell.
      let ancestorPid = proc.ppid
      const visited = new Set<number>([proc.pid])
      while (ancestorPid > 1 && !visited.has(ancestorPid)) {
        visited.add(ancestorPid)
        const ancestor = byPid.get(ancestorPid)
        if (ancestor === undefined || ancestor.uid !== options.uid) break
        const ancestorInfo = options.inspected.get(ancestorPid)
        if (isExcludedSessionHost(ancestor, ancestorInfo?.exePath)) break
        const ancestorOwner = directOwner.get(ancestorPid)
        if (ancestorOwner !== undefined) {
          sessionByPid.set(proc.pid, ancestorOwner)
          break
        }
        ancestorPid = ancestor.ppid
      }
    }
  }

  const agentPids = new Set<number>()
  for (const proc of filtered) {
    if (classifyProcess(proc, -1) === "service") {
      agentPids.add(proc.pid)
      for (const childPid of descendants(filtered, proc.pid)) agentPids.add(childPid)
    }
  }
  for (const pid of sessionByPid.keys()) agentPids.add(pid)
  if (options.uid !== undefined) {
    for (const proc of filtered) {
      if (agentPids.has(proc.pid)) continue
      const directChildren = children.get(proc.pid) ?? []
      if (!isEscapeCandidateRoot(proc, options.uid, directChildren)) continue
      agentPids.add(proc.pid)
      for (const childPid of descendants(filtered, proc.pid)) {
        const child = byPid.get(childPid)
        if (child !== undefined && child.uid === options.uid) agentPids.add(childPid)
      }
    }
  }

  return { filtered, agentPids, sessionByPid }
}

export function groupProcesses(
  list: readonly BreakdownProcess[],
  options: {
    uid: number | undefined
    selfPid: number
    verifiedNames: boolean
    argsStatus: ArgsStatus
    sessionReading: Reading<ReadonlyMap<number, InspectedTag>>
    /** Undefined where RSS is the platform's normal measure. */
    footprints: Reading<Footprints> | undefined
  },
): ProcessSummary {
  const measured = options.footprints?.status === "ok" ? applyFootprints(list, options.footprints.value) : list
  const inspected = options.sessionReading.status === "ok" ? options.sessionReading.value : undefined
  const { filtered, agentPids, sessionByPid } = attributeProcesses(measured, {
    uid: options.uid,
    selfPid: options.selfPid,
    inspected,
  })

  let totalMemoryMB = 0
  let agentMemoryMB = 0
  let otherMemoryMB = 0
  let otherCount = 0
  let unattributedMemoryMB = 0
  let unattributedCount = 0
  let unreadableEnvCount = 0
  const byCategory = new Map<ProcessCategory, CategoryTotals>()
  const otherNames = new Map<string, { memoryMB: number; count: number }>()
  const bySession = new Map<
    string,
    { memoryMB: number; count: number; categories: Map<ProcessCategory, { memoryMB: number; count: number }> }
  >()

  for (const proc of filtered) {
    const category = classifyProcess(proc, -1)
    const info = inspected?.get(proc.pid)
    const excludedHost = isExcludedSessionHost(proc, info?.exePath)
    const isAgent = agentPids.has(proc.pid)
    const isSameUser = options.uid !== undefined && proc.uid === options.uid
    const envVerified = inspected !== undefined && info?.envVerified === true

    // Only mark a non-agent process as definitively "other" when it belongs to
    // another user, is an excluded desktop/host app, or its environment was
    // actually verified as untagged. Otherwise mark it "unattributed".
    const scope: "agent" | "other" | "unattributed" = isAgent
      ? "agent"
      : (options.uid !== undefined && !isSameUser) || excludedHost || envVerified
        ? "other"
        : "unattributed"

    totalMemoryMB += proc.memoryMB
    if (scope === "agent") {
      agentMemoryMB += proc.memoryMB
    } else if (scope === "other") {
      otherMemoryMB += proc.memoryMB
      otherCount += 1
    } else {
      unattributedMemoryMB += proc.memoryMB
      unattributedCount += 1
    }

    let catEntry = byCategory.get(category)
    if (catEntry === undefined) {
      catEntry = {
        category,
        memoryMB: 0,
        count: 0,
        agentMemoryMB: 0,
        agentCount: 0,
        otherMemoryMB: 0,
        otherCount: 0,
        unattributedMemoryMB: 0,
        unattributedCount: 0,
      }
      byCategory.set(category, catEntry)
    }
    catEntry.memoryMB += proc.memoryMB
    catEntry.count += 1
    if (scope === "agent") {
      catEntry.agentMemoryMB += proc.memoryMB
      catEntry.agentCount += 1
    } else if (scope === "other") {
      catEntry.otherMemoryMB += proc.memoryMB
      catEntry.otherCount += 1
    } else {
      catEntry.unattributedMemoryMB += proc.memoryMB
      catEntry.unattributedCount += 1
    }

    if (category === "other" && options.verifiedNames && proc.name !== "" && proc.name !== WITHHELD_NAME) {
      const named = otherNames.get(proc.name)
      if (named === undefined) otherNames.set(proc.name, { memoryMB: proc.memoryMB, count: 1 })
      else {
        named.memoryMB += proc.memoryMB
        named.count += 1
      }
    }

    const sessionID = sessionByPid.get(proc.pid)
    if (sessionID !== undefined) {
      let sess = bySession.get(sessionID)
      if (sess === undefined) {
        sess = { memoryMB: 0, count: 0, categories: new Map() }
        bySession.set(sessionID, sess)
      }
      sess.memoryMB += proc.memoryMB
      sess.count += 1
      const sc = sess.categories.get(category)
      if (sc === undefined) sess.categories.set(category, { memoryMB: proc.memoryMB, count: 1 })
      else {
        sc.memoryMB += proc.memoryMB
        sc.count += 1
      }
    } else if (inspected !== undefined && isSameUser && !excludedHost && !envVerified) {
      unreadableEnvCount += 1
    }
  }

  const categories = [...byCategory.values()].sort((a, b) => b.memoryMB - a.memoryMB || a.category.localeCompare(b.category))
  const otherTop = [...otherNames.entries()]
    .map(([name, info]) => ({ name, memoryMB: info.memoryMB, count: info.count }))
    .sort((a, b) => b.memoryMB - a.memoryMB || a.name.localeCompare(b.name))
    .slice(0, OTHER_TOP_LIMIT)

  let sessions: ProcessSummary["sessions"]
  if (options.sessionReading.status === "timeout") {
    sessions = { status: "timeout", timeoutMs: options.sessionReading.timeoutMs }
  } else if (options.sessionReading.status === "error") {
    sessions = { status: "error", reason: options.sessionReading.reason }
  } else {
    const items: SessionMemorySummary[] = [...bySession.entries()]
      .map(([sessionID, info]) => {
        const sessionCategories: SessionCategorySummary[] = [...info.categories.entries()]
          .map(([category, totals]) => ({ category, memoryMB: totals.memoryMB, count: totals.count }))
          .sort((a, b) => b.memoryMB - a.memoryMB || a.category.localeCompare(b.category))
        return {
          sessionID,
          memoryMB: info.memoryMB,
          count: info.count,
          categories: sessionCategories,
        }
      })
      .sort((a, b) => b.memoryMB - a.memoryMB || a.sessionID.localeCompare(b.sessionID))
    sessions = {
      status: "ok",
      value: { items, unreadableEnvCount },
    }
  }

  const memorySource: MemorySource =
    options.footprints === undefined
      ? { metric: "rss", footprint: "not used on this platform" }
      : options.footprints.status === "ok"
        ? { metric: "footprint", rssCount: filtered.filter(proc => proc.metric === "rss").length }
        : { metric: "rss", footprint: options.footprints }

  return {
    memorySource,
    totalMemoryMB,
    agentMemoryMB,
    otherMemoryMB,
    otherCount,
    unattributedMemoryMB,
    unattributedCount,
    categories,
    otherTop,
    argsStatus: options.argsStatus,
    sessions,
  }
}

// ---- Session environment tag inspection ----

async function inspectDarwinSessionTags(
  pids: readonly number[],
  helperPromise: Promise<VerifyDarwinHelperResult>,
  exec: ExecFn,
  timeoutMs: number,
  parentSignal: AbortSignal,
): Promise<Reading<Map<number, InspectedTag>>> {
  try {
    return await raceWithTimeout(async signal => {
      const helperResult = await raceAbort(helperPromise, signal, timeoutMs)
      if (!helperResult.ok) return { status: "error", reason: helperResult.reason }
      if (pids.length === 0) return { status: "ok", value: new Map() }
      if (signal.aborted) throw abortReasonAsTimeout(signal, timeoutMs)

      const batches: number[][] = []
      for (let i = 0; i < pids.length; i += PID_BATCH_SIZE) batches.push(pids.slice(i, i + PID_BATCH_SIZE))

      const localAbort = new AbortController()
      const forwardAbort = () => localAbort.abort(signal.reason)
      signal.addEventListener("abort", forwardAbort, { once: true })
      try {
        const result = new Map<number, InspectedTag>()
        await Promise.all(batches.map(async batch => {
          if (localAbort.signal.aborted) return
          try {
            const { stdout } = await exec(helperResult.path, batch.map(String), {
              timeoutMs,
              env: psEnv(),
              signal: localAbort.signal,
            })
            if (localAbort.signal.aborted) return
            for (const [pid, info] of parseDarwinHelperOutput(stdout)) {
              result.set(pid, { owner: info.owner, envVerified: info.envVerified, exePath: info.exePath })
            }
          } catch (error) {
            localAbort.abort(error)
            throw error
          }
        }))
        if (signal.aborted) throw abortReasonAsTimeout(signal, timeoutMs)
        return { status: "ok", value: result }
      } finally {
        signal.removeEventListener("abort", forwardAbort)
      }
    }, timeoutMs, parentSignal)
  } catch (error) {
    if (isTimeoutError(error)) return { status: "timeout", timeoutMs: timeoutMsFromError(error, timeoutMs) }
    return { status: "error", reason: "failed to read process environments" }
  }
}

async function inspectLinuxSessionTags(
  pids: readonly number[],
  readTextFile: ReadTextFileFn,
  timeoutMs: number,
  parentSignal: AbortSignal,
): Promise<Reading<Map<number, InspectedTag>>> {
  if (pids.length === 0) return { status: "ok", value: new Map() }
  return captureReading(
    async signal => {
      const localAbort = new AbortController()
      const forwardAbort = () => localAbort.abort(signal.reason)
      signal.addEventListener("abort", forwardAbort, { once: true })
      try {
        const result = new Map<number, InspectedTag>()
        let cursor = 0
        const worker = async () => {
          while (!localAbort.signal.aborted && cursor < pids.length) {
            const pid = pids[cursor++]
            try {
              const text = await readTextFile(`/proc/${pid}/environ`, {
                maxBytes: MAX_ENVIRON_BYTES,
                signal: localAbort.signal,
              })
              if (localAbort.signal.aborted) return
              result.set(pid, { owner: extractLinuxSessionTag(text), envVerified: true })
            } catch (error) {
              if (isTimeoutError(error)) {
                localAbort.abort(error)
                throw error
              }
              if (localAbort.signal.aborted) return
              // Process exited, denied permission, or exceeded byte cap: mark unreadable.
              result.set(pid, { owner: undefined, envVerified: false })
            }
          }
        }
        const workers = Array.from({ length: Math.min(LINUX_ENV_CONCURRENCY, pids.length) }, () => worker())
        await Promise.all(workers)
        if (signal.aborted) throw abortReasonAsTimeout(signal, timeoutMs)
        return result
      } finally {
        signal.removeEventListener("abort", forwardAbort)
      }
    },
    timeoutMs,
    "failed to read /proc environments",
    parentSignal,
  )
}

// ---- Collector ----

function buildCpuSnapshot(
  cpuStart: { busy: number; total: number },
  startMs: number,
  readCpuTimes: () => { busy: number; total: number },
  readLoadAvg1m: () => number,
  now: () => number,
  cores: number | undefined,
  linuxPsi?: Reading<{ some: number; full: number | undefined }>,
): CpuSnapshot {
  const cpuEnd = readCpuTimes()
  const rawElapsedMs = now() - startMs
  const elapsedMs = Number.isFinite(rawElapsedMs) && rawElapsedMs >= 0 ? rawElapsedMs : undefined
  const busyPercent =
    cpuEnd.total > cpuStart.total
      ? ((cpuEnd.busy - cpuStart.busy) / (cpuEnd.total - cpuStart.total)) * 100
      : undefined
  const rawLoad = readLoadAvg1m()
  const load1m = Number.isFinite(rawLoad) && rawLoad >= 0 ? rawLoad : undefined
  const queuePerCore = cores !== undefined && load1m !== undefined ? load1m / cores : undefined
  return {
    busyPercent,
    elapsedMs,
    load1m,
    cores,
    queuePerCore,
    ...(linuxPsi === undefined ? {} : { linuxPsi }),
  }
}

// CIM property names are stable across locales. Keep pagefile use separate from system commit.
const windowsPagingScript = `
$ErrorActionPreference = 'Stop'
$m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
$p = @(Get-CimInstance Win32_PageFileUsage)
@{commitMB=$m.CommittedBytes / 1MB; limitMB=$m.CommitLimit / 1MB;
  pagefileMB=[double](($p | Measure-Object CurrentUsage -Sum).Sum);
  allocatedMB=[double](($p | Measure-Object AllocatedBaseSize -Sum).Sum)} | ConvertTo-Json -Compress`

function parseWindowsPaging(stdout: string): WindowsPaging {
  const data = JSON.parse(stdout)
  for (const key of ["commitMB", "limitMB", "pagefileMB", "allocatedMB"]) {
    if (!Number.isFinite(data[key]) || data[key] < 0) throw new Error("Invalid Windows memory counters")
  }
  if (data.limitMB === 0) throw new Error("Missing commit limit")
  return data
}

function windowsProcesses(stdout: string): ProcessSummary {
  const items = tasklistProcesses(stdout)
  if (!items.length) throw new Error("No working sets")
  const totalMemoryMB = items.reduce((sum, item) => sum + item.memoryMB, 0)
  const byName = new Map<string, ProcessSummary["otherTop"][number]>()
  for (const { name, memoryMB } of items) {
    const row = byName.get(name) ?? { name, memoryMB: 0, count: 0 }
    row.count++
    row.memoryMB += memoryMB
    byName.set(name, row)
  }
  // tasklist provides neither parent IDs nor session tags.
  return {
    memorySource: { metric: "rss", footprint: "not used on this platform" },
    totalMemoryMB, agentMemoryMB: 0, otherMemoryMB: 0, otherCount: 0, categories: [],
    unattributedMemoryMB: totalMemoryMB, unattributedCount: items.length,
    otherTop: [...byName.values()].sort((a, b) => b.memoryMB - a.memoryMB).slice(0, 5),
    argsStatus: { status: "error", reason: "tasklist has no arguments" },
    sessions: { status: "error", reason: "tasklist has no session tags" },
  }
}

export async function collectMachineStatus(deps: MachineStatusDeps = {}): Promise<MachineStatusReport> {
  const platform = deps.platform ?? process.platform
  const uid = "uid" in deps ? deps.uid : typeof process.getuid === "function" ? process.getuid() : undefined
  const selfPid = deps.selfPid ?? process.pid
  const timeouts: Timeouts = { ...DEFAULT_TIMEOUTS, ...deps.timeouts }
  const tracker = deps.childTracker ?? new ChildTracker(timeouts.killGraceMs)
  const exec = deps.exec ?? createTrackedExec(tracker)
  const readTextFile: ReadTextFileFn =
    deps.readTextFile ??
    ((path, options) => readTextFileCapped(path, options?.maxBytes ?? MAX_PROC_TEXT_BYTES, options?.signal))
  const readCpuTimes = deps.readCpuTimes ?? (() => cpuTimes(cpus()))
  const readLoadAvg1m = platform === "win32" ? () => Number.NaN : deps.readLoadAvg1m ?? (() => loadavg()[0])
  const readCores = deps.readCores ?? (() => cpus().length)
  const readTotalRamMB = deps.readTotalRamMB ?? (() => totalmem() / MB)
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? defaultSleep
  const verifyHelper = deps.verifyDarwinHelper ?? (() => verifyDarwinHelper({ uid }))

  const verifyFootprint = deps.verifyFootprintHelper ?? (() => verifyFootprintHelper())

  const startMs = now()
  const cpuStart = readCpuTimes()
  const rawRam = readTotalRamMB()
  const totalRamMB = Number.isFinite(rawRam) && rawRam > 0 ? rawRam : undefined
  const rawCores = readCores()
  const cores = Number.isInteger(rawCores) && rawCores > 0 ? rawCores : undefined

  const runController = new AbortController()
  const signal = runController.signal
  let deadlineExceeded = false
  const deadlineTimer = setTimeout(() => {
    deadlineExceeded = true
    runController.abort(new TimeoutError(timeouts.deadlineMs))
  }, timeouts.deadlineMs)

  const deadlineTimeout = (): { status: "timeout"; timeoutMs: number } => ({
    status: "timeout",
    timeoutMs: timeouts.deadlineMs,
  })

  // Partial state slots populated as independent probes finish.
  let darwinKernel: Reading<number> | undefined
  let darwinAvailable: Reading<number> | undefined
  let darwinSwap: Reading<{ swapUsedMB: number; swapTotalMB: number }> | undefined
  let darwinPaging: DarwinMemorySnapshot["paging"] | undefined

  let linuxPsiMem: LinuxMemorySnapshot["psi"] | undefined
  let linuxPsiCpu: Reading<{ some: number; full: number | undefined }> | undefined
  let linuxMeminfo: LinuxMemorySnapshot["meminfo"] | undefined
  let linuxPaging: LinuxMemorySnapshot["paging"] | undefined

  let cpuSnapshot: CpuSnapshot | undefined

  let identitiesRes: Reading<ExecResult> | undefined
  let argsRes: Reading<ExecResult> | undefined
  let sessionReading: Reading<Map<number, InspectedTag>> | undefined
  let footprintReading: Reading<Footprints> | undefined

  const tasks: Promise<void>[] = []
  let windowsPaging: Reading<WindowsPaging> | undefined
  let windowsTasks: Reading<ProcessSummary> | undefined
  if (platform === "win32") {
    tasks.push(
      captureReading(async opSignal => {
        const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsPagingScript],
          { timeoutMs: timeouts.vmstatMs, signal: opSignal })
        return parseWindowsPaging(stdout)
      }, timeouts.vmstatMs, "CIM unavailable", signal).then(result => { windowsPaging = result }),
      captureReading(async opSignal => {
        const { stdout } = await exec("tasklist.exe", ["/FO", "CSV", "/NH"], { timeoutMs: timeouts.psMs, signal: opSignal })
        return windowsProcesses(stdout)
      }, timeouts.psMs, "tasklist unavailable", signal).then(result => { windowsTasks = result }),
    )
  }

  // Process memory + environment tag collection (independent of memory/CPU window).
  if (platform === "darwin" || platform === "linux") {
    const darwin = platform === "darwin"
    const helperPromise = darwin ? verifyHelper() : undefined
    // Prevent an unhandled rejection if verifyHelper rejects before we await it.
    helperPromise?.catch(() => {})

    const identities = captureReading(
      opSignal =>
        exec("ps", ["-A", "-o", `pid=,ppid=,uid=,rss=,etime=,${darwin ? "ucomm" : "comm"}=`], {
          timeoutMs: timeouts.psMs,
          env: psEnv(),
          signal: opSignal,
        }),
      timeouts.psMs,
      "ps failed",
      signal,
    )

    if (darwin) {
      tasks.push(
        (async () => {
          // Runs after the process list, so a listed process missing from the footprints can only have exited.
          if ((await identities).status !== "ok" || signal.aborted) return
          const res = await captureReading(
            async (opSignal): Promise<Reading<Footprints>> => {
              const helper = await verifyFootprint()
              if (!helper.ok) return { status: "error", reason: helper.reason }
              if (opSignal.aborted) throw abortReasonAsTimeout(opSignal, timeouts.psMs)
              const { stdout } = await exec(helper.path, [], { timeoutMs: timeouts.psMs, signal: opSignal })
              const footprints = parseFootprints(stdout)
              return footprints.size === 0 ? { status: "error", reason: "footprint helper returned nothing" } : { status: "ok", value: footprints }
            },
            timeouts.psMs,
            "footprint helper failed",
            signal,
          )
          footprintReading = res.status === "ok" ? res.value : res
        })(),
      )
    }

    tasks.push(
      captureReading(
        opSignal =>
          exec("ps", ["-A", "-ww", "-o", "pid=,args="], {
            timeoutMs: timeouts.psMs,
            env: psEnv(),
            signal: opSignal,
          }),
        timeouts.psMs,
        "ps args failed",
        signal,
      ).then(res => {
        argsRes = res
      }),
    )

    tasks.push(
      (async () => {
        const res = await identities
        identitiesRes = res
        if (res.status !== "ok" || signal.aborted) return

        if (uid === undefined) {
          sessionReading = { status: "error", reason: "current user ID unavailable" }
          return
        }

        const rawList = psIdentities(res.value.stdout, darwin)
        const selfTree = descendants(rawList, selfPid)
        selfTree.add(selfPid)
        const sameUserPids = rawList
          .filter(proc => proc.uid === uid && !selfTree.has(proc.pid))
          .map(proc => proc.pid)

        sessionReading = darwin
          ? await inspectDarwinSessionTags(
              sameUserPids,
              helperPromise as Promise<VerifyDarwinHelperResult>,
              exec,
              timeouts.envMs,
              signal,
            )
          : await inspectLinuxSessionTags(sameUserPids, readTextFile, timeouts.envMs, signal)
      })(),
    )
  }

  // Platform memory + CPU sampling window (~1s).
  if (platform === "darwin") {
    const readSysctl = (name: string) =>
      captureReading(
        async opSignal =>
          (await exec("/usr/sbin/sysctl", ["-n", name], {
            timeoutMs: timeouts.sysctlMs,
            maxBuffer: MAX_PROC_TEXT_BYTES,
            signal: opSignal,
          })).stdout.trim(),
        timeouts.sysctlMs,
        `sysctl ${name} failed`,
        signal,
      )

    tasks.push(
      readSysctl("kern.memorystatus_vm_pressure_level").then(res => {
        if (res.status !== "ok") darwinKernel = res
        else if (!/^(1|2|4)$/.test(res.value)) darwinKernel = { status: "error", reason: "unexpected value" }
        else darwinKernel = { status: "ok", value: Number(res.value) }
      }),
    )

    tasks.push(
      readSysctl("kern.memorystatus_level").then(res => {
        if (res.status !== "ok") darwinAvailable = res
        else if (!/^\d+$/.test(res.value)) darwinAvailable = { status: "error", reason: "unexpected value" }
        else darwinAvailable = { status: "ok", value: Number(res.value) }
      }),
    )

    tasks.push(
      readSysctl("vm.swapusage").then(res => {
        if (res.status !== "ok") {
          darwinSwap = res
          return
        }
        const parsed = swapUsage(res.value)
        darwinSwap = parsed === undefined ? { status: "error", reason: "unparseable output" } : { status: "ok", value: parsed }
      }),
    )

    tasks.push(
      (async () => {
        const vm1 = await captureReading(
          opSignal =>
            exec("/usr/bin/vm_stat", [], {
              timeoutMs: timeouts.vmstatMs,
              maxBuffer: MAX_PROC_TEXT_BYTES,
              signal: opSignal,
            }),
          timeouts.vmstatMs,
          "vm_stat failed",
          signal,
        )
        const vm1At = now()
        const parsedVm1 = vm1.status === "ok" ? vmStat(vm1.value.stdout) : undefined

        const waitTarget = parsedVm1 !== undefined ? vm1At + timeouts.sampleWindowMs : startMs + timeouts.sampleWindowMs
        const remainingMs = waitTarget - now()
        const slept = remainingMs > 0 ? await sleepOrAbort(remainingMs, signal, sleep) : !signal.aborted

        cpuSnapshot = buildCpuSnapshot(cpuStart, startMs, readCpuTimes, readLoadAvg1m, now, cores)

        if (vm1.status !== "ok") {
          darwinPaging = vm1
          return
        }
        if (parsedVm1 === undefined) {
          darwinPaging = { status: "error", reason: "vm_stat unparseable" }
          return
        }
        if (!slept || signal.aborted) {
          darwinPaging = deadlineTimeout()
          return
        }

        const vm2 = await captureReading(
          opSignal =>
            exec("/usr/bin/vm_stat", [], {
              timeoutMs: timeouts.vmstatMs,
              maxBuffer: MAX_PROC_TEXT_BYTES,
              signal: opSignal,
            }),
          timeouts.vmstatMs,
          "vm_stat failed",
          signal,
        )
        const vm2At = now()
        if (vm2.status !== "ok") {
          darwinPaging = vm2
          return
        }
        const parsedVm2 = vmStat(vm2.value.stdout)
        const elapsedMs = vm2At - vm1At
        if (parsedVm2 === undefined) {
          darwinPaging = { status: "error", reason: "vm_stat unparseable" }
        } else if (elapsedMs <= 0 || parsedVm2.swapins < parsedVm1.swapins || parsedVm2.swapouts < parsedVm1.swapouts) {
          darwinPaging = { status: "error", reason: "paging counter reset" }
        } else {
          const seconds = elapsedMs / 1000
          darwinPaging = {
            status: "ok",
            value: {
              swapinMBps: ((parsedVm2.swapins - parsedVm1.swapins) * parsedVm2.pageSize) / MB / seconds,
              swapoutMBps: ((parsedVm2.swapouts - parsedVm1.swapouts) * parsedVm2.pageSize) / MB / seconds,
              elapsedMs,
            },
          }
        }
      })(),
    )
  } else if (platform === "linux") {
    tasks.push(
      captureReading(
        opSignal => readTextFile("/proc/pressure/memory", { maxBytes: MAX_PROC_TEXT_BYTES, signal: opSignal }),
        timeouts.sysctlMs,
        "unavailable",
        signal,
      ).then(res => {
        if (res.status !== "ok") {
          linuxPsiMem = res
          return
        }
        const parsed = psi(res.value)
        linuxPsiMem = parsed === undefined ? { status: "error", reason: "unparseable" } : { status: "ok", value: parsed }
      }),
    )

    tasks.push(
      captureReading(
        opSignal => readTextFile("/proc/pressure/cpu", { maxBytes: MAX_PROC_TEXT_BYTES, signal: opSignal }),
        timeouts.sysctlMs,
        "unavailable",
        signal,
      ).then(res => {
        if (res.status !== "ok") {
          linuxPsiCpu = res
          return
        }
        const parsed = psi(res.value)
        linuxPsiCpu = parsed === undefined ? { status: "error", reason: "unparseable" } : { status: "ok", value: parsed }
      }),
    )

    tasks.push(
      captureReading(
        opSignal => readTextFile("/proc/meminfo", { maxBytes: MAX_PROC_TEXT_BYTES, signal: opSignal }),
        timeouts.sysctlMs,
        "/proc/meminfo unreadable",
        signal,
      ).then(res => {
        if (res.status !== "ok") {
          linuxMeminfo = res
          return
        }
        const info = meminfoSignal(res.value)
        if (info === undefined || info.availablePercent === undefined || info.availableMB === undefined) {
          linuxMeminfo = { status: "error", reason: "unparseable" }
          return
        }
        const swap = parseLinuxSwapFromMeminfo(res.value)
        linuxMeminfo = {
          status: "ok",
          value: {
            availablePercent: info.availablePercent,
            availableMB: info.availableMB,
            ...(swap === undefined ? {} : swap),
          },
        }
      }),
    )

    tasks.push(
      (async () => {
        const vm1 = await captureReading(
          opSignal => readTextFile("/proc/vmstat", { maxBytes: MAX_PROC_TEXT_BYTES, signal: opSignal }),
          timeouts.vmstatMs,
          "/proc/vmstat unreadable",
          signal,
        )
        const vm1At = now()
        const parsedVm1 = vm1.status === "ok" ? parseLinuxVmstatSwap(vm1.value) : undefined

        const waitTarget = parsedVm1 !== undefined ? vm1At + timeouts.sampleWindowMs : startMs + timeouts.sampleWindowMs
        const remainingMs = waitTarget - now()
        const slept = remainingMs > 0 ? await sleepOrAbort(remainingMs, signal, sleep) : !signal.aborted

        cpuSnapshot = buildCpuSnapshot(cpuStart, startMs, readCpuTimes, readLoadAvg1m, now, cores)

        if (vm1.status !== "ok") {
          linuxPaging = vm1
          return
        }
        if (parsedVm1 === undefined) {
          linuxPaging = { status: "error", reason: "swap counters missing" }
          return
        }
        if (!slept || signal.aborted) {
          linuxPaging = deadlineTimeout()
          return
        }

        const vm2 = await captureReading(
          opSignal => readTextFile("/proc/vmstat", { maxBytes: MAX_PROC_TEXT_BYTES, signal: opSignal }),
          timeouts.vmstatMs,
          "/proc/vmstat unreadable",
          signal,
        )
        const vm2At = now()
        if (vm2.status !== "ok") {
          linuxPaging = vm2
          return
        }
        const parsedVm2 = parseLinuxVmstatSwap(vm2.value)
        const elapsedMs = vm2At - vm1At
        if (parsedVm2 === undefined || elapsedMs <= 0 || parsedVm2.pswpin < parsedVm1.pswpin || parsedVm2.pswpout < parsedVm1.pswpout) {
          linuxPaging = { status: "error", reason: "paging counter unavailable" }
        } else {
          const seconds = elapsedMs / 1000
          linuxPaging = {
            status: "ok",
            value: {
              swapinPagesPerSec: (parsedVm2.pswpin - parsedVm1.pswpin) / seconds,
              swapoutPagesPerSec: (parsedVm2.pswpout - parsedVm1.pswpout) / seconds,
              elapsedMs,
            },
          }
        }
      })(),
    )
  } else {
    tasks.push(
      (async () => {
        const remainingMs = startMs + timeouts.sampleWindowMs - now()
        if (remainingMs > 0) await sleepOrAbort(remainingMs, signal, sleep)
        cpuSnapshot = buildCpuSnapshot(cpuStart, startMs, readCpuTimes, readLoadAvg1m, now, cores)
      })(),
    )
  }

  try {
    await Promise.race([
      Promise.allSettled(tasks),
      new Promise<void>(resolve => {
        if (signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener("abort", () => resolve(), { once: true })
      }),
    ])
  } finally {
    clearTimeout(deadlineTimer)
    await tracker.terminateAll()
  }

  // Assemble report from whatever completed before the deadline.
  let memory: MemorySnapshot
  let cpu: CpuSnapshot
  if (platform === "darwin") {
    memory = {
      platform: "darwin",
      kernelLevel: darwinKernel ?? deadlineTimeout(),
      availablePercent: darwinAvailable ?? deadlineTimeout(),
      swap: darwinSwap ?? deadlineTimeout(),
      paging: darwinPaging ?? deadlineTimeout(),
    }
    cpu = cpuSnapshot ?? buildCpuSnapshot(cpuStart, startMs, readCpuTimes, readLoadAvg1m, now, cores)
  } else if (platform === "linux") {
    memory = {
      platform: "linux",
      psi: linuxPsiMem ?? deadlineTimeout(),
      meminfo: linuxMeminfo ?? deadlineTimeout(),
      paging: linuxPaging ?? deadlineTimeout(),
    }
    const baseCpu = cpuSnapshot ?? buildCpuSnapshot(cpuStart, startMs, readCpuTimes, readLoadAvg1m, now, cores)
    cpu = { ...baseCpu, linuxPsi: linuxPsiCpu ?? deadlineTimeout() }
  } else {
    if (platform === "win32") {
      const availableMB = deps.readAvailableMB === undefined ? freemem() / MB : deps.readAvailableMB()
      memory = { platform, availableMB, usedMB: totalRamMB === undefined ? undefined : totalRamMB - availableMB,
        paging: windowsPaging ?? deadlineTimeout() }
    } else memory = { platform }
    cpu = cpuSnapshot ?? buildCpuSnapshot(cpuStart, startMs, readCpuTimes, readLoadAvg1m, now, cores)
  }

  let processes: Reading<ProcessSummary>
  if (platform === "win32") processes = windowsTasks ?? deadlineTimeout()
  else if (platform !== "darwin" && platform !== "linux") {
    processes = { status: "error", reason: `unsupported platform (${platform})` }
  } else {
    const finalIdentities = identitiesRes ?? deadlineTimeout()
    if (finalIdentities.status !== "ok") {
      processes = finalIdentities
    } else {
      const darwin = platform === "darwin"
      const finalArgs = argsRes ?? deadlineTimeout()
      const finalSessions = sessionReading ?? deadlineTimeout()
      const argsMap = finalArgs.status === "ok" ? psArguments(finalArgs.value.stdout) : new Map<number, string>()
      const rawList = psIdentities(finalIdentities.value.stdout, darwin).map(item => ({
        ...item,
        args: argsMap.get(item.pid),
      }))
      const argsStatus: ArgsStatus =
        finalArgs.status === "ok"
          ? { status: "ok" }
          : finalArgs.status === "timeout"
            ? { status: "timeout", timeoutMs: finalArgs.timeoutMs }
            : { status: "error", reason: finalArgs.reason }
      processes = {
        status: "ok",
        value: groupProcesses(rawList, {
          uid,
          selfPid,
          verifiedNames: darwin,
          argsStatus,
          sessionReading: finalSessions,
          footprints: darwin ? (footprintReading ?? deadlineTimeout()) : undefined,
        }),
      }
    }
  }

  return {
    platform,
    totalRamMB,
    cores,
    deadlineMs: timeouts.deadlineMs,
    deadlineExceeded,
    memory,
    cpu,
    processes,
  }
}

// ---- Formatting ----

function fmtSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`
}

function fmtSizeShort(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  return `${Math.round(mb)} MB`
}

function fmtMB(mb: number): string {
  if (mb > 0 && mb < 0.5) return "<1 MB"
  return `${Math.round(mb)} MB`
}

function fmtRamGB(mb: number): string {
  const gb = mb / 1024
  return Number.isInteger(Math.round(gb * 10) / 10) ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`
}

function fmtTimeout(timeoutMs: number): string {
  return `timed out (>${fmtSeconds(timeoutMs)})`
}

function countTimeouts(report: MachineStatusReport): number {
  let count = 0
  if (report.memory.platform === "win32" && report.memory.paging.status === "timeout") count += 1
  if (report.memory.platform === "darwin") {
    if (report.memory.kernelLevel.status === "timeout") count += 1
    if (report.memory.availablePercent.status === "timeout") count += 1
    if (report.memory.swap.status === "timeout") count += 1
    if (report.memory.paging.status === "timeout") count += 1
  } else if (report.memory.platform === "linux") {
    if (report.memory.psi.status === "timeout") count += 1
    if (report.memory.meminfo.status === "timeout") count += 1
    if (report.memory.paging.status === "timeout") count += 1
  }
  if (report.cpu.linuxPsi?.status === "timeout") count += 1
  if (report.processes.status === "timeout") {
    count += 1
  } else if (report.processes.status === "ok") {
    if (report.processes.value.argsStatus.status === "timeout") count += 1
    const source = report.processes.value.memorySource
    if (source.metric === "rss" && source.footprint !== "not used on this platform" && source.footprint.status === "timeout") count += 1
    if (report.processes.value.sessions.status === "timeout") count += 1
  }
  return count
}

function formatMemoryLine(memory: MemorySnapshot): string {
  if (memory.platform === "darwin") {
    const parts: string[] = []
    if (memory.kernelLevel.status === "ok") {
      const label = KERNEL_PRESSURE_LABELS[memory.kernelLevel.value]
      parts.push(`pressure ${label === undefined ? memory.kernelLevel.value : `${label} (${memory.kernelLevel.value})`}`)
    } else if (memory.kernelLevel.status === "timeout") {
      parts.push(`pressure ${fmtTimeout(memory.kernelLevel.timeoutMs)}`)
    } else {
      parts.push(`pressure unavailable (${memory.kernelLevel.reason})`)
    }

    if (memory.availablePercent.status === "ok") {
      parts.push(`${memory.availablePercent.value}% available`)
    } else if (memory.availablePercent.status === "timeout") {
      parts.push(`available ${fmtTimeout(memory.availablePercent.timeoutMs)}`)
    } else {
      parts.push("available unavailable")
    }

    if (memory.swap.status === "ok") {
      parts.push(`swap ${Math.round(memory.swap.value.swapUsedMB)}/${Math.round(memory.swap.value.swapTotalMB)} MB`)
    } else if (memory.swap.status === "timeout") {
      parts.push(`swap ${fmtTimeout(memory.swap.timeoutMs)}`)
    } else {
      parts.push("swap unavailable")
    }

    if (memory.paging.status === "ok") {
      const total = memory.paging.value.swapinMBps + memory.paging.value.swapoutMBps
      parts.push(
        `paging ${total.toFixed(1)} MB/s (in ${memory.paging.value.swapinMBps.toFixed(1)}, out ${memory.paging.value.swapoutMBps.toFixed(1)} over ${fmtSeconds(memory.paging.value.elapsedMs)})`,
      )
    } else if (memory.paging.status === "timeout") {
      parts.push(`paging ${fmtTimeout(memory.paging.timeoutMs)}`)
    } else {
      parts.push(`paging unavailable (${memory.paging.reason})`)
    }

    return `Memory: ${parts.join(", ")}`
  }

  if (memory.platform === "linux") {
    const parts: string[] = []
    if (memory.meminfo.status === "ok") {
      parts.push(`${Math.round(memory.meminfo.value.availablePercent)}% available (${Math.round(memory.meminfo.value.availableMB)} MB)`)
      if (memory.meminfo.value.swapUsedMB !== undefined && memory.meminfo.value.swapTotalMB !== undefined) {
        parts.push(`swap ${Math.round(memory.meminfo.value.swapUsedMB)}/${Math.round(memory.meminfo.value.swapTotalMB)} MB`)
      }
    } else if (memory.meminfo.status === "timeout") {
      parts.push(`meminfo ${fmtTimeout(memory.meminfo.timeoutMs)}`)
    } else {
      parts.push("meminfo unavailable")
    }

    if (memory.psi.status === "ok") {
      const fullPart = memory.psi.value.full === undefined ? "" : ` full ${memory.psi.value.full.toFixed(1)}%`
      parts.push(`PSI some ${memory.psi.value.some.toFixed(1)}%${fullPart}`)
    } else if (memory.psi.status === "timeout") {
      parts.push(`PSI ${fmtTimeout(memory.psi.timeoutMs)}`)
    } else {
      parts.push("PSI unavailable")
    }

    if (memory.paging.status === "ok") {
      const total = memory.paging.value.swapinPagesPerSec + memory.paging.value.swapoutPagesPerSec
      parts.push(
        `paging ${Math.round(total)} pages/s (in ${Math.round(memory.paging.value.swapinPagesPerSec)}, out ${Math.round(memory.paging.value.swapoutPagesPerSec)} over ${fmtSeconds(memory.paging.value.elapsedMs)})`,
      )
    } else if (memory.paging.status === "timeout") {
      parts.push(`paging ${fmtTimeout(memory.paging.timeoutMs)}`)
    } else {
      parts.push("paging unavailable")
    }

    return `Memory: ${parts.join(", ")}`
  }

  if (memory.platform === "win32") {
    const parts = [`${fmtSizeShort(memory.availableMB)} available`]
    if (memory.usedMB !== undefined) parts.push(`${fmtSizeShort(memory.usedMB)} used`)
    if (memory.paging.status === "ok") {
      const p = memory.paging.value
      parts.push(`commit ${fmtSizeShort(p.commitMB)}/${fmtSizeShort(p.limitMB)}`, `pagefile ${fmtSizeShort(p.pagefileMB)}/${fmtSizeShort(p.allocatedMB)}`)
    } else parts.push(`commit/pagefile ${memory.paging.status === "timeout" ? fmtTimeout(memory.paging.timeoutMs) : "unavailable"}`)
    return `Memory: ${parts.join(", ")}`
  }
  return `Memory: unsupported platform (${memory.platform})`
}

function formatCpuLine(cpu: CpuSnapshot): string {
  const parts: string[] = []
  if (cpu.busyPercent === undefined) {
    parts.push("busy unavailable")
  } else if (cpu.elapsedMs === undefined) {
    parts.push(`${Math.round(cpu.busyPercent)}% busy`)
  } else {
    parts.push(`${Math.round(cpu.busyPercent)}% busy (over ${fmtSeconds(cpu.elapsedMs)})`)
  }

  const loadStr = cpu.load1m === undefined ? "1m load unknown" : `1m load ${cpu.load1m.toFixed(2)}`
  const coresStr = cpu.cores === undefined ? "cores unknown" : `${cpu.cores} cores`
  if (cpu.queuePerCore !== undefined) {
    parts.push(`run queue ${cpu.queuePerCore.toFixed(2)}/core (${loadStr}, ${coresStr})`)
  } else {
    parts.push(`run queue unknown (${loadStr}, ${coresStr})`)
  }

  if (cpu.linuxPsi !== undefined) {
    if (cpu.linuxPsi.status === "ok") parts.push(`PSI some ${cpu.linuxPsi.value.some.toFixed(1)}%`)
    else if (cpu.linuxPsi.status === "timeout") parts.push(`PSI ${fmtTimeout(cpu.linuxPsi.timeoutMs)}`)
  }
  return `CPU: ${parts.join(", ")}`
}

function formatScopeSplit(cat: CategoryTotals): string {
  const parts: string[] = []
  if (cat.agentCount > 0) parts.push(`agent ${fmtMB(cat.agentMemoryMB)}`)
  if (cat.otherCount > 0) parts.push(`other ${fmtMB(cat.otherMemoryMB)}`)
  if (cat.unattributedCount > 0) parts.push(`unattributed ${fmtMB(cat.unattributedMemoryMB)}`)
  return `[${parts.join(", ")}]`
}

export function formatMachineStatus(report: MachineStatusReport): string {
  const timeouts = countTimeouts(report)
  let timeoutBanner = ""
  if (timeouts > 0 && report.deadlineExceeded) {
    timeoutBanner = ` — ${timeouts} ${timeouts === 1 ? "reading" : "readings"} timed out (deadline ${fmtSeconds(report.deadlineMs)})`
  } else if (timeouts > 0) {
    timeoutBanner = ` — ${timeouts} ${timeouts === 1 ? "reading" : "readings"} timed out`
  } else if (report.deadlineExceeded) {
    timeoutBanner = ` — deadline reached (${fmtSeconds(report.deadlineMs)})`
  }

  const ramStr = report.totalRamMB === undefined ? "RAM unknown" : `${fmtRamGB(report.totalRamMB)} RAM`
  const coresStr = report.cores === undefined ? "cores unknown" : `${report.cores} cores`

  const lines: string[] = [
    `Machine status (${report.platform}, ${ramStr}, ${coresStr})${timeoutBanner}`,
    formatMemoryLine(report.memory),
    formatCpuLine(report.cpu),
  ]

  if (report.processes.status === "timeout") {
    lines.push("", `Process memory: ${fmtTimeout(report.processes.timeoutMs)} running ${report.platform === "win32" ? "tasklist" : "ps"}`)
    return lines.join("\n")
  }
  if (report.processes.status === "error") {
    lines.push("", `Process memory: unavailable (${report.processes.reason})`)
    return lines.join("\n")
  }

  const proc = report.processes.value
  if (report.platform === "win32") {
    lines.push("", `Working sets (RSS, shared pages may repeat): ${fmtSizeShort(proc.totalMemoryMB)} across ${proc.unattributedCount} processes; session attribution unavailable`)
    for (const item of proc.otherTop) lines.push(`  ${item.name} (${item.count}): ${fmtSizeShort(item.memoryMB)}`)
    return lines.join("\n")
  }
  const scopeTotals: string[] = [`agent/service ${fmtSizeShort(proc.agentMemoryMB)}`]
  if (proc.otherCount > 0 || proc.unattributedCount === 0) {
    scopeTotals.push(`other ${fmtSizeShort(proc.otherMemoryMB)}`)
  }
  if (proc.unattributedCount > 0) {
    scopeTotals.push(`unattributed ${fmtSizeShort(proc.unattributedMemoryMB)}`)
  }

  const notes: string[] = []
  const source = proc.memorySource
  if (source.metric === "footprint") {
    if (source.rssCount > 0) notes.push(`RSS for ${source.rssCount} ${source.rssCount === 1 ? "process" : "processes"} whose footprint macOS withholds`)
  } else if (source.footprint !== "not used on this platform") {
    const cause = source.footprint.status === "timeout" ? `footprint scan ${fmtTimeout(source.footprint.timeoutMs)}` : source.footprint.reason
    notes.push(`RSS omits swapped pages; ${cause}`)
  }
  if (proc.argsStatus.status === "timeout") {
    notes.push(`command-line scan ${fmtTimeout(proc.argsStatus.timeoutMs)}, categories from executable names only`)
  } else if (proc.argsStatus.status === "error") {
    notes.push("command-line scan failed, categories from executable names only")
  }
  if (proc.sessions.status === "timeout") {
    notes.push("tag scan timed out")
  } else if (proc.sessions.status === "error") {
    notes.push("tag scan unavailable")
  }
  const noteSuffix = notes.length > 0 ? `; ${notes.join("; ")}` : ""

  lines.push(
    "",
    `Memory by category (${source.metric === "footprint" ? "physical footprint" : "RSS"} total ${fmtSizeShort(proc.totalMemoryMB)}: ${scopeTotals.join(", ")}${noteSuffix}):`,
  )

  if (proc.categories.length === 0) {
    lines.push("  none")
  } else {
    const labelWidth = Math.max(...proc.categories.map(c => CATEGORY_LABELS[c.category].length))
    for (const cat of proc.categories) {
      const label = CATEGORY_LABELS[cat.category].padEnd(labelWidth)
      const size = fmtMB(cat.memoryMB).padStart(7)
      const count = `(${cat.count})`.padEnd(6)
      let row = `  ${label}  ${size} ${count} ${formatScopeSplit(cat)}`
      if (cat.category === "other" && proc.otherTop.length > 0) {
        const top = proc.otherTop.map(item => `${item.name} ${fmtMB(item.memoryMB)}`).join(", ")
        row += ` — top: ${top}`
      }
      lines.push(row)
    }
  }

  lines.push("")
  if (proc.sessions.status === "timeout") {
    lines.push(`By OpenCode session: ${fmtTimeout(proc.sessions.timeoutMs)} reading process environments`)
  } else if (proc.sessions.status === "error") {
    lines.push(`By OpenCode session: unavailable (${proc.sessions.reason})`)
  } else {
    const { items, unreadableEnvCount } = proc.sessions.value
    const unreadableText =
      unreadableEnvCount > 0
        ? `tags unreadable for ${unreadableEnvCount} ${unreadableEnvCount === 1 ? "process" : "processes"}`
        : undefined
    if (items.length === 0) {
      if (unreadableText !== undefined) {
        lines.push(`By OpenCode session: none observed (${unreadableText}; Antigravity processes are untagged)`)
      } else {
        lines.push("By OpenCode session: none (0 processes tagged with OPENCODE_SESSION_ID; Antigravity processes are untagged)")
      }
    } else {
      const totalSessionMB = items.reduce((sum, item) => sum + item.memoryMB, 0)
      const unreadableSuffix = unreadableText === undefined ? "" : `; ${unreadableText}`
      lines.push(
        `By OpenCode session (${items.length} ${items.length === 1 ? "session" : "sessions"}, ${fmtSizeShort(totalSessionMB)}${unreadableSuffix}; Antigravity processes are untagged):`,
      )
      const shown = items.slice(0, MAX_SESSIONS_SHOWN)
      for (const item of shown) {
        const catParts = item.categories
          .map(c => `${CATEGORY_LABELS[c.category]} ${fmtMB(c.memoryMB)} (${c.count})`)
          .join(", ")
        lines.push(`  ${item.sessionID} — ${fmtMB(item.memoryMB)} (${item.count}): ${catParts}`)
      }
      if (items.length > MAX_SESSIONS_SHOWN) {
        const rest = items.slice(MAX_SESSIONS_SHOWN)
        const restMB = rest.reduce((sum, item) => sum + item.memoryMB, 0)
        lines.push(`  ... ${rest.length} more ${rest.length === 1 ? "session" : "sessions"} (${fmtMB(restMB)})`)
      }
    }
  }

  return lines.join("\n")
}
