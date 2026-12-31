// Operating-system measurements for the machine-load monitor. Each platform
// returns raw memory indicators and CPU busy/queue readings. The shared
// detector in machine-load.ts combines them over time into decision rules.

import { execFile, spawn, type ChildProcess } from "node:child_process"
import { readFile } from "node:fs/promises"
import { cpus, freemem, loadavg, totalmem } from "node:os"
import { basename } from "node:path"
import { promisify } from "node:util"
import { applyFootprints, parseFootprints, totalMetric, verifyFootprintHelper, type FootprintHelper, type FootprintReading, type MemoryMetric, type TotalMetric } from "./darwin-footprint.ts"

const run = promisify(execFile)

const COLLECTOR_TIMEOUT = 4000

export class CollectorTimeout extends Error {
  constructor(name: string) {
    super(`${name} timed out`)
    this.name = "CollectorTimeout"
  }
}

const overdue = new Set<string>()

/** Settles by the deadline even when the work cannot be cancelled: a process
 * stuck in swap may not exit when killed, and waiting for it would stop all
 * sampling. Work still stuck from an earlier call is not started again. */
export function bounded<T>(name: string, ms: number, begin: () => { result: Promise<T>; cancel(): void }): Promise<T> {
  if (overdue.has(name)) return Promise.reject(new CollectorTimeout(name))
  const { result, cancel } = begin()
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      overdue.add(name)
      reject(new CollectorTimeout(name))
      cancel()
    }, ms)
    const settled = () => { clearTimeout(timer); overdue.delete(name) }
    result.then(value => { settled(); resolve(value) }, error => { settled(); reject(error) })
  })
}

function collect(file: string, args: string[]): Promise<string> {
  return bounded([file, ...args].join(" "), COLLECTOR_TIMEOUT, () => {
    const started = run(file, args, { windowsHide: true, maxBuffer: 8 * MB })
    return { result: started.then(output => output.stdout), cancel: () => { started.child.kill("SIGKILL") } }
  })
}

export type Level = 0 | 1 | 2
export type Signal = { above: Level; calm: boolean; detail: string; busyPercent?: number; queuePerCore?: number; some?: number }
export type MemoryReading = {
  platform: "darwin" | "linux" | "win32"
  kernelLevel?: number; availablePercent?: number; swapinMBps?: number; swapoutMBps?: number
  swapUsedMB?: number; swapTotalMB?: number; availableMB?: number; committedPercent?: number
  availableSource?: "typeperf" | "os.freemem"
  pagesInput?: number; counterSample?: number; some?: number; full?: number
}
export type ProcessCategory =
  | "service"
  | "claude"
  | "agy"
  | "browser"
  | "buildTest"
  | "devServer"
  | "mcp"
  | "pkgInstall"
  | "shell"
  | "other"
export type CategorySummary = {
  memoryMB: number
  count: number
  over10mMB: number
  over10mCount: number
  over60mMB: number
  over60mCount: number
}
export type NamedSummary = { name: string; memoryMB: number; count: number }
export type ScopeBreakdown = {
  metric: TotalMetric | undefined
  memoryMB: number
  count: number
  over10mMB: number
  over10mCount: number
  over60mMB: number
  over60mCount: number
  categories: Partial<Record<ProcessCategory, CategorySummary>>
  otherTop?: NamedSummary[]
}
export type ProcessBreakdown = { agents: ScopeBreakdown; escapeCandidates: ScopeBreakdown }
/** `agentsMetric` says what `agentsMB` measures; it, `agentsMB` and `otherMB` are present or missing together.
 * `timedOut` names collectors that ran out of time, as opposed to readings this machine does not offer. */
export type Measurements = { memory?: MemoryReading; cpu?: Signal; agentsMB?: number; otherMB?: number; agentsMetric?: TotalMetric; timedOut?: string[] }
export interface Probe {
  /** Readings that could not be taken are left out, never reported as healthy. */
  sample(now: number): Promise<Measurements>
  /** Diagnostic only, taken when a log line is written; never feeds detection. */
  breakdown?(): Promise<ProcessBreakdown | undefined>
  dispose(): void
}
export type ProcessInfo = { pid: number; ppid: number | undefined; memoryMB: number; metric: MemoryMetric; cpu: number | undefined; name: string }

const MB = 1024 * 1024
const round = (value: number, digits = 0) => Number(value.toFixed(digits))

// ---- CPU from Node's per-core time counters (macOS and Linux without PSI) ----

type CpuTimes = { busy: number; total: number }

export function cpuTimes(list: ReturnType<typeof cpus>): CpuTimes {
  let busy = 0
  let total = 0
  for (const cpu of list) {
    const t = cpu.times
    busy += t.user + t.nice + t.sys + t.irq
    total += t.user + t.nice + t.sys + t.irq + t.idle
  }
  return { busy, total }
}

/** Busy share and runnable work per core. High CPU alone is a healthy busy
 * machine; it counts as pressure only when work is also queuing behind it. */
export function cpuSignal(busyPercent: number, queuePerCore: number, queueLabel: string): Signal {
  return {
    above: busyPercent >= 90 && queuePerCore >= 1.5 ? 1 : 0,
    calm: busyPercent < 90 || queuePerCore < 1.5,
    busyPercent, queuePerCore,
    detail: `CPU ${round(busyPercent)}% busy, ${queueLabel} ${round(queuePerCore, 1)} per core`,
  }
}

