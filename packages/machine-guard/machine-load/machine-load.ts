import type { Plugin } from "@opencode/plugin"
import { appendFile, mkdir, rename, stat } from "node:fs/promises"
import { dirname, isAbsolute } from "node:path"
import { formatDuration } from "@opencode-kit/core/runtime"
import { descendants, platformProbe, processes, type Level, type Measurements, type MemoryReading, type Probe, type ProcessBreakdown, type Signal } from "../machine-load-probes.ts"
import { totalMetric, type TotalMetric } from "../darwin-footprint.ts"

export const label = "Machine load (OpenCode local plugin)"
export const ENTRY_KEY = "machine-load"
export type Resource = "memory" | "cpu" | "harness"
export const RESOURCES: readonly Resource[] = ["memory", "cpu", "harness"]
export const NOTIFYING: ReadonlySet<Resource> = new Set(["memory", "cpu"])
export const SAMPLE_SECONDS = 5
export const RECOVER = 60_000
/** Evidence must last this long before agents are told; shorter blips still hold machine.wait but never notify. */
export const NOTICE_HOLD = 30_000
/** A longer gap between samples is sleep or a stall of this monitor; sustained timers restart. */
export const GAP = 30_000
/** After a collector timeout or sampling gap, missing readings count as a stall for this long.
 * It outlasts the 60 s paging window that has to refill; later than that, they are simply missing. */
export const INTERRUPTION = 120_000
/** Spacing between agents released from machine.wait, so they don't all resume at once. */
export const RELEASE_SPACING = 20_000
export const WAIT_MINUTES = { default: 10, max: 60 }

const names: Record<Resource, string> = { memory: "memory", cpu: "CPU", harness: "the OpenCode service" }

// ---- Detection ----

export type Truth = boolean | null
/** `noticeSince`: earliest current evidence start among the rules that qualify for the notice level, if any is ongoing. */
export type Track = { level: Level; noticeLevel: Level; signal: Signal | undefined; at: number | undefined; noticeSince: number | undefined }
export const idle = (): Track => ({ level: 0, noticeLevel: 0, signal: undefined, at: undefined, noticeSince: undefined })
/** `noticed` latches once confirmed evidence has lasted NOTICE_HOLD and clears with `active`. */
export type Rule = { resource: "memory" | "cpu"; tier: 1 | 2; result: Truth; confirmed: Truth; active: boolean; noticed: boolean; since: number | undefined; clearSince: number | undefined }
const known = (value: number | undefined, test: (value: number) => boolean): Truth => value === undefined || !Number.isFinite(value) ? null : test(value)
const all = (...values: Truth[]): Truth => values.includes(false) ? false : values.includes(null) ? null : true
const any = (...values: Truth[]): Truth => values.includes(true) ? true : values.includes(null) ? null : false
type Sample = { at: number; paging: number | undefined; pagesInput: number | undefined; counterSample: number | undefined; lag: number | undefined; agentsMB: number | undefined; agentsMetric: TotalMetric | undefined }

/** Time-weighted rates covering the entire window. Missing intervals and sleep
 * gaps invalidate it, rather than substituting zero or a shorter average. */
export function average(samples: readonly Sample[], key: "paging" | "pagesInput", now: number, window = 60_000): number | undefined {
  let integral = 0
  let covered = 0
  for (let i = 1; i < samples.length; i++) {
    const sample = samples[i]
    const previous = samples[i - 1]
    const start = Math.max(previous.at, now - window)
    const end = Math.min(sample.at, now)
    if (end <= start) continue
    const value = sample[key]
    if (value === undefined || sample.at - previous.at > GAP) return undefined
    integral += value * (end - start)
    covered += end - start
  }
  return covered === window ? integral / covered : undefined
}

/** Largest timer delay in milliseconds seen in the OpenCode service since the last sample. */
export function harnessSignal(lagMs: number): Signal {
  return {
    above: 0,
    calm: true,
    detail: `the OpenCode service responded up to ${(lagMs / 1000).toFixed(1)} s late`,
  }
}

export class Detector {
  tracks: Record<Resource, Track> = { memory: idle(), cpu: idle(), harness: idle() }
  rules: Record<string, Rule> = {}
  raw: Measurements = {}
  lagMs: number | undefined
  pagingMBps: number | undefined
  pagingAverageMBps: number | undefined
  full: Truth = null
  unavailable: string[] = []
  private history: Sample[] = []
  private at: number | undefined