class CpuCounter {
  private previous: CpuTimes | undefined
  busy(): number | undefined {
    const current = cpuTimes(cpus())
    const previous = this.previous
    this.previous = current
    if (previous === undefined || current.total <= previous.total) return undefined
    return (current.busy - previous.busy) / (current.total - previous.total) * 100
  }
}

// ---- macOS ----

/** `sysctl kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical. */
export function darwinMemorySignal(kernelLevel: number | undefined, swapoutMBps: number | undefined, swapinMBps: number | undefined): MemoryReading {
  return { platform: "darwin", kernelLevel, swapoutMBps, swapinMBps }
}

export function vmStat(text: string): { pageSize: number; swapouts: number; swapins: number } | undefined {
  const size = /page size of (\d+) bytes/.exec(text)
  const swapouts = /^Swapouts:\s+(\d+)\./m.exec(text)
  const swapins = /^Swapins:\s+(\d+)\./m.exec(text)
  if (size === null || swapouts === null || swapins === null) return undefined
  return { pageSize: Number(size[1]), swapouts: Number(swapouts[1]), swapins: Number(swapins[1]) }
}

export function swapUsage(text: string): { swapUsedMB: number; swapTotalMB: number } | undefined {
  const match = /total = ([\d.]+)M\s+used = ([\d.]+)M/.exec(text)
  return match === null ? undefined : { swapTotalMB: Number(match[1]), swapUsedMB: Number(match[2]) }
}

/** Optional sysctls fail independently; losing swap usage must not hide kernel critical. */
export async function darwinSysctls(read: (name: string) => Promise<string>): Promise<MemoryReading> {
  const [kernel, available, swap] = await Promise.allSettled([
    read("kern.memorystatus_vm_pressure_level"), read("kern.memorystatus_level"), read("vm.swapusage"),
  ])
  const memory: MemoryReading = { platform: "darwin" }
  if (kernel.status === "fulfilled" && /^(1|2|4)$/.test(kernel.value.trim())) memory.kernelLevel = Number(kernel.value.trim())
  if (available.status === "fulfilled" && /^\d+$/.test(available.value.trim())) memory.availablePercent = Number(available.value.trim())
  if (swap.status === "fulfilled") Object.assign(memory, swapUsage(swap.value))
  return memory
}

type Counter = { value: number; at: number }
function rate(previous: Counter | undefined, value: number, at: number): number | undefined {
  if (previous === undefined || at <= previous.at || at - previous.at > 30_000 || value < previous.value) return undefined
  return (value - previous.value) / ((at - previous.at) / 1000)
}

export function noteTimeout<T>(timedOut: string[], name: string, reading: Promise<T>): Promise<T> {
  return reading.catch(error => {
    if (error instanceof CollectorTimeout) timedOut.push(name)
    throw error
  })
}

export class DarwinProbe implements Probe {
  private cpu = new CpuCounter()
  private swapouts: Counter | undefined
  private swapins: Counter | undefined
  async sample(now: number): Promise<Measurements> {
    const timedOut: string[] = []
    const [pressure, vm, attribution] = await Promise.allSettled([
      darwinSysctls(name => noteTimeout(timedOut, name, collect("/usr/sbin/sysctl", ["-n", name]))),
      noteTimeout(timedOut, "vm_stat", collect("/usr/bin/vm_stat", [])),
      noteTimeout(timedOut, "process memory", processMemory()),
    ])
    const memory: MemoryReading = { platform: "darwin" }
    const result: Measurements = { memory, timedOut }
    let swapout: number | undefined
    if (vm.status === "fulfilled") {
      const parsed = vmStat(vm.value)
      if (parsed !== undefined) {
        const perSecond = rate(this.swapouts, parsed.swapouts, now)
        swapout = perSecond === undefined ? undefined : perSecond * parsed.pageSize / MB
        const incoming = rate(this.swapins, parsed.swapins, now)
        memory.swapinMBps = incoming === undefined ? undefined : incoming * parsed.pageSize / MB
        this.swapouts = { value: parsed.swapouts, at: now }
        this.swapins = { value: parsed.swapins, at: now }
      } else {
        this.swapouts = undefined
        this.swapins = undefined
      }
    } else {
      this.swapouts = undefined
      this.swapins = undefined
    }
    memory.swapoutMBps = swapout
    if (pressure.status === "fulfilled") Object.assign(memory, pressure.value)
    if (attribution.status === "fulfilled") Object.assign(result, attribution.value)
    const busy = this.cpu.busy()
    if (busy !== undefined) result.cpu = cpuSignal(busy, loadPerCore(), "load average")
    return result
  }
  breakdown() { return processBreakdown() }
  dispose() {}
}

/** Load average counts running and runnable work; Windows has none and uses its processor queue instead. */
function loadPerCore(): number {
  return loadavg()[0] / cpus().length
}

// ---- Linux ----

/** Parses /proc/pressure/<resource>: share of recent time tasks were stalled. */
export function psi(text: string): { some: number; full: number | undefined } | undefined {
  const some = /^some avg10=([\d.]+)/m.exec(text)
  if (some === null) return undefined
  const full = /^full avg10=([\d.]+)/m.exec(text)
  return { some: Number(some[1]), full: full === null ? undefined : Number(full[1]) }
}

export function linuxMemorySignal(stall: { some: number; full: number | undefined }): MemoryReading {
  return { platform: "linux", ...stall }
}

export function linuxCpuSignal(stall: { some: number }, busyPercent: number, queuePerCore: number): Signal {
  const busy = busyPercent >= 90 && queuePerCore >= 1.5 && stall.some >= 40
  return {
    above: busy ? 1 : 0,
    calm: !busy,
    some: stall.some, busyPercent, queuePerCore,
    detail: `CPU ${round(busyPercent)}% busy, load average ${round(queuePerCore, 1)} per core; runnable tasks waited ${stall.some}% of the last 10 s`,
  }
}

/** Available memory describes fullness, never stall evidence. */
export function meminfoSignal(text: string): MemoryReading | undefined {
  const total = /^MemTotal:\s+(\d+) kB/m.exec(text)
  const available = /^MemAvailable:\s+(\d+) kB/m.exec(text)
  if (total === null || available === null) return undefined
  const percent = Number(available[1]) / Number(total[1]) * 100
  return {
    platform: "linux", availablePercent: percent, availableMB: Number(available[1]) / 1024,
  }
}

export class LinuxProbe implements Probe {
  private cpu = new CpuCounter()
  private readonly readText: (path: string, signal: AbortSignal) => Promise<string>
  private readonly timeoutMs: number
  constructor(readText = (path: string, signal: AbortSignal) => readFile(path, { encoding: "utf8", signal }), timeoutMs = COLLECTOR_TIMEOUT) {
    this.readText = readText
    this.timeoutMs = timeoutMs
  }
  async sample(): Promise<Measurements> {
    const timedOut: string[] = []
    const read = (path: string) => noteTimeout(timedOut, path, bounded(path, this.timeoutMs, () => {
      const controller = new AbortController()
      return { result: this.readText(path, controller.signal), cancel: () => { controller.abort() } }
    }))
    const [memory, cpu, meminfo, attribution] = await Promise.allSettled([
      read("/proc/pressure/memory"), read("/proc/pressure/cpu"), read("/proc/meminfo"), noteTimeout(timedOut, "process memory", processMemory()),
    ])
    const result: Measurements = { memory: { platform: "linux" }, timedOut }
    const memoryStall = memory.status === "fulfilled" ? psi(memory.value) : undefined
    if (memoryStall !== undefined) result.memory = linuxMemorySignal(memoryStall)
    if (meminfo.status === "fulfilled") {
      const signal = meminfoSignal(meminfo.value)
      if (signal !== undefined) Object.assign(result.memory as MemoryReading, signal)
    }
    const cpuStall = cpu.status === "fulfilled" ? psi(cpu.value) : undefined
    const busy = this.cpu.busy()
    if (cpuStall !== undefined && busy !== undefined) result.cpu = linuxCpuSignal(cpuStall, busy, loadPerCore())
    else if (busy !== undefined) result.cpu = cpuSignal(busy, loadPerCore(), "load average")
    if (attribution.status === "fulfilled") Object.assign(result, attribution.value)
    return result
  }
  breakdown() { return processBreakdown() }
  dispose() {}
}

// ---- Windows ----

/** Performance counters, in the order passed to typeperf. Counter names are
 * English; a localized Windows names them differently and these readings
 * may be unavailable. Physical memory also has a locale-independent OS API. */
export const WINDOWS_COUNTERS = [
  "\\Memory\\Available MBytes",
  "\\Memory\\% Committed Bytes In Use",
  "\\Memory\\Pages Input/sec",
  "\\Processor Information(_Total)\\% Processor Time",
  "\\System\\Processor Queue Length",
] as const

/** Splits one typeperf CSV row: every field is double-quoted. */
export function typeperfRow(line: string): string[] | undefined {
  if (!line.startsWith("\"")) return undefined
  const fields = [...line.matchAll(/"((?:[^"]|"")*)"/g)].map(match => match[1].replaceAll("\"\"", "\""))
  return fields.length === WINDOWS_COUNTERS.length + 1 ? fields : undefined
}

export type WindowsCounters = {
  availableMB?: number; committedPercent?: number; pagesInput?: number
  busyPercent?: number; queue?: number
}

export function windowsCounters(row: string[]): WindowsCounters | undefined {
  // The header row starts with "(PDH-CSV 4.0)" and holds counter paths, not numbers.
  if (row[0].startsWith("(PDH-CSV")) return undefined
  const values = row.slice(1).map(field => {
    if (field.trim() === "") return undefined
    const value = Number(field)
    return Number.isFinite(value) && value >= 0 ? value : undefined
  })
  const [availableMB, committedPercent, pagesInput, busyPercent, queue] = values
  return { availableMB, committedPercent, pagesInput, busyPercent, queue }
}

/** Microsoft's published guidance: healthy above 10% or 4 GB available, critical below 1% or 500 MB. */
export function windowsMemorySignal(availableMB: number | undefined, totalMB: number, committedPercent: number | undefined, pagesInput: number | undefined, counterSample?: number): MemoryReading {
  return { platform: "win32", availableMB, availablePercent: availableMB === undefined ? undefined : availableMB / totalMB * 100, committedPercent, pagesInput, counterSample }
}