  update(measurements: Measurements, now: number, lagMs: number | undefined = undefined) {
    const continuous = this.at !== undefined && now > this.at && now - this.at <= GAP
    if (!continuous) {
      this.history = []
      for (const rule of Object.values(this.rules)) { rule.since = undefined; rule.clearSince = undefined }
    }
    this.at = now
    this.raw = measurements
    this.lagMs = lagMs
    const m = measurements.memory
    this.pagingMBps = m?.platform === "darwin" && m.swapinMBps !== undefined && m.swapoutMBps !== undefined ? m.swapinMBps + m.swapoutMBps :
      m?.platform === "win32" && m.pagesInput !== undefined ? m.pagesInput * 4096 / 1024 ** 2 : undefined
    this.history.push({ at: now, paging: this.pagingMBps, pagesInput: m?.pagesInput, counterSample: m?.counterSample, lag: lagMs, agentsMB: measurements.agentsMB, agentsMetric: measurements.agentsMetric })
    // Keep the boundary sample so windows can clip intervals accurately.
    while (this.history.length > 1 && this.history[1].at <= now - 300_000) this.history.shift()
    this.pagingAverageMBps = average(this.history, "paging", now)
    const pagingSamples = this.history.filter(sample => sample.at > now - 60_000 && sample.paging !== undefined && sample.paging >= 20).length
    const recent = this.history.slice(-6)
    const lagCount = recent.filter(sample => sample.lag !== undefined && sample.lag >= 1000).length
    const delayed: Truth = lagCount >= 2 ? true : recent.length < 6 || recent.some(sample => sample.lag === undefined) ? null : false
    const seen = new Set<string>()
    const rule = (name: string, resource: "memory" | "cpu", tier: 1 | 2, result: Truth, hold = 0) => {
      seen.add(name)
      let state = this.rules[name]
      if (state === undefined) state = this.rules[name] = { resource, tier, result, confirmed: null, active: false, noticed: false, since: undefined, clearSince: undefined }
      state.result = result
      if (result === null) { state.since = undefined; state.clearSince = undefined; state.confirmed = null; return }
      if (result) {
        state.clearSince = undefined
        if (state.since === undefined) state.since = now
        state.confirmed = now - state.since >= hold
        if (state.confirmed) state.active = true
        if (state.confirmed && now - state.since >= NOTICE_HOLD) state.noticed = true
      } else {
        state.since = undefined
        state.confirmed = false
        if (state.clearSince === undefined) state.clearSince = now
        if (now - state.clearSince >= RECOVER) { state.active = false; state.noticed = false }
      }
    }
    this.unavailable = []
    const need = (name: string, missing: boolean) => { if (missing) this.unavailable.push(name) }
    if (m?.platform === "darwin") {
      this.full = any(known(m.kernelLevel, value => value >= 2), known(m.availablePercent, value => value < 10))
      const critical = known(m.kernelLevel, value => value === 4)
      rule("kernel critical", "memory", 1, critical)
      rule("kernel critical for 30 s", "memory", 2, critical, 30_000)
      rule("paging 20 MB/s over 60 s", "memory", 1, known(this.pagingAverageMBps, value => value >= 20 && pagingSamples >= 3))
      rule("paging 50 MB/s with repeated service lag", "memory", 2, all(known(this.pagingAverageMBps, value => value >= 50), delayed))
      need("kernel pressure", m.kernelLevel === undefined)
      need("60 s paging window", this.pagingAverageMBps === undefined)
    } else if (m?.platform === "win32") {
      this.full = any(known(m.committedPercent, value => value >= 80), known(m.availablePercent, value => value < 10))
      const faults = average(this.history, "pagesInput", now)
      const faultWindow = this.history.filter(sample => sample.at > now - 60_000)
      const elevated = faultWindow.filter(sample => sample.pagesInput !== undefined && sample.pagesInput >= 1000)
      const distinct = new Set(elevated.flatMap(sample => sample.counterSample === undefined ? [] : [sample.counterSample]))
      // Missing values may conceal elevated rows. Do not let a false persistence
      // result override an unknown average and start recovery without evidence.
      const incomplete = faultWindow.some(sample => sample.pagesInput === undefined || (sample.pagesInput >= 1000 && sample.counterSample === undefined))
      const persistent: Truth = distinct.size >= 3 ? true : incomplete ? null : false
      rule("commit 90%", "memory", 1, known(m.committedPercent, value => value >= 90))
      rule("low available memory with hard faults", "memory", 1, all(known(m.availablePercent, value => value < 5), known(faults, value => value >= 1000), persistent))
      rule("commit 95%", "memory", 2, known(m.committedPercent, value => value >= 95))
      rule("available memory below 1% or 500 MB", "memory", 2, any(known(m.availablePercent, value => value < 1), known(m.availableMB, value => value < 500)))
      rule("paging 50 MB/s with repeated service lag", "memory", 2, all(known(this.pagingAverageMBps, value => value >= 50), persistent, delayed))
      need("commit", m.committedPercent === undefined)
      need("available memory", m.availableMB === undefined || m.availablePercent === undefined)
      need("60 s hard-fault window", faults === undefined)
    } else if (m?.platform === "linux") {
      this.full = any(known(m.availablePercent, value => value < 10), known(m.some, value => value >= 5))
      rule("memory full PSI 5% for 30 s", "memory", 1, known(m.full, value => value >= 5), 30_000)
      rule("memory full PSI 20% or some PSI 50%", "memory", 2, any(known(m.full, value => value >= 20), known(m.some, value => value >= 50)))
      need("memory PSI full", m.full === undefined)
      need("memory PSI some", m.some === undefined)
    } else {
      this.full = null
      need("operating-system memory", true)
    }
    const baseline = this.history[0]
    const growthWindow = this.history.filter(sample => sample.at >= now - 300_000)
    // Only totals in one and the same metric are compared. A mixed total never is: a
    // process moving from RSS to footprint inside it would look like growth.
    const metric = measurements.agentsMetric
    const knownGrowth = growthWindow.flatMap(sample => sample.agentsMB === undefined || metric === undefined || metric === "mixed" || sample.agentsMetric !== metric ? [] : [sample.agentsMB])
    const lowest = knownGrowth.length === 0 ? undefined : Math.min(...knownGrowth)
    // Two known endpoints prove a rise despite a missing intermediate sample.
    // Only a negative result needs complete coverage of the whole window.
    const completeGrowth = knownGrowth.length === growthWindow.length && now - baseline.at >= 300_000
    const growth: Truth = lowest === undefined || measurements.agentsMB === undefined ? null : measurements.agentsMB - lowest > 2048 ? true : completeGrowth ? false : null
    rule("agents grew 2 GB within 5 min while memory full", "memory", 1, all(this.full, growth))
    const busy = measurements.cpu === undefined ? null : measurements.cpu.above >= 1
    rule("busy and queuing CPU for 60 s", "cpu", 1, busy, 60_000)
    // The CPU must itself be sustained; lag must corroborate it now.
    rule("sustained CPU pressure with repeated service lag", "cpu", 2, all(this.rules["busy and queuing CPU for 60 s"].confirmed, delayed))
    need("CPU", measurements.cpu === undefined)
    need("service lag", lagMs === undefined)
    // A failed platform reading must not silently retire its previous rules.
    for (const [name, state] of Object.entries(this.rules)) if (!seen.has(name)) {
      state.result = null; state.confirmed = null; state.since = undefined; state.clearSince = undefined
    }
    for (const [name, state] of Object.entries(this.rules)) if (state.active && state.result === null) need(name, true)
    for (const resource of RESOURCES) {
      const rules = Object.values(this.rules).filter(rule => rule.resource === resource)
      const active = rules.filter(rule => rule.active)
      const level: Level = active.some(rule => rule.tier === 2) ? 2 : active.length > 0 ? 1 : 0
      const noticed = active.filter(rule => rule.noticed)
      const noticeLevel: Level = noticed.some(rule => rule.tier === 2) ? 2 : noticed.length > 0 ? 1 : 0
      const starts = noticed.flatMap(rule => rule.tier === noticeLevel && rule.since !== undefined ? [rule.since] : [])
      const detail = resource === "harness" ? lagMs === undefined ? "service lag unknown" : harnessSignal(lagMs).detail : resource === "cpu" ? measurements.cpu?.detail : memoryDetail(measurements)
      this.tracks[resource] = { level, noticeLevel, at: now,
        signal: detail === undefined ? undefined : { above: level, calm: level === 0, detail },
        noticeSince: starts.length === 0 ? undefined : Math.min(...starts) }
    }
  }
  /** Highest level among resources that notify agents. */
  level(): Level {
    let result: Level = 0
    for (const resource of NOTIFYING) if (this.tracks[resource].level > result) result = this.tracks[resource].level
    return result
  }
  /** Highest notifying level whose evidence has lasted NOTICE_HOLD; what agents are told. */
  noticeLevel(): Level {
    let result: Level = 0
    for (const resource of NOTIFYING) if (this.tracks[resource].noticeLevel > result) result = this.tracks[resource].noticeLevel
    return result
  }
  pressured(): Resource[] {
    return RESOURCES.filter(resource => NOTIFYING.has(resource) && this.tracks[resource].level > 0)
  }
}