export class WindowsProbe implements Probe {
  private child: ChildProcess | undefined
  private latest: { counters: WindowsCounters; at: number; id: number } | undefined
  private sequence = 0
  private disposed = false
  private restartAt = 0
  private buffer = ""
  private readonly intervalSeconds: number
  private readonly launch: (args: string[]) => ChildProcess
  constructor(intervalSeconds: number, launch: (args: string[]) => ChildProcess = args =>
    spawn("typeperf", args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] })) {
    this.intervalSeconds = intervalSeconds
    this.launch = launch
  }
  private start(now: number) {
    if (this.child !== undefined || this.disposed || now < this.restartAt) return
    this.buffer = ""
    this.latest = undefined
    // One long-running collector instead of a process per sample.
    const child = this.launch([...WINDOWS_COUNTERS, "-si", String(this.intervalSeconds)])
    this.child = child
    child.stdout?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk
      const lines = this.buffer.split(/\r?\n/)
      this.buffer = lines.pop() as string
      for (const line of lines) {
        const row = typeperfRow(line.trim())
        const counters = row === undefined ? undefined : windowsCounters(row)
        if (counters !== undefined) this.latest = { counters, at: Date.now(), id: ++this.sequence }
      }
    })
    const ended = () => {
      if (this.child === child) this.child = undefined
      this.restartAt = Date.now() + 60_000
    }
    child.on("error", ended)
    child.on("exit", ended)
  }
  async sample(now: number): Promise<Measurements> {
    this.start(now)
    const latest = this.latest
    // A stale row means the collector stopped; its old values say nothing about now.
    const stale = latest !== undefined && now - latest.at > this.intervalSeconds * 3000
    const row = stale ? undefined : latest
    const c = row?.counters ?? {}
    const availableMB = c.availableMB === undefined ? freemem() / MB : c.availableMB
    const result: Measurements = { memory: {
      ...windowsMemorySignal(availableMB, totalmem() / MB, c.committedPercent, c.pagesInput, row?.id),
      availableSource: c.availableMB === undefined ? "os.freemem" : "typeperf",
    } }
    if (stale) result.timedOut = ["typeperf"]
    if (c.busyPercent !== undefined && c.queue !== undefined) result.cpu = cpuSignal(c.busyPercent, c.queue / cpus().length, "processor queue")
    return result
  }
  dispose() {
    this.disposed = true
    this.child?.kill()
    this.child = undefined
  }
}

export function platformProbe(intervalSeconds: number): Probe | undefined {
  if (process.platform === "darwin") return new DarwinProbe()
  if (process.platform === "linux") return new LinuxProbe()
  if (process.platform === "win32") return new WindowsProbe(intervalSeconds)
  return undefined
}

// ---- Largest processes, for the status tool ----

/** Shown instead of a process name that cannot be verified as the executable's:
 * outside macOS, `comm` is writable by the process and can hold any text. */
export const WITHHELD_NAME = "(name withheld)"

/** `ps -Ao pid=,ppid=,rss=,%cpu=,ucomm=` on macOS, `comm=` elsewhere; rss is in kilobytes.
 * Names are shown only when `verifiedNames` (macOS `ucomm`, which a process
 * cannot rewrite); otherwise every row is kept with a withheld name. */
export function psProcesses(text: string, verifiedNames: boolean): ProcessInfo[] {
  const result: ProcessInfo[] = []
  for (const line of text.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.+)$/.exec(line)
    if (match === null) continue
    result.push({ pid: Number(match[1]), ppid: Number(match[2]), memoryMB: Number(match[3]) / 1024, metric: "rss", cpu: Number(match[4]), name: verifiedNames ? basename(match[5].trim()) : WITHHELD_NAME })
  }
  return result
}

/** `tasklist /fo csv /nh`: image name, PID, session name, session number, "12,345 K". */
export function tasklistProcesses(text: string): ProcessInfo[] {
  const result: ProcessInfo[] = []
  for (const line of text.split(/\r?\n/)) {
    const fields = [...line.matchAll(/"([^"]*)"/g)].map(match => match[1])
    if (fields.length < 5) continue
    const kilobytes = Number.parseInt(fields[4].replace(/[^\d]/g, ""), 10)
    if (!Number.isFinite(kilobytes)) continue
    result.push({ pid: Number(fields[1]), ppid: undefined, memoryMB: kilobytes / 1024, metric: "rss", cpu: undefined, name: fields[0] })
  }
  return result
}

/** Reads every readable process's footprint on macOS. Never throws, so a caller
 * must decide what a missing footprint means for it. */
export async function readFootprints(
  verify: () => Promise<FootprintHelper> = verifyFootprintHelper,
  execute: (path: string) => Promise<string> = path => collect(path, []),
): Promise<FootprintReading> {
  try {
    const helper = await bounded("footprint helper verification", COLLECTOR_TIMEOUT, () => ({ result: verify(), cancel() {} }))
    if (!helper.ok) return { status: "unavailable", reason: helper.reason }
    const footprints = parseFootprints(await execute(helper.path))
    return footprints.size === 0 ? { status: "failed", reason: "footprint helper returned nothing", timedOut: false } : { status: "ok", footprints }
  } catch (error) {
    const timedOut = error instanceof CollectorTimeout
    return { status: "failed", reason: timedOut ? "footprint helper timed out" : "footprint helper failed", timedOut }
  }
}

/** `footprint` is undefined where RSS is the platform's normal measure; on
 * macOS it says whether footprints were read and, if not, why the list holds RSS. */
export type ProcessList = { items: ProcessInfo[]; metric: MemoryMetric; footprint: FootprintReading | undefined }

export async function processes(): Promise<ProcessList> {
  if (process.platform === "win32") return { items: tasklistProcesses(await collect("tasklist", ["/fo", "csv", "/nh"])), metric: "rss", footprint: undefined }
  if (process.platform !== "darwin") return { items: psProcesses(await collect("ps", ["-Ao", "pid=,ppid=,rss=,%cpu=,comm="]), false), metric: "rss", footprint: undefined }
  // In this order, a listed process missing from the footprints can only have exited.
  const items = psProcesses(await collect("ps", ["-Ao", "pid=,ppid=,rss=,%cpu=,ucomm="]), true)
  const footprint = await readFootprints()
  return footprint.status === "ok" ? { items: applyFootprints(items, footprint.footprints), metric: "footprint", footprint } : { items, metric: "rss", footprint }
}

export type AttributedMemory = { agentsMB: number; otherMB: number; agentsMetric: TotalMetric }

/** Windows has no parent IDs here. */
export async function processMemory(): Promise<AttributedMemory | undefined> {
  return process.platform === "win32" ? undefined : sampledMemory(await processes(), process.pid)
}

/** An accounting estimate, not physical memory ownership. A failed footprint
 * reading leaves the sample unknown instead of substituting RSS; one that timed
 * out is rethrown as such, because a timeout is evidence of a stall. */
export function sampledMemory(list: ProcessList, root: number): AttributedMemory | undefined {
  if (list.footprint !== undefined && list.footprint.status === "failed") {
    if (list.footprint.timedOut) throw new CollectorTimeout("footprint helper")
    return undefined
  }
  return attributeMemory(list.items, root)
}

export function attributeMemory(list: readonly ProcessInfo[], root: number): AttributedMemory | undefined {
  if (!list.some(item => item.pid === root) || list.some(item => item.ppid === undefined)) return undefined
  const mine = descendants(list, root)
  mine.add(root)
  let agentsMB = 0
  let otherMB = 0
  for (const item of list) {
    if (mine.has(item.pid)) agentsMB += item.memoryMB
    else otherMB += item.memoryMB
  }
  return { agentsMB, otherMB, agentsMetric: totalMetric(list.filter(item => mine.has(item.pid))) as TotalMetric }
}

type Parented = { pid: number; ppid: number | undefined }

function childMap(list: readonly Parented[]): Map<number, number[]> {
  const children = new Map<number, number[]>()
  for (const item of list) {
    if (item.ppid === undefined) continue
    const siblings = children.get(item.ppid)
    if (siblings === undefined) children.set(item.ppid, [item.pid])
    else siblings.push(item.pid)
  }
  return children
}

function descendantsFrom(children: ReadonlyMap<number, readonly number[]>, root: number): Set<number> {
  const found = new Set<number>()
  const pending = [root]
  while (pending.length > 0) {
    const next = children.get(pending.pop() as number)
    if (next === undefined) continue
    for (const pid of next) if (!found.has(pid)) { found.add(pid); pending.push(pid) }
  }
  return found
}

/** Processes descended from `root`, such as commands the agents started through the OpenCode service. */
export function descendants(list: readonly Parented[], root: number): Set<number> {
  return descendantsFrom(childMap(list), root)
}

// ---- Diagnostic process breakdown, for the log only ----

/** `name` is the only identity ever logged: the verified kernel name, or
 * WITHHELD_NAME. `kernelName` and `args` stay in memory for classification and
 * are never logged or displayed. */
export type BreakdownProcess = { pid: number; ppid: number; uid: number; memoryMB: number; metric: MemoryMetric; ageSeconds: number | undefined; name: string; kernelName: string; args: string | undefined }

const LINGERING_10M = 10 * 60
const LINGERING_60M = 60 * 60
const OTHER_TOP_LIMIT = 5

const SHELL_NAMES = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "ash", "nu", "pwsh", "cmd.exe", "powershell", "powershell.exe",
])

const BUILD_TEST_NAMES = new Set([
  "vitest", "jest", "mocha", "pytest", "rspec", "phpunit",
  "tsc", "tsgo", "tsserver", "eslint", "oxlint", "biome", "prettier", "stylelint",
  "ruff", "mypy", "pyright", "flake8", "pylint", "black", "rubocop", "golangci-lint",
  "esbuild", "swc", "rollup", "webpack", "rspack", "parcel", "turbo", "nx",
  "make", "gmake", "cmake", "ninja", "gcc", "g++", "clang", "clang++", "cc", "c++", "ld", "lld",
  "rustc", "rust-analyzer", "clippy-driver", "swiftc", "xcodebuild", "javac", "gradle", "mvn", "bazel",
])

const PKG_INSTALL_NAMES = new Set(["pip", "pip3", "pipx", "conda", "mamba", "node-gyp", "prebuild-install"])

const INTERPRETERS = /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl)$/i

/** Parses POSIX `ps -o etime=` values (`[[dd-]hh:]mm:ss`) into elapsed seconds. */
export function parseElapsedSeconds(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  if (match === null) return undefined
  const days = match[1] === undefined ? 0 : Number(match[1])
  const hours = match[2] === undefined ? 0 : Number(match[2])
  const minutes = Number(match[3])
  const seconds = Number(match[4])
  if (minutes >= 60 || seconds >= 60) return undefined
  if (match[1] !== undefined && hours >= 24) return undefined
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds
}