const memoryFields: Record<MemoryReading["platform"], readonly (keyof MemoryReading)[]> = {
  darwin: ["kernelLevel", "availablePercent", "swapinMBps", "swapoutMBps", "swapUsedMB", "swapTotalMB"],
  win32: ["availableMB", "availablePercent", "committedPercent", "pagesInput", "counterSample"],
  linux: ["some", "full", "availableMB", "availablePercent"],
}

export function memoryDetail(measured: Measurements): string {
  const m = measured.memory
  if (m === undefined) return "memory readings unknown"
  return `${m.platform}: ` + memoryFields[m.platform].map(key => `${key}=${m[key] === undefined ? "unknown" : m[key]}`).join(", ")
}

const metricNote: Record<TotalMetric, string> = {
  mixed: "physical footprint where macOS reports it, RSS for the rest, including some agent processes",
  footprint: "physical footprint, including compressed and swapped pages; RSS for other users' processes",
  rss: "RSS, which omits swapped pages and may count shared pages more than once",
}

export function attribution(measured: Measurements): string {
  if (measured.agentsMB === undefined || measured.otherMB === undefined || measured.agentsMetric === undefined) return "Agent versus other-app memory attribution is unknown."
  return `Process memory estimate (${metricNote[measured.agentsMetric]}): agents plus the OpenCode service ${Math.round(measured.agentsMB)} MB; other apps ${Math.round(measured.otherMB)} MB.` +
    (measured.otherMB > measured.agentsMB ? " Most measured process memory belongs to other apps; agents should avoid adding more load." : "")
}

// ---- Notices ----

const duration = (ms: number): string => formatDuration(ms, "seconds-or-minutes")

function evidence(detector: Detector, now: number): string {
  return RESOURCES.filter(resource => NOTIFYING.has(resource) && detector.tracks[resource].noticeLevel > 0).map(resource => {
    const track = detector.tracks[resource]
    const started = track.noticeSince
    const detail = track.signal === undefined ? "reading currently unavailable" : track.signal.detail
    return `${names[resource]} (${detail}${started === undefined ? "" : `, for ${duration(now - started)}`})`
  }).join("; ")
}

/** `opencode` sessions have machine.wait and machine.status; `agy` (Antigravity CLI) runs have no OpenCode tools. */
export type Audience = "opencode" | "agy"