/** `ps -A -o pid=,ppid=,uid=,rss=,etime=,ucomm=` on macOS, `comm=` elsewhere. The fixed fields are parsed on
 * their own and everything after them is the name, so no character in the name
 * can drop the row. macOS `ucomm` is the kernel's executable name, which a
 * process cannot rewrite (`comm` there follows argv[0] and process titles), so
 * it is `verifiedNames`. Elsewhere a process can write any text into `comm`; its
 * first word is used only for classification and the logged name is withheld. */
export function psIdentities(text: string, verifiedNames: boolean): BreakdownProcess[] {
  const result: BreakdownProcess[] = []
  for (const line of text.split("\n")) {
    const match = /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+([\d:-]+)(?:[ \t]+|$)/.exec(line)
    if (match === null) continue
    const comm = line.slice(match[0].length).trim()
    const kept = verifiedNames ? comm : comm.split(/\s/)[0]
    const kernelName = kept === "" ? "" : basename(kept)
    result.push({
      pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), memoryMB: Number(match[4]) / 1024, metric: "rss",
      ageSeconds: parseElapsedSeconds(match[5]), name: verifiedNames ? kernelName : WITHHELD_NAME, kernelName, args: undefined,
    })
  }
  return result
}

/** `ps -A -ww -o pid=,args=`: the PID, then the opaque argument text. */
export function psArguments(text: string): Map<number, string> {
  const result = new Map<number, string>()
  for (const line of text.split("\n")) {
    const match = /^[ \t]*(\d+)(?:[ \t]+|$)/.exec(line)
    if (match !== null) result.set(Number(match[1]), line.slice(match[0].length).trim())
  }
  return result
}

/** The executable and, for interpreters, the script: the parts of a command
 * line that identify the program, as opposed to free-form arguments. */
export function commandHead(args: string): string {
  const tokens = args.trim().split(/\s+/)
  const program = basename(tokens[0])
  if (!INTERPRETERS.test(program)) return tokens[0]
  const python = /^python/i.test(program)
  // Evaluated code has no script; these options take the next token as their value.
  const evaluates = python ? new Set(["-c"]) : new Set(["-e", "--eval", "-p", "--print"])
  const takesValue = python ? new Set(["-W", "-X"]) :
    new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--input-type", "--title"])
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]
    if (evaluates.has(token) || [...evaluates].some(option => option.startsWith("--") && token.startsWith(`${option}=`))) break
    if (takesValue.has(token)) { i += 1; continue }
    if (token === "--" || (python && token === "-m")) return tokens[i + 1] === undefined ? tokens[0] : `${tokens[0]} ${tokens[i + 1]}`
    if ((program === "bun" || program === "deno") && token === "run") continue
    if (token.startsWith("-")) continue
    return `${tokens[0]} ${token}`
  }
  return tokens[0]
}

/** Classifies a process for diagnostic logging. Executable identity (the
 * kernel process name, then the command head) decides service, shell, agy and claude
 * before any free-form argument text is inspected, so prompts and shell command
 * strings never relabel the process carrying them. */