export function pressureNotice(detector: Detector, now: number, audience: Audience = "opencode"): string {
  const severe = detector.noticeLevel() === 2
  const mostlyOthers = detector.raw.agentsMB !== undefined && detector.raw.otherMB !== undefined && detector.raw.otherMB > detector.raw.agentsMB
  const tools = audience === "opencode"
  return [
    `${label}: This computer is under ${severe ? "severe" : "sustained"} pressure: ${evidence(detector, now)}.`,
    attribution(detector.raw),
    "Every agent on this computer and the user share it.",
    "Until a machine-load notice says the pressure has cleared:",
    severe ? "stop any heavy command you started recently, such as a full test suite or build, that may be driving this pressure, and rerun it smaller once the pressure clears;" :
      "if a heavy command you started recently, such as a full test suite or build, may be driving this pressure, scale it down, or stop it if the pressure holds;",
    "let your other running commands finish only if they are quick or light;",
    "don't start new heavy work, such as builds, full test suites, browsers, development servers, local databases or additional sub-agents;",
    "if a test run can't wait, run only the relevant tests with fewer workers;",
    mostlyOthers ? "Avoid adding load rather than trying to reclaim memory from the user's other applications." :
      "Stop long-lived processes you started and no longer need.",
    severe ? "Avoid any new command beyond quick reads." : "",
    "Reading, searching, editing and reasoning can continue.",
    tools ? "If heavy work is all that's left, call machine.wait instead of checking repeatedly; it returns when capacity is available." :
      "Don't start new helpers. You cannot wait for capacity in this run: if heavy work is all that's left, stop and name in your final answer the work you deferred because of machine load, so your parent can run it later.",
    tools ? "machine.status shows the measurements and the largest processes." : "",
  ].filter(line => line !== "").join(" ")
}

export const recoveryNotice = `${label}: The machine-load pressure reported earlier has cleared, and no restriction is in effect. ` +
  "Resume deferred heavy work one command at a time rather than all at once."
export const observationNotice = `${label}: The monitor is now observation-only. Its earlier pressure advisory is no longer in effect. ` +
  "This does not mean the machine has recovered; machine.status shows the current readings."
const agyObservationNotice = `${label}: The monitor is now observation-only. Its earlier pressure advisory is no longer in effect. ` +
  "This does not mean the machine has recovered."

/** What a recipient last told `told` (a pressure level, 0 after recovery, undefined if never told) should be told now; undefined when nothing changes.
 * Pressure shorter than NOTICE_HOLD is never announced; recovery still waits for real capacity. */
export function nextNotice(monitor: Monitor, told: Level | undefined, now: number, audience: Audience = "opencode"): { text: string; told: Level } | undefined {
  if (monitor.options.mode === "observe")
    return told === undefined || told === 0 ? undefined : { text: audience === "opencode" ? observationNotice : agyObservationNotice, told: 0 }
  const level = monitor.detector.noticeLevel()
  if (level === 0) return told === undefined || told === 0 || !monitor.capacityAvailable() ? undefined : { text: recoveryNotice, told: 0 }
  if (told === level) return undefined
  return { text: pressureNotice(monitor.detector, now, audience), told: level }
}

// ---- Shared monitor ----

export type Mode = "observe" | "notify"
export type MachineLoadOptions = { mode: Mode; log: string }

export function machineLoadOptions(options: Readonly<Record<string, unknown>>): MachineLoadOptions {
  if (options.mode !== "observe" && options.mode !== "notify") throw new Error("Machine load needs mode \"observe\" or \"notify\"")
  if (typeof options.log !== "string" || !isAbsolute(options.log)) throw new Error("Machine load needs an absolute log path")
  return { mode: options.mode, log: options.log }
}

export type WaitOutcome = boolean | "unavailable"
type Waiter = { sessionID: string; resolve: (released: WaitOutcome) => void }

export type Clock = { now(): number; every(ms: number, action: () => void): () => void }
const realClock: Clock = {
  now: () => Date.now(),
  every(ms, action) {
    const timer = setInterval(action, ms)
    timer.unref()
    return () => clearInterval(timer)
  },
}

const LOG_LIMIT = 5 * 1024 * 1024
const nullUndefined = (_key: string, value: unknown) => value === undefined ? null : value
export const logLine = (entry: Record<string, unknown>, breakdown: ProcessBreakdown | null) =>
  `${JSON.stringify({ ...entry, breakdown }, nullUndefined)}\n`

export class Monitor {
  readonly detector = new Detector()
  readonly waiting: Waiter[] = []
  private lastRelease = Number.NEGATIVE_INFINITY
  private lag = 0
  private lagAt: number
  private readonly startedAt: number
  private interruption: { at: number; reason: string } | undefined
  private lastLog = Number.NEGATIVE_INFINITY
  private sampling = false
  private stopped = false
  private logging = false
  private scanning = false
  private logWarned = false
  private stops: (() => void)[] = []
  private listeners = new Set<() => void>()
  readonly probeMissing: boolean
  readonly options: MachineLoadOptions
  private readonly probe: Probe | undefined
  private readonly clock: Clock
  private minute: { at: number; paging: number | undefined; swapin: number | undefined; swapout: number | undefined; lag: number;
    agentsMB: number | undefined; agentsMetric: TotalMetric | undefined; busyPercent: number | undefined; queuePerCore: number | undefined; cpuSome: number | undefined }[] = []

  constructor(options: MachineLoadOptions, probe: Probe | undefined, clock: Clock = realClock) {
    this.options = options
    this.probe = probe
    this.clock = clock
    this.probeMissing = probe === undefined
    this.startedAt = clock.now()
    this.lagAt = this.startedAt
  }