export function classifyProcess(proc: Pick<BreakdownProcess, "pid" | "kernelName" | "args">, root: number): ProcessCategory {
  const name = proc.kernelName.trim().replace(/^-/, "").toLowerCase()
  const args = proc.args === undefined ? proc.kernelName : proc.args
  const head = commandHead(args)

  if (proc.pid === root || name === "opencode-cli" || name === "opencode-pty" || name === "opencode-server") return "service"
  if (SHELL_NAMES.has(name)) return "shell"
  if (name === "agy" || name === "antigravity-cli" || name === "antigravity" || name.startsWith("antigravity ")) return "agy"
  if (name === "claude") return "claude"
  if ((name.startsWith("language_server") && /antigravity/i.test(head)) || /\/\.gemini\/antigravity\//i.test(head)) return "agy"
  if (/(?:^|[\s/])(?:@anthropic-ai\/claude-code|claude-code)(?:[\s/]|$)/i.test(head)) return "claude"

  const isTestInvocation =
    /(?:^|\s)--test\b/i.test(args) ||
    /(?:^|[\s/])(?:vitest|jest|mocha|pytest|playwright\s+test)(?:\b|$)/i.test(args) ||
    /(?:^|[\s/])[^\s/]+(?:(?:\.|[-_])(?:test|spec)|-(?:smoke|verify))\.[cm]?[jt]sx?(?:\s|$)/i.test(args)

  if (
    /^mcp(?:[-_.]|$)|[-_]mcp(?:[-_.]|$)/i.test(name) ||
    (name === "safaridriver" && /(?:^|\s)--mcp(?:\s|$)/i.test(args)) ||
    (!isTestInvocation && (
      /(?:^|\s)(?:--mcp|mcp)(?:\s|$)/i.test(args) ||
      /\/\.bin\/mcp(?:[-_.a-z0-9]*)(?:\s|$)/i.test(args) ||
      /(?:^|[\s/])(?:mcp-remote|firecrawl-mcp|@modelcontextprotocol\/|@[a-z0-9._-]+\/mcp\b|[a-z0-9._-]+-mcp(?:@|\b)|mcp-server(?:[-_a-z0-9]*)?)/i.test(args) ||
      /\/opencode-mcp\/|\/\.gemini\/config\/plugins\/[^/\s]+\/(?:server|launcher)\.[cm]?[jt]s\b/i.test(args)
    ))
  ) return "mcp"

  if (
    /^(?:google chrome|chromium|chrome|firefox|nightly|safari|safaridriver|msedge|microsoft edge|brave browser|webkit|headless_shell|chrome-headless-shell|chrome_crashpad_handler|plugin-container|chromedriver|geckodriver|msedgedriver)/i.test(name) ||
    (name === "playwright" && !/\btest\b/i.test(args)) ||
    /ms-playwright\//i.test(args) ||
    /playwright-core\/lib\/entry\/cliDaemon|@playwright\/cli|playwright-cli\b/i.test(args) ||
    /(?:^|[\s/])driver\.m?js\s+(?:chromium|chrome|firefox|webkit)\b/i.test(args)
  ) return "browser"

  if (
    /^(?:next-server|uvicorn|gunicorn|nodemon|http-server|live-server|storybook|start-storybook|air|puma)(?:\b|$)/i.test(name) ||
    /(?:^|[\s/])next(?:\.[cm]?js)?\s+(?:dev|start)(?:\s|$)/i.test(args) ||
    /\bnext-server\b/i.test(args) ||
    (/(?:^|[\s/])vite(?:\.[cm]?js)?(?:\s|$)/i.test(args) && !/(?:^|[\s/])vite(?:\.[cm]?js)?\s+(?:build|optimize)\b/i.test(args)) ||
    /(?:^|[\s/])(?:astro|nuxt|remix|react-router|svelte-kit|wrangler|vercel|netlify|convex|storybook)\s+(?:dev|preview|start)(?:\s|$)/i.test(args) ||
    /(?:^|[\s/])(?:webpack-dev-server|webpack\s+serve|parcel\s+serve|http-server|live-server|nodemon|ts-node-dev|uvicorn|gunicorn)(?:\s|$)/i.test(args) ||
    /(?:^|[\s/])esbuild\b[^\n]*--serve\b/i.test(args) ||
    /(?:^|\s)(?:tsx\s+watch|flask\s+run|manage\.py\s+runserver|rails\s+(?:server|s)|cargo\s+watch|expo\s+start|php\s+-S|http\.server)(?:\s|$)/i.test(args) ||
    /(?:^|\s)(?:npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+(?:dev|start|serve|preview)(?:[:\s]|$)/i.test(args)
  ) return "devServer"

  if (
    BUILD_TEST_NAMES.has(name) ||
    isTestInvocation ||
    /(?:^|[\s/])(?:ava|tap|cypress|rspec)(?:\s|$)/i.test(args) ||
    /(?:^|\s)(?:go|cargo|bun|deno|dotnet|swift)\s+(?:test|build|check|clippy|vet|bench)(?:\s|$)/i.test(args) ||
    /(?:^|[\s/])(?:tsc|tsgo|tsserver|eslint|oxlint|biome|prettier|stylelint|ruff|mypy|pyright|esbuild|rollup|webpack|rspack|tsup|unbuild|turbo|nx)(?:\.[cm]?js)?(?:\s|$)/i.test(args) ||
    /(?:^|[\s/])(?:vite|next|astro|nuxt|remix|react-router|svelte-kit|parcel)\s+build(?:\s|$)/i.test(args) ||
    /(?:^|\s)(?:npm|pnpm|yarn|bun)\s+(?:test|(?:run\s+)?(?:test|build|typecheck|lint|check|verify|format|fmt)(?:[:\s-][^\s]*)?)(?:\s|$)/i.test(args)
  ) return "buildTest"

  if (
    PKG_INSTALL_NAMES.has(name) ||
    /(?:^|\s)(?:npm|pnpm|yarn|bun)\s+(?:install|i|ci|add|remove|uninstall|update|up|upgrade|audit|dedupe|rebuild|fetch|pack|publish)(?:\s|$)/i.test(args) ||
    /(?:^|\s)uv\s+(?:pip|sync|add|remove|install|venv|tool\s+install)(?:\s|$)/i.test(args) ||
    /(?:^|\s)(?:poetry|brew|cargo|gem|bundle|composer|apt|apt-get|dpkg|apk|dnf|yum|pacman)\s+(?:install|add|upgrade|reinstall|update|sync|fetch|bundle)(?:\s|$)/i.test(args)
  ) return "pkgInstall"

  return "other"
}

/** Heuristic, unverified: a PID-1 parent shows only that the original parent
 * is gone (or the process daemonized itself), not that an agent started it.
 * Limited to the service's own user and to markers that point at agent work:
 * an executable or script path in an agent worktree, a Playwright-managed
 * browser or the Playwright CLI daemon, or OpenCode's runtime directories and
 * helpers; or a direct child that is a Playwright-managed browser. */
export function isEscapeCandidateRoot(proc: BreakdownProcess, uid: number, children: readonly BreakdownProcess[]): boolean {
  if (proc.ppid !== 1 || proc.uid !== uid) return false
  const name = proc.kernelName.trim().replace(/^-/, "").toLowerCase()
  const args = proc.args === undefined ? proc.kernelName : proc.args
  const head = commandHead(args)
  // Desktop apps and independent OpenCode services are never agent leftovers.
  if (/\.app\/Contents\//.test(args) && !PLAYWRIGHT_BROWSER.test(head)) return false
  if (name === "opencode-cli" && /\bserve\b/.test(args)) return false

  // Markers come only from the executable or script path, never free-form arguments.
  if (name === "opencode-pty" || AGENT_WORK.test(head)) return true
  // A driver started by a relative script path is recognized by the Playwright browser it launched.
  return children.some(child => child.uid === uid && PLAYWRIGHT_BROWSER.test(commandHead(child.args === undefined ? child.kernelName : child.args)))
}

const PLAYWRIGHT_BROWSER = /\/ms-playwright\//i
const AGENT_WORK = /\/\.worktrees\/|\/ms-playwright\/|playwright-core\/lib\/entry\/cliDaemon|@playwright\/cli\/|\/(?:\.cache|\.local\/state|\.local\/share|\.config)\/opencode\/|\/opencode-mcp\//i

function summarizeScope(items: readonly BreakdownProcess[], root: number): ScopeBreakdown {
  let memoryMB = 0
  let over10mMB = 0
  let over10mCount = 0
  let over60mMB = 0
  let over60mCount = 0
  const totals = new Map<ProcessCategory, CategorySummary>()
  const otherNames = new Map<string, { memoryMB: number; count: number }>()

  for (const item of items) {
    const category = classifyProcess(item, root)
    const is10m = item.ageSeconds !== undefined && item.ageSeconds >= LINGERING_10M
    const is60m = item.ageSeconds !== undefined && item.ageSeconds >= LINGERING_60M
    memoryMB += item.memoryMB
    if (is10m) { over10mMB += item.memoryMB; over10mCount += 1 }
    if (is60m) { over60mMB += item.memoryMB; over60mCount += 1 }
    let entry = totals.get(category)
    if (entry === undefined) {
      entry = { memoryMB: 0, count: 0, over10mMB: 0, over10mCount: 0, over60mMB: 0, over60mCount: 0 }
      totals.set(category, entry)
    }
    entry.memoryMB += item.memoryMB
    entry.count += 1
    if (is10m) { entry.over10mMB += item.memoryMB; entry.over10mCount += 1 }
    if (is60m) { entry.over60mMB += item.memoryMB; entry.over60mCount += 1 }
    if (category === "other") {
      const label = item.name === "" ? "<unknown>" : item.name
      const named = otherNames.get(label)
      if (named === undefined) otherNames.set(label, { memoryMB: item.memoryMB, count: 1 })
      else { named.memoryMB += item.memoryMB; named.count += 1 }
    }
  }

  const categories: Partial<Record<ProcessCategory, CategorySummary>> = {}
  for (const [category, entry] of totals) {
    categories[category] = {
      memoryMB: round(entry.memoryMB, 1),
      count: entry.count,
      over10mMB: round(entry.over10mMB, 1),
      over10mCount: entry.over10mCount,
      over60mMB: round(entry.over60mMB, 1),
      over60mCount: entry.over60mCount,
    }
  }

  const scope: ScopeBreakdown = {
    metric: totalMetric(items),
    memoryMB: round(memoryMB, 1),
    count: items.length,
    over10mMB: round(over10mMB, 1),
    over10mCount,
    over60mMB: round(over60mMB, 1),
    over60mCount,
    categories,
  }
  if (otherNames.size > 0) {
    scope.otherTop = [...otherNames.entries()]
      .map(([name, info]) => ({ name, memoryMB: round(info.memoryMB, 1), count: info.count }))
      .sort((a, b) => b.memoryMB - a.memoryMB || a.name.localeCompare(b.name))
      .slice(0, OTHER_TOP_LIMIT)
  }
  return scope
}

export function breakdown(list: readonly BreakdownProcess[], root: number, uid: number): ProcessBreakdown | undefined {
  if (!list.some(item => item.pid === root)) return undefined
  const children = childMap(list)
  const mine = descendantsFrom(children, root)
  mine.add(root)
  const byPid = new Map(list.map(item => [item.pid, item]))
  const candidates = new Set<number>()
  for (const item of list) {
    if (mine.has(item.pid)) continue
    const childPids = children.get(item.pid)
    const direct = childPids === undefined ? [] : childPids.map(pid => byPid.get(pid) as BreakdownProcess)
    if (!isEscapeCandidateRoot(item, uid, direct)) continue
    candidates.add(item.pid)
    for (const pid of descendantsFrom(children, item.pid))
      if (!mine.has(pid) && (byPid.get(pid) as BreakdownProcess).uid === uid) candidates.add(pid)
  }
  return {
    agents: summarizeScope(list.filter(item => mine.has(item.pid)), root),
    escapeCandidates: summarizeScope(list.filter(item => candidates.has(item.pid)), -1),
  }
}

/** A heavier scan, separate from attribution and taken only when a log line is
 * written. Its failure leaves only the breakdown unknown. */
export async function processBreakdown(): Promise<ProcessBreakdown | undefined> {
  if (process.platform === "win32") return undefined
  const darwin = process.platform === "darwin"
  const [identities, args] = await Promise.all([
    collect("ps", ["-A", "-o", `pid=,ppid=,uid=,rss=,etime=,${darwin ? "ucomm" : "comm"}=`]),
    collect("ps", ["-A", "-ww", "-o", "pid=,args="]),
  ])
  const footprint = darwin ? await readFootprints() : undefined
  const argsByPid = psArguments(args)
  const list = psIdentities(identities, darwin).map(item => ({ ...item, args: argsByPid.get(item.pid) }))
  const uid = (process.getuid as () => number)()
  return breakdown(footprint !== undefined && footprint.status === "ok" ? applyFootprints(list, footprint.footprints) : list, process.pid, uid)
}