  start() {
    if (this.stopped || this.stops.length > 0) return
    // A one-second timer that fires late shows the service's own event loop is behind.
    this.stops.push(this.clock.every(1000, () => {
      const now = this.clock.now()
      const late = now - this.lagAt - 1000
      this.lagAt = now
      if (late < GAP && late > this.lag) this.lag = late
    }))
    this.stops.push(this.clock.every(SAMPLE_SECONDS * 1000, () => { void this.sample() }))
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    for (const stop of this.stops) stop()
    this.stops = []
    this.probe?.dispose()
    for (const waiter of this.waiting.splice(0)) waiter.resolve(false)
  }

  onChange(listener: () => void) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  async sample() {
    if (this.sampling || this.stopped) return
    this.sampling = true
    try {
      let measured: Measurements = {}
      if (this.probe !== undefined) {
        try { measured = await this.probe.sample(this.clock.now()) } catch { measured = {} }
      }
      if (this.stopped) return
      const now = this.clock.now()
      const before = this.detector.level()
      const levels = RESOURCES.map(resource => this.detector.tracks[resource].level)
      const silent = now - this.lastSampleAt()
      this.detector.update(measured, now, this.lag)
      if (!this.readingsUnavailable(now)) this.interruption = undefined
      else if (silent > GAP) this.interruption = { at: now, reason: `sampling had stopped for ${duration(silent)}` }
      else if (measured.timedOut !== undefined && measured.timedOut.length > 0) this.interruption = { at: now, reason: `collectors timed out (${measured.timedOut.join(", ")})` }
      this.minute.push({ at: now, paging: this.detector.pagingMBps, swapin: measured.memory?.swapinMBps, swapout: measured.memory?.swapoutMBps, lag: this.lag,
        agentsMB: measured.agentsMB, agentsMetric: measured.agentsMetric, busyPercent: measured.cpu?.busyPercent, queuePerCore: measured.cpu?.queuePerCore, cpuSome: measured.cpu?.some })
      this.minute = this.minute.filter(sample => sample.at > now - 60_000)
      this.lag = 0
      const changed = RESOURCES.some((resource, index) => this.detector.tracks[resource].level !== levels[index])
      if (this.detector.level() !== before) for (const listener of this.listeners) listener()
      this.release(now)
      this.logDue(now, changed)
    } finally {
      this.sampling = false
    }
  }

  /** Lets the longest-waiting agent go once nothing that notifies is under pressure, one at a time. */
  release(now: number) {
    if (!this.stopped && this.readingsUnavailable(now)) {
      if (this.stall(now) !== undefined) return
      for (const waiter of this.waiting.splice(0)) waiter.resolve("unavailable")
      return
    }
    if (this.stopped || !this.capacityAvailable(now) || this.waiting.length === 0 || now - this.lastRelease < RELEASE_SPACING) return
    this.lastRelease = now
    this.waiting.shift()?.resolve(true)
  }

  wait(sessionID: string, minutes: number, signal: AbortSignal): Promise<WaitOutcome> {
    if (signal.aborted || this.stopped) return Promise.resolve(false)
    if (this.options.mode === "observe") return Promise.resolve(true)
    if (this.readingsUnavailable() && this.stall() === undefined) return Promise.resolve("unavailable")
    if (this.capacityAvailable() && this.waiting.length === 0) return Promise.resolve(true)
    return new Promise(resolve => {
      let done = false
      const waiter: Waiter = { sessionID, resolve: released => finish(released) }
      const stopTimer = this.clock.every(minutes * 60_000, () => finish(false))
      const finish = (released: WaitOutcome) => {
        if (done) return
        done = true
        stopTimer()
        signal.removeEventListener("abort", aborted)
        const index = this.waiting.indexOf(waiter)
        if (index >= 0) this.waiting.splice(index, 1)
        resolve(released)
      }
      const aborted = () => finish(false)
      signal.addEventListener("abort", aborted)
      this.waiting.push(waiter)
      this.release(this.clock.now())
    })
  }

  readingState(now = this.clock.now()): { ageMs: number | undefined; unavailable: string[] } {
    const at = this.detector.tracks.memory.at
    const unavailable = [...this.detector.unavailable]
    if (at === undefined) unavailable.push("no sample yet")
    else if (now < at) unavailable.push("sample clock is ahead of the current clock")
    else if (now - at > GAP) unavailable.push(`stale sample (${((now - at) / 1000).toFixed(1)} s old; limit ${GAP / 1000} s)`)
    return { ageMs: at === undefined ? undefined : now - at, unavailable }
  }

  readingsUnavailable(now = this.clock.now()): boolean {
    return this.readingState(now).unavailable.length > 0
  }

  private lastSampleAt(): number {
    const at = this.detector.tracks.memory.at
    return at === undefined ? this.startedAt : at
  }

  /** Why missing readings mean the machine is stalled, or undefined when they are known or simply not
   * offered here. A stall counts as continued severe pressure: machine.wait holds instead of giving up. */
  stall(now = this.clock.now()): string | undefined {
    if (this.probeMissing || !this.readingsUnavailable(now)) return undefined
    const silent = now - this.lastSampleAt()
    if (silent > GAP) return `no completed sample for ${duration(silent)}`
    if (this.interruption !== undefined && now - this.interruption.at <= INTERRUPTION) return this.interruption.reason
    return this.detector.level() > 0 ? "required readings went missing during active pressure" : undefined
  }

  /** Full-but-smooth memory is sufficient capacity. Unknown is a separate result. */
  capacityAvailable(now = this.clock.now()): boolean {
    return this.detector.level() === 0 && !this.readingsUnavailable(now)
  }

  /** Measurement snapshot shared by logging and its regression tests. No internal timers. */
  snapshot(now: number, kind: "change" | "sample") {
    return {
      at: new Date(now).toISOString(), kind, mode: this.options.mode, level: this.detector.level(), noticeLevel: this.detector.noticeLevel(), waiting: this.waiting.length,
      raw: { memory: this.detector.raw.memory === undefined ? null : {
        platform: this.detector.raw.memory.platform,
        ...Object.fromEntries(memoryFields[this.detector.raw.memory.platform].map(key => [key, this.detector.raw.memory?.[key]])),
      }, cpu: this.detector.raw.cpu === undefined ? null : {
        busyPercent: this.detector.raw.cpu.busyPercent, queuePerCore: this.detector.raw.cpu.queuePerCore, some: this.detector.raw.cpu.some,
      }, agentsMB: this.detector.raw.agentsMB, otherMB: this.detector.raw.otherMB, agentsMetric: this.detector.raw.agentsMetric,
        lagMs: this.detector.lagMs, pagingMBps: this.detector.pagingMBps, pagingAverageMBps: this.detector.pagingAverageMBps, memoryFull: this.detector.full },
      rules: Object.fromEntries(Object.entries(this.detector.rules).map(([name, rule]) => [name, {
        resource: rule.resource, tier: rule.tier, result: rule.result, confirmed: rule.confirmed, active: rule.active, noticed: rule.noticed,
      }])),
      unavailable: this.detector.unavailable, timedOut: this.detector.raw.timedOut, stall: this.stall(now),
      minute: { pagingMBps: summary(this.minute.map(sample => sample.paging)), swapinMBps: summary(this.minute.map(sample => sample.swapin)),
        swapoutMBps: summary(this.minute.map(sample => sample.swapout)), lagMs: summary(this.minute.map(sample => sample.lag)),
        agentsMB: summaryByMetric(this.minute),
        cpuBusyPercent: summary(this.minute.map(sample => sample.busyPercent)), cpuQueuePerCore: summary(this.minute.map(sample => sample.queuePerCore)),
        cpuSomePercent: summary(this.minute.map(sample => sample.cpuSome)) },
    }
  }

  /** Change lines are written at once without a breakdown. Minute lines scan
   * first, outside the writer, so a scan never holds back a change line. */
  private logDue(now: number, changed: boolean) {
    if (this.logging) return
    if (changed) {
      this.lastLog = now
      this.write(logLine(this.freeze(now, "change"), null))
    } else if (!this.scanning && now - this.lastLog >= 60_000) {
      this.lastLog = now
      const entry = this.freeze(now, "sample")
      this.scanning = true
      void this.scan().then(breakdown => this.write(logLine(entry, breakdown))).finally(() => { this.scanning = false })
    }
  }

  /** Freezes the entry before asynchronous work: rules mutate at every sample. */
  private freeze(now: number, kind: "change" | "sample"): Record<string, unknown> {
    return JSON.parse(JSON.stringify(this.snapshot(now, kind), nullUndefined)) as Record<string, unknown>
  }

  /** The diagnostic breakdown, or null when the probe has none or its scan fails. */
  async scan(): Promise<ProcessBreakdown | null> {
    try {
      const breakdown = await this.probe?.breakdown?.()
      return breakdown === undefined ? null : breakdown
    } catch {
      return null
    }
  }

  private write(line: string) {
    if (this.logging) return
    this.logging = true
    void this.append(line).finally(() => { this.logging = false })
  }

  private async append(line: string) {
    try {
      await mkdir(dirname(this.options.log), { recursive: true })
      try {
        const info = await stat(this.options.log)
        if (info.size > LOG_LIMIT) await rename(this.options.log, `${this.options.log}.1`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      await appendFile(this.options.log, line)
    } catch {
      // The log is diagnostic; losing a line never affects detection or agents.
      if (!this.logWarned) {
        this.logWarned = true
        console.warn("Machine-load diagnostic log is unavailable; monitoring continues.")
      }
    }
  }
}

export function summary(values: readonly (number | undefined)[]) {
  const known = values.filter((value): value is number => value !== undefined)
  return { samples: values.length, unknown: values.length - known.length, peak: known.length === 0 ? null : Math.max(...known),
    average: known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0) / known.length }
}

/** One summary per metric seen, so a peak or mean never combines two of them. */
export function summaryByMetric(samples: readonly { agentsMB: number | undefined; agentsMetric: TotalMetric | undefined }[]) {
  const values: Partial<Record<TotalMetric, number[]>> = {}
  let unknown = 0
  for (const { agentsMB, agentsMetric } of samples) {
    if (agentsMB === undefined || agentsMetric === undefined) { unknown += 1; continue }
    const list = values[agentsMetric]
    if (list === undefined) values[agentsMetric] = [agentsMB]
    else list.push(agentsMB)
  }
  return { samples: samples.length, unknown, byMetric: Object.fromEntries(Object.entries(values).map(([metric, list]) =>
    [metric, { samples: list.length, peak: Math.max(...list), average: list.reduce((sum, value) => sum + value, 0) / list.length }])) }
}

// The host loads separate module copies for different locations. A service-wide
// registry keeps sampling and the waiting queue shared even across those copies.
// Bump for incompatible detector/monitor contracts. Old locations keep their
// own reference until disposal; new tools must never adopt an old detector.
const sharedKey = Symbol.for("local.machine-load.stall-wait.v4")
const registry = globalThis as Record<symbol, { monitor: Monitor; users: number } | undefined>

export function acquire(options: MachineLoadOptions, create: () => Monitor): Monitor {
  let shared = registry[sharedKey]
  if (shared !== undefined && (shared.monitor.options.mode !== options.mode || shared.monitor.options.log !== options.log))
    throw new Error("Machine-load options must match across locations sharing the monitor; unload all instances before changing mode or log")
  if (shared === undefined) {
    const monitor = create()
    monitor.start()
    shared = { monitor, users: 0 }
    registry[sharedKey] = shared
  }
  shared.users += 1
  return shared.monitor
}

/** The service's shared monitor while the machine-load plugin is loaded; never starts one. */
export function sharedMonitor(): Monitor | undefined {
  return registry[sharedKey]?.monitor
}

export function releaseMonitor(monitor: Monitor) {
  const shared = registry[sharedKey]
  if (shared === undefined || shared.monitor !== monitor) return
  shared.users -= 1
  if (shared.users > 0) return
  shared.monitor.stop()
  registry[sharedKey] = undefined
}

// ---- Status ----

const mb = (value: number) => `${Math.round(value)} MB`

export async function status(monitor: Monitor): Promise<string> {
  const detector = monitor.detector
  const levelName = ["status only", "Advise (pressure)", "Hold (severe pressure)"][detector.level()]
  const lines = [
    `Machine load: ${levelName}` + (monitor.options.mode === "observe" ? " (observation mode: agents are not notified)." : "."),
  ]
  if (monitor.options.mode === "notify" && detector.noticeLevel() < detector.level())
    lines.push(`Agents are told about this level only once its evidence has lasted ${NOTICE_HOLD / 1000} s; machine.wait already holds.`)
  const reading = monitor.readingState()
  if (reading.ageMs !== undefined) lines.push(`Latest monitor sample: ${(reading.ageMs / 1000).toFixed(1)} s old.`)
  const stalled = monitor.stall()
  if (reading.unavailable.length > 0) lines.push(`Capacity decision unavailable: ${reading.unavailable.join(", ")}. ` + (stalled === undefined ? "machine.wait returns readings unavailable." :
    `The readings are stalled (${stalled}), which counts as continued severe pressure: machine.wait holds until they return or its limit passes.`))
  if (monitor.probeMissing) lines.push(`No operating-system measurements are available on ${process.platform}; only the OpenCode service delay is measured.`)
  for (const resource of RESOURCES) {
    const track = detector.tracks[resource]
    const state = ["status only", "Advise", "Hold"][track.level]
    const reading = track.signal === undefined ? "not measured" : track.signal.detail
    const note = NOTIFYING.has(resource) ? "" : " (recorded only; never notifies)"
    lines.push(`- ${names[resource]}: ${state}; latest ${reading}${note}`)
  }
  lines.push(attribution(detector.raw))
  const unknown = Object.entries(detector.rules).filter(([, rule]) => rule.result === null).map(([name]) => name)
  if (unknown.length > 0) lines.push(`Unknown rule inputs: ${unknown.join("; ")}.`)
  if (detector.pagingAverageMBps !== undefined) lines.push(`Paging average over 60 s: ${detector.pagingAverageMBps.toFixed(1)} MB/s.`)
  if (monitor.waiting.length > 0) lines.push(`${monitor.waiting.length} agent(s) waiting in machine.wait.`)
  try {
    const { items: list, metric, footprint } = await processes()
    if (footprint !== undefined && footprint.status !== "ok") lines.push(`Process memory below is RSS, which omits swapped pages: ${footprint.reason}.`)
    else lines.push(`Process memory below is ${metric === "footprint" ? "physical footprint, except where marked RSS" : "RSS"}.`)
    const size = (item: (typeof list)[number]) => `${mb(item.memoryMB)}${item.metric === metric ? "" : " RSS"}`
    const service = list.find(item => item.pid === process.pid)
    if (service !== undefined) lines.push(`OpenCode service memory: ${size(service)}.`)
    const mine = descendants(list, process.pid)
    const started = list.filter(item => mine.has(item.pid))
    const describe = (item: (typeof list)[number]) =>
      `${item.name} (pid ${item.pid}, ${size(item)}${item.cpu === undefined ? "" : `, ${Math.round(item.cpu)}% CPU`}${mine.has(item.pid) ? ", started through OpenCode" : ""})`
    if (started.length > 0 || process.platform !== "win32")
      lines.push(`Processes started through OpenCode: ${started.length}, using ${mb(started.reduce((sum, item) => sum + item.memoryMB, 0))}${totalMetric(started) === "mixed" ? " (partly RSS)" : ""}.`)
    lines.push("Largest by memory: " + [...list].sort((a, b) => b.memoryMB - a.memoryMB).slice(0, 8).map(describe).join("; ") + ".")
    if (list.some(item => item.cpu !== undefined))
      lines.push("Busiest by CPU: " + [...list].sort((a, b) => (b.cpu as number) - (a.cpu as number)).slice(0, 5).map(describe).join("; ") + ".")
  } catch {
    lines.push("The process list is unavailable right now.")
  }
  return lines.join("\n")
}

// ---- Plugin ----

type EntryHost = {
  list(input: { sessionID: string }): Promise<readonly { key: string; value: unknown }[]>
  put(input: { sessionID: string; key: string; value: string }): Promise<void>
}

/** Keeps each session's notice in step with the machine. Sessions are told only
 * when they take a step, so idle chats are never woken, and a session that
 * never saw a pressure notice never gets a recovery notice. */
export class Notices {
  private disposed = false
  // What each session was last told: a pressure level, or 0 after a recovery notice.
  private told = new Map<string, Level | undefined>()
  private chains = new Map<string, Promise<void>>()
  private readonly monitor: Monitor
  private readonly entries: EntryHost
  private readonly clock: Clock
  constructor(monitor: Monitor, entries: EntryHost, clock: Clock = realClock) {
    this.monitor = monitor
    this.entries = entries
    this.clock = clock
  }

  reconcile(sessionID: string): Promise<void> {
    const previous = this.chains.get(sessionID)
    const run = (async () => {
      if (previous !== undefined) await previous.catch(() => {})
      await this.apply(sessionID)
    })()
    this.chains.set(sessionID, run)
    return run.finally(() => { if (this.chains.get(sessionID) === run) this.chains.delete(sessionID) })
  }

  dispose() {
    this.disposed = true
    this.told.clear()
  }

  private async apply(sessionID: string) {
    if (this.disposed) return
    if (!this.told.has(sessionID)) {
      // After a restart, the entry already in the session says what it was told.
      const existing = (await this.entries.list({ sessionID })).find(entry => entry.key === ENTRY_KEY)
      if (this.disposed) return
      const severe = typeof existing?.value === "string" && existing.value.includes(": This computer is under severe pressure:")
      this.told.set(sessionID, existing === undefined ? undefined : existing.value === recoveryNotice || existing.value === observationNotice ? 0 : severe ? 2 : 1)
    }
    const notice = nextNotice(this.monitor, this.told.get(sessionID), this.clock.now())
    if (notice === undefined) return
    await this.entries.put({ sessionID, key: ENTRY_KEY, value: notice.text })
    this.told.set(sessionID, notice.told)
  }
}

export function waitResult(monitor: Monitor, released: WaitOutcome): string {
  if (monitor.options.mode === "observe") return "Machine load is in observation mode; nothing is held back. Continue."
  if (released === "unavailable") return "Machine-load readings unavailable; the wait ended immediately without a capacity decision. The deferred work was not run. Use machine.status for the missing inputs; don't retry in a loop."
  if (released) return "Capacity is available. Start the deferred work now, one heavy command at a time."
  const stalled = monitor.stall()
  if (stalled !== undefined) return `The wait ended while this computer's load readings were stalled (${stalled}), which counts as continued severe pressure. The deferred work was not run. Report that it is waiting on machine load, ` +
    "or continue only with light work; don't retry in a loop."
  const pressured = monitor.detector.pressured().map(resource => names[resource]).join(", ")
  return monitor.detector.level() === 0 ? "The wait ended without granting a turn to resume. The deferred work was not run. Report that it is waiting on machine load, or continue with light work; don't retry in a loop." :
    `The wait ended and ${pressured} is still under pressure. The deferred work was not run. Report that it is waiting on machine load, ` +
    "or continue only with light work; don't retry in a loop."
}

export function createMachineLoadPlugin(make: (options: MachineLoadOptions) => Monitor = options =>
  new Monitor(options, platformProbe(SAMPLE_SECONDS))): Plugin.Plugin {
  return {
    id: "local.machine-load",
    async setup(ctx) {
      const options = machineLoadOptions(ctx.options)
      const monitor = acquire(options, () => make(options))
      try {
      const notices = new Notices(monitor, {
        list: input => ctx.session.instructions.entry.list(input),
        put: input => ctx.session.instructions.entry.put(input),
      })
      const warned = new Set<string>()
      const reconcile = (sessionID: string) => notices.reconcile(sessionID).catch(() => {
        if (warned.has(sessionID)) return
        warned.add(sessionID)
        console.warn(`Machine-load notice unavailable for ${sessionID}; work continues.`)
      })

      await ctx.tool.transform(editor => {
        editor.namespace({ name: "machine", description: "Load on the computer this OpenCode service runs on, shared by every agent and the user." })
        editor.add({
          name: "status",
          description: "Report current memory, CPU and OpenCode service pressure on this computer, and the largest processes. " +
            "Use it before starting heavy work when the machine may be busy, or after a machine-load notice.",
          input: { type: "object", properties: {}, additionalProperties: false },
          options: { namespace: "machine", codemode: true },
          execute: async () => ({ content: await status(monitor) }),
        })
        editor.add({
          name: "wait",
          description: "Wait without polling until this computer has capacity for heavy work, then return. Agents are released one at a time. " +
            `Returns early with a not-run result after the given minutes (default ${WAIT_MINUTES.default}, at most ${WAIT_MINUTES.max}).`,
          input: {
            type: "object",
            properties: { minutes: { type: "number", minimum: 1, maximum: WAIT_MINUTES.max, description: "Longest time to wait." } },
            additionalProperties: false,
          },
          options: { namespace: "machine", codemode: true },
          execute: async (input, context) => {
            if (options.mode === "observe") return { content: waitResult(monitor, true) }
            const requested = (input as { minutes?: number }).minutes
            const minutes = requested === undefined ? WAIT_MINUTES.default : Math.min(Math.max(requested, 1), WAIT_MINUTES.max)
            return { content: waitResult(monitor, await monitor.wait(context.sessionID, minutes, context.signal)) }
          },
        })
      })

      // Notices land only where a model step is already happening, so they never start a turn.
      await ctx.session.hook("context", event => { void reconcile(event.sessionID) })
      await ctx.tool.hook("execute.after", event => reconcile(event.sessionID))
      return () => { notices.dispose(); releaseMonitor(monitor) }
      } catch (error) {
        releaseMonitor(monitor)
        throw error
      }
    },
  }
}
