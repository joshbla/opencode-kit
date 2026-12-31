import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolHooks } from "@opencode/plugin/promise/tool"
import { createMessageID, type MessageID } from "@opencode-kit/core/runtime"

type SessionID = SessionContext["sessionID"]
type BeforeEvent = ToolHooks["execute.before"]
type AfterEvent = ToolHooks["execute.after"]

export const LABEL = "Firecrawl guard (OpenCode local plugin)"
export const NOTICE_DESCRIPTION = "Firecrawl credits exhausted"
export const DEFAULT_COOLDOWN_SECONDS = 180
export const DEFAULT_PROBE_TIMEOUT_SECONDS = 60
const MAX_ANCESTRY_DEPTH = 32
const STATE_VERSION = 2

export type ExhaustionReason = "http-402" | "insufficient-credits"

export type FirecrawlGuardOptions = {
  cooldownSeconds: number
  probeTimeoutSeconds: number
  stateFile: string | undefined
}

export type ProbeState = {
  callID: string
  sessionID: string
  startedAt: number
}

export type PendingLeadNotice = {
  sessionID: string
  noticeID: string
  triggeredBy: string
  reason: ExhaustionReason
}

export type ExhaustionState = {
  since: number
  retryAfter: number
  triggeredBy: string
  reason: ExhaustionReason
  notified: string[]
  pendingNotices: PendingLeadNotice[]
  probe: ProbeState | null
}

export type PersistedState = {
  version: typeof STATE_VERSION
  episode: number
  exhausted: ExhaustionState | null
}

export type FirecrawlGuardFs = {
  mkdir(path: string, options: { recursive: true }): Promise<unknown>
  readFile(path: string, encoding: "utf8"): Promise<string>
  rename(oldPath: string, newPath: string): Promise<void>
  stat(path: string, options: { bigint: true }): Promise<{ ino: bigint; size: bigint; mtimeNs: bigint }>
  unlink(path: string): Promise<void>
  writeFile(path: string, data: string, options: { encoding: "utf8"; mode: number }): Promise<void>
}

export type FirecrawlGuardDeps = {
  now?: () => number
  /** Disable cross-instance in-memory sharing within the same process (for isolated tests). */
  isolateMemory?: boolean
  /** Override filesystem operations for deterministic unit tests. */
  fs?: FirecrawlGuardFs
}

const DEFAULT_FS: FirecrawlGuardFs = {
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

function isExhaustionReason(value: unknown): value is ExhaustionReason {
  return value === "http-402" || value === "insufficient-credits"
}

export function firecrawlGuardOptions(options: Readonly<Record<string, unknown>>): FirecrawlGuardOptions {
  const rawCooldown = options.cooldownSeconds
  let cooldownSeconds = DEFAULT_COOLDOWN_SECONDS
  if (rawCooldown !== undefined) {
    if (!isPositiveFinite(rawCooldown)) throw new Error("Firecrawl guard cooldownSeconds must be a positive number")
    cooldownSeconds = rawCooldown
  }

  const rawProbeTimeout = options.probeTimeoutSeconds
  let probeTimeoutSeconds = DEFAULT_PROBE_TIMEOUT_SECONDS
  if (rawProbeTimeout !== undefined) {
    if (!isPositiveFinite(rawProbeTimeout)) throw new Error("Firecrawl guard probeTimeoutSeconds must be a positive number")
    probeTimeoutSeconds = rawProbeTimeout
  }

  const rawStateFile = options.stateFile
  let stateFile: string | undefined
  if (rawStateFile !== undefined) {
    if (typeof rawStateFile !== "string" || rawStateFile === "" || !isAbsolute(rawStateFile))
      throw new Error("Firecrawl guard stateFile must be an absolute path")
    stateFile = resolve(rawStateFile)
  }

  return { cooldownSeconds, probeTimeoutSeconds, stateFile }
}

// ---- Tool detection ----

const FIRECRAWL_NAMESPACE = /^firecrawl(?:[._:-]|$)/i
const DIRECT_FIRECRAWL_TOOL = /^(?:firecrawl(?:[_.:-]|$)|mcp_.*firecrawl)/i

/**
 * Identifies actual Firecrawl tool calls (both direct and Code Mode inner MCP calls).
 * OpenCode fires `tool.execute.before` and `tool.execute.after` for each inner Code Mode MCP call
 * individually with its own call ID, so outer `execute` scripts are never inspected or blocked.
 */
export function isFirecrawlToolCall(tool: string, info?: BeforeEvent["info"]): boolean {
  const namespace = info?.options?.namespace
  if (typeof namespace === "string" && FIRECRAWL_NAMESPACE.test(namespace)) return true
  return DIRECT_FIRECRAWL_TOOL.test(tool)
}

// ---- 402 / credit exhaustion detection ----

const STATUS_402_TEXT =
  /\b(?:http(?:\/\d(?:\.\d)?)?\s+402|status(?:\s+code)?\s*[:=]?\s*402|code\s*[:=]\s*402|error\s*[:\-]?\s*402)\b|\(402\)|\[402\]|"(?:status|statusCode|status_code|httpStatus|http_status|code)"\s*:\s*"?402"?/i
const PAIR_402_PAYMENT = /\b402\s*[:\-]?\s*payment\s+required\b|\bpayment\s+required\s*(?:\(402\)|[:\-]\s*402)/i
const PAYMENT_REQUIRED = /\bpayment\s+required\b/i
const CREDIT_EXHAUSTION =
  /\b(?:insufficient\s+credits?|out\s+of\s+credits?|zero\s+credits?|no\s+credits?\s+(?:left|remaining)|credits?\s+(?:are\s+|have\s+)?(?:exhausted|depleted|ran\s+out|exceeded)|credit\s+limit\s+(?:reached|exceeded|exhausted)|daily\s+limit\s+without\s+an\s+account)\b/i
const FIRECRAWL_PRICING_CREDIT =
  /\b(?:credit|credits|limit|upgrade|402|payment)\b.*firecrawl\.dev\/pricing|firecrawl\.dev\/pricing.*\b(?:credit|credits|limit|upgrade|402|payment)\b/i
const STATUS_KEY_NAMES = new Set(["status", "statusCode", "status_code", "httpStatus", "http_status", "code"])
const ERROR_FIELD_NAMES = new Set(["error", "errors", "reason", "message", "detail", "details", "cause"])

function matchExhaustionText(text: string): ExhaustionReason | undefined {
  const trimmed = text.trim()
  if (trimmed === "") return undefined
  if (CREDIT_EXHAUSTION.test(trimmed) || FIRECRAWL_PRICING_CREDIT.test(trimmed)) return "insufficient-credits"
  if (PAIR_402_PAYMENT.test(trimmed) || STATUS_402_TEXT.test(trimmed) || PAYMENT_REQUIRED.test(trimmed)) return "http-402"
  return undefined
}

function matchStatusField(record: Record<string, unknown>): ExhaustionReason | undefined {
  for (const [key, value] of Object.entries(record)) {
    if (!STATUS_KEY_NAMES.has(key)) continue
    if (value === 402 || value === "402") return "http-402"
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase()
      if (normalized === "insufficient_credits") return "insufficient-credits"
      if (normalized === "payment_required") return "http-402"
    }
  }
  return undefined
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return { ok: false }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch {
    return { ok: false }
  }
}

function inspectErrorRecord(record: Record<string, unknown>, depth: number, seen: Set<unknown>): ExhaustionReason | undefined {
  const statusHit = matchStatusField(record)
  if (statusHit !== undefined) return statusHit

  for (const [key, child] of Object.entries(record)) {
    if (!ERROR_FIELD_NAMES.has(key)) continue
    const hit = inspectErrorValue(child, depth + 1, seen)
    if (hit !== undefined) return hit
  }

  for (const [key, child] of Object.entries(record)) {
    if (ERROR_FIELD_NAMES.has(key) || STATUS_KEY_NAMES.has(key)) continue
    const hit = inspectErrorValue(child, depth + 1, seen)
    if (hit !== undefined) return hit
  }

  return undefined
}

/** Inspects a confirmed error value (from `status: "error"`, `metadata.isError`, or an explicit error object). */
function inspectErrorValue(value: unknown, depth: number, seen: Set<unknown>): ExhaustionReason | undefined {
  if (value === null || value === undefined || depth > 6) return undefined

  if (typeof value === "string") {
    const parsed = tryParseJson(value)
    if (parsed.ok) {
      const structuredHit = inspectErrorValue(parsed.value, depth + 1, seen)
      if (structuredHit !== undefined) return structuredHit
    }
    return matchExhaustionText(value)
  }

  if (typeof value !== "object") return undefined
  if (seen.has(value)) return undefined
  seen.add(value)

  if (value instanceof Error) {
    const fromMessage = inspectErrorValue(value.message, depth + 1, seen)
    if (fromMessage !== undefined) return fromMessage
    const fromFields = matchStatusField(value as unknown as Record<string, unknown>)
    if (fromFields !== undefined) return fromFields
    if ("cause" in value) {
      const fromCause = inspectErrorValue((value as { cause?: unknown }).cause, depth + 1, seen)
      if (fromCause !== undefined) return fromCause
    }
    return undefined
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = inspectErrorValue(item, depth + 1, seen)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  return inspectErrorRecord(value as Record<string, unknown>, depth, seen)
}

/**
 * Inspects a `status: "completed"` structured payload where metadata did not mark an error.
 * Never inspects plain text or `success: true` responses so scraped web content cannot trip the breaker.
 */
function inspectCompletedStructured(value: unknown, depth: number, seen: Set<unknown>): ExhaustionReason | undefined {
  if (value === null || value === undefined || depth > 6) return undefined

  if (typeof value === "string") {
    if (depth !== 0) return undefined
    const parsed = tryParseJson(value)
    if (!parsed.ok) return undefined
    return inspectCompletedStructured(parsed.value, depth + 1, seen)
  }

  if (typeof value !== "object") return undefined
  if (seen.has(value)) return undefined
  seen.add(value)

  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = inspectCompletedStructured(item, depth + 1, seen)
      if (hit !== undefined) return hit
    }
    return undefined
  }

  const record = value as Record<string, unknown>
  if (record.success === true) return undefined

  const statusHit = matchStatusField(record)
  if (statusHit !== undefined) return statusHit

  if (record.isError === true || record.success === false || record.status === "rejected") {
    return inspectErrorRecord(record, depth, seen)
  }

  if (record.error !== undefined && record.error !== null && record.error !== false) {
    const fromError = inspectErrorValue(record.error, depth + 1, seen)
    if (fromError !== undefined) return fromError
  }
  if (record.errors !== undefined && record.errors !== null) {
    const fromErrors = inspectErrorValue(record.errors, depth + 1, seen)
    if (fromErrors !== undefined) return fromErrors
  }

  return undefined
}

type CompletedResult = Extract<AfterEvent, { status: "completed" }>["result"]

function extractResultText(content: CompletedResult["content"]): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const item of content) {
    if (isPlainObject(item) && item.type === "text" && typeof item.text === "string") parts.push(item.text)
  }
  return parts.join("\n")
}

function isStructuredErrorPayload(value: unknown, depth: number, seen: Set<unknown>): boolean {
  if (value === null || value === undefined || depth > 4) return false
  if (typeof value === "string") {
    if (depth !== 0) return false
    const parsed = tryParseJson(value)
    if (!parsed.ok) return false
    return isStructuredErrorPayload(parsed.value, depth + 1, seen)
  }
  if (typeof value !== "object") return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Array.isArray(value)) return value.some(item => isStructuredErrorPayload(item, depth + 1, seen))
  const record = value as Record<string, unknown>
  if (record.success === true) return false
  if (record.isError === true || record.success === false || record.status === "rejected") return true
  return record.error !== undefined && record.error !== null && record.error !== false
}

function isCompletedErrorResult(result: CompletedResult): boolean {
  if (isPlainObject(result.metadata)) {
    if (result.metadata.isError === true || result.metadata.error !== undefined) return true
  }
  if (result.output !== undefined && isStructuredErrorPayload(result.output, 0, new Set())) return true
  const text = extractResultText(result.content)
  if (text !== "" && isStructuredErrorPayload(text, 0, new Set())) return true
  return false
}

/**
 * Detects a Firecrawl HTTP 402 / credit exhaustion failure from a tool `execute.after` event.
 * Returns only a fixed exhaustion category; never returns raw upstream error or response text.
 */
export function detectFirecrawlExhaustion(event: AfterEvent): ExhaustionReason | undefined {
  if (!isFirecrawlToolCall(event.tool, event.info)) return undefined

  if (event.status === "error") {
    const err = event.error
    const fromMessage = inspectErrorValue(err.message, 0, new Set())
    if (fromMessage !== undefined) return fromMessage
    if (err.metadata !== undefined) {
      const fromMeta = inspectErrorValue(err.metadata, 0, new Set())
      if (fromMeta !== undefined) return fromMeta
    }
    if (err.error !== undefined) {
      const fromDefect = inspectErrorValue(err.error, 0, new Set())
      if (fromDefect !== undefined) return fromDefect
    }
    return undefined
  }

  const result = event.result
  const metadata = result.metadata
  let markedError = false
  if (isPlainObject(metadata)) {
    const statusHit = matchStatusField(metadata)
    if (statusHit !== undefined) return statusHit
    if (metadata.isError === true || metadata.error !== undefined) {
      markedError = true
      const fromMeta = inspectErrorValue(metadata, 0, new Set())
      if (fromMeta !== undefined) return fromMeta
    }
  }

  if (markedError) {
    if (result.output !== undefined) {
      const fromOutput = inspectErrorValue(result.output, 0, new Set())
      if (fromOutput !== undefined) return fromOutput
    }
    const text = extractResultText(result.content)
    if (text !== "") return inspectErrorValue(text, 0, new Set())
    return undefined
  }

  if (result.output !== undefined) {
    if (isPlainObject(result.output) && result.output.success === true) return undefined
    const fromOutput = inspectCompletedStructured(result.output, 0, new Set())
    if (fromOutput !== undefined) return fromOutput
  }

  const text = extractResultText(result.content)
  if (text !== "") return inspectCompletedStructured(text, 0, new Set())
  return undefined
}

// ---- Persisted & shared state ----

export function emptyState(): PersistedState {
  return { version: STATE_VERSION, episode: 0, exhausted: null }
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string")
}

function isProbeState(value: unknown): value is ProbeState {
  if (!isPlainObject(value)) return false
  return (
    typeof value.callID === "string" &&
    typeof value.sessionID === "string" &&
    typeof value.startedAt === "number" &&
    Number.isFinite(value.startedAt)
  )
}

function isPendingLeadNotice(value: unknown): value is PendingLeadNotice {
  if (!isPlainObject(value)) return false
  return (
    typeof value.sessionID === "string" &&
    typeof value.noticeID === "string" &&
    typeof value.triggeredBy === "string" &&
    isExhaustionReason(value.reason)
  )
}

export function parseState(value: unknown): PersistedState | undefined {
  if (!isPlainObject(value)) return undefined
  if (
    value.version !== STATE_VERSION ||
    typeof value.episode !== "number" ||
    !Number.isSafeInteger(value.episode) ||
    value.episode < 0
  ) return undefined
  if (value.exhausted === null) return { version: STATE_VERSION, episode: value.episode, exhausted: null }
  if (!isPlainObject(value.exhausted)) return undefined
  const ex = value.exhausted
  if (
    typeof ex.since !== "number" || !Number.isFinite(ex.since) ||
    typeof ex.retryAfter !== "number" || !Number.isFinite(ex.retryAfter) ||
    typeof ex.triggeredBy !== "string" ||
    !isExhaustionReason(ex.reason) ||
    !isStringArray(ex.notified) ||
    !Array.isArray(ex.pendingNotices) || !ex.pendingNotices.every(isPendingLeadNotice) ||
    (ex.probe !== null && !isProbeState(ex.probe))
  ) return undefined
  return {
    version: STATE_VERSION,
    episode: value.episode,
    exhausted: {
      since: ex.since,
      retryAfter: ex.retryAfter,
      triggeredBy: ex.triggeredBy,
      reason: ex.reason,
      notified: [...ex.notified],
      pendingNotices: ex.pendingNotices.map(item => ({ ...item })),
      probe: ex.probe === null ? null : { ...ex.probe },
    },
  }
}

const locksKey = Symbol.for("local.firecrawl-guard.locks.v2")
const memoryKey = Symbol.for("local.firecrawl-guard.memory.v2")
const fileStoresKey = Symbol.for("local.firecrawl-guard.files.v2")

type FileStoreEntry = {
  state: PersistedState
  loaded: boolean
  dirty: boolean
  sig: string | undefined
  users: number
  warnedMalformed: boolean
  warnedRead: boolean
  warnedWrite: boolean
}

type GlobalRegistry = typeof globalThis & {
  [locksKey]?: Map<string, Promise<void>>
  [memoryKey]?: { state: PersistedState; users: number }
  [fileStoresKey]?: Map<string, FileStoreEntry>
}

const globalRegistry = globalThis as GlobalRegistry

function getLocks(): Map<string, Promise<void>> {
  if (globalRegistry[locksKey] === undefined) globalRegistry[locksKey] = new Map()
  return globalRegistry[locksKey]
}

function getFileStores(): Map<string, FileStoreEntry> {
  if (globalRegistry[fileStoresKey] === undefined) globalRegistry[fileStoresKey] = new Map()
  return globalRegistry[fileStoresKey]
}

/** Single-process async mutex keyed by store identifier. */
function serial<T>(key: string, work: () => Promise<T>): Promise<T> {
  const locks = getLocks()
  const previous = locks.get(key)
  const result = (previous === undefined ? Promise.resolve() : previous).then(work)
  const settled = result.then(() => {}, () => {})
  locks.set(key, settled)
  void settled.then(() => { if (locks.get(key) === settled) locks.delete(key) })
  return result
}

type StateStore = {
  init(): Promise<void>
  peek(): Readonly<PersistedState>
  update<T>(mutator: (state: PersistedState) => { result: T; changed: boolean }): Promise<T>
  release(): void
}

function createMemoryStore(isolated: boolean): StateStore {
  if (isolated) {
    let state = emptyState()
    const lockKey = `memory-isolated:${randomUUID()}`
    return {
      init: async () => {},
      peek: () => state,
      update: mutator => serial(lockKey, async () => {
        const draft = structuredClone(state)
        const { result, changed } = mutator(draft)
        if (changed) state = draft
        return result
      }),
      release: () => {},
    }
  }

  let entry = globalRegistry[memoryKey]
  if (entry === undefined) {
    entry = { state: emptyState(), users: 0 }
    globalRegistry[memoryKey] = entry
  }
  const shared = entry
  shared.users += 1
  const lockKey = "memory-shared"
  let released = false

  return {
    init: async () => {},
    peek: () => shared.state,
    update: mutator => serial(lockKey, async () => {
      const draft = structuredClone(shared.state)
      const { result, changed } = mutator(draft)
      if (changed) shared.state = draft
      return result
    }),
    release: () => {
      if (released) return
      released = true
      shared.users -= 1
      if (shared.users <= 0 && globalRegistry[memoryKey] === shared) globalRegistry[memoryKey] = undefined
    },
  }
}

function makeFileStoreEntry(): FileStoreEntry {
  return {
    state: emptyState(),
    loaded: false,
    dirty: false,
    sig: undefined,
    users: 0,
    warnedMalformed: false,
    warnedRead: false,
    warnedWrite: false,
  }
}

function createFileStore(stateFile: string, isolated: boolean, fsOps: FirecrawlGuardFs): StateStore {
  let entry: FileStoreEntry
  const lockKey = isolated ? `file-isolated:${stateFile}:${randomUUID()}` : `file:${stateFile}`

  if (isolated) {
    entry = makeFileStoreEntry()
    entry.users = 1
  } else {
    const stores = getFileStores()
    const existing = stores.get(stateFile)
    if (existing === undefined) {
      entry = makeFileStoreEntry()
      stores.set(stateFile, entry)
    } else {
      entry = existing
    }
    entry.users += 1
  }

  let released = false

  async function syncFromDisk(): Promise<void> {
    // Preserve live in-memory state when a prior persistence write failed.
    if (entry.dirty) return

    let info
    try {
      info = await fsOps.stat(stateFile, { bigint: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (entry.sig !== undefined) {
          entry.sig = undefined
          entry.state = emptyState()
        }
        entry.loaded = true
        return
      }
      if (!entry.warnedRead) {
        entry.warnedRead = true
        console.warn(`Firecrawl guard could not stat state file (${stateFile}); continuing in memory.`, error)
      }
      entry.loaded = true
      return
    }

    const sig = `${info.ino}:${info.size}:${info.mtimeNs}`
    if (entry.loaded && entry.sig === sig) return

    let raw: string
    try {
      raw = await fsOps.readFile(stateFile, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        entry.sig = undefined
        entry.state = emptyState()
        entry.loaded = true
        return
      }
      if (!entry.warnedRead) {
        entry.warnedRead = true
        console.warn(`Firecrawl guard could not read state file (${stateFile}); continuing in memory.`, error)
      }
      entry.loaded = true
      return
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      if (!entry.warnedMalformed) {
        entry.warnedMalformed = true
        console.warn(`Firecrawl guard state file is unreadable JSON (${stateFile}); starting fresh.`)
      }
      entry.sig = sig
      entry.state = emptyState()
      entry.loaded = true
      return
    }

    const validated = parseState(parsed)
    if (validated === undefined) {
      if (!entry.warnedMalformed) {
        entry.warnedMalformed = true
        console.warn(`Firecrawl guard state file has an unexpected shape (${stateFile}); starting fresh.`)
      }
      entry.sig = sig
      entry.state = emptyState()
      entry.loaded = true
      return
    }

    entry.sig = sig
    entry.state = validated
    entry.loaded = true
  }

  async function writeToDisk(state: PersistedState): Promise<void> {
    const tempPath = `${stateFile}.${process.pid}.${randomUUID()}.tmp`
    let tempCreated = false
    try {
      await fsOps.mkdir(dirname(stateFile), { recursive: true })
      await fsOps.writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
      tempCreated = true
      await fsOps.rename(tempPath, stateFile)
      tempCreated = false
      const info = await fsOps.stat(stateFile, { bigint: true }).catch(() => undefined)
      entry.sig = info === undefined ? undefined : `${info.ino}:${info.size}:${info.mtimeNs}`
      entry.dirty = false
    } catch (error) {
      if (tempCreated) {
        await fsOps.unlink(tempPath).catch(() => {})
      }
      entry.dirty = true
      if (!entry.warnedWrite) {
        entry.warnedWrite = true
        console.warn(`Firecrawl guard could not persist state to ${stateFile}; continuing in memory.`, error)
      }
    }
  }

  return {
    init: () => serial(lockKey, () => syncFromDisk()),
    peek: () => entry.state,
    update: mutator => serial(lockKey, async () => {
      await syncFromDisk()
      const draft = structuredClone(entry.state)
      const { result, changed } = mutator(draft)
      if (changed) {
        entry.state = draft
        await writeToDisk(draft)
      }
      return result
    }),
    release: () => {
      if (released) return
      released = true
      entry.users -= 1
      if (!isolated && entry.users <= 0) {
        const stores = getFileStores()
        if (stores.get(stateFile) === entry) stores.delete(stateFile)
      }
    },
  }
}

// ---- Messages ----

export function formatExhaustionReason(reason: ExhaustionReason): string {
  switch (reason) {
    case "http-402":
      return "HTTP 402 Payment Required"
    case "insufficient-credits":
      return "insufficient Firecrawl credits"
  }
}

export function blockedDuringCooldownMessage(
  triggeredBy: string,
  callerSessionID: string,
  reason: ExhaustionReason,
  remainingSeconds: number,
): string {
  const source = triggeredBy === callerSessionID ? "this session" : `session ${triggeredBy}`
  return `${LABEL}: Firecrawl credits are exhausted (triggered by ${source}; ${formatExhaustionReason(reason)}). ` +
    `Blocking repeated Firecrawl calls for ${remainingSeconds}s before allowing a single recovery probe. ` +
    "Use non-Firecrawl alternatives such as webfetch or direct URLs/APIs, or report the credit exhaustion to your lead."
}

export function blockedDuringProbeMessage(): string {
  return `${LABEL}: Firecrawl credits were exhausted and a single recovery probe is currently in flight. ` +
    "Blocking concurrent Firecrawl calls until that probe settles. " +
    "Use non-Firecrawl alternatives such as webfetch, or wait for the probe result rather than retrying in a loop."
}

export function leadExhaustionNoticeText(
  triggeredBy: string,
  reason: ExhaustionReason,
  cooldownSeconds: number,
): string {
  return `${LABEL}: Firecrawl credits ran out (${formatExhaustionReason(reason)} reported by session ${triggeredBy}). ` +
    `Subsequent Firecrawl calls across agents are blocked for ${cooldownSeconds}s to avoid repeated failures, after which one recovery probe will be allowed. ` +
    "Use non-Firecrawl alternatives such as webfetch or direct APIs, or wait until Firecrawl credits are replenished."
}

// ---- Lead ancestry resolution ----

async function resolveLeadSessions(ctx: Plugin.Context, sessionID: string): Promise<string[]> {
  const targets: string[] = []
  const seen = new Set<string>([sessionID])
  let currentID = sessionID
  let directParent: string | undefined
  let rootID: string | undefined

  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH; depth++) {
    let info: { parentID?: string | null }
    try {
      info = await ctx.session.get({ sessionID: currentID as SessionID })
    } catch {
      break
    }
    const parent = info.parentID
    if (typeof parent !== "string" || parent === "" || seen.has(parent)) break
    seen.add(parent)
    if (directParent === undefined) directParent = parent
    rootID = parent
    currentID = parent
  }

  if (directParent !== undefined) targets.push(directParent)
  if (rootID !== undefined && rootID !== directParent) targets.push(rootID)
  return targets
}

// ---- Plugin ----

function hasPendingNoticeFor(state: Readonly<PersistedState>, sessionID: string): boolean {
  if (state.exhausted === null) return false
  return state.exhausted.pendingNotices.some(item => item.sessionID === sessionID)
}

function hasActiveProbeFor(state: Readonly<PersistedState>, sessionID: string): boolean {
  return state.exhausted !== null && state.exhausted.probe !== null && state.exhausted.probe.sessionID === sessionID
}

export function createFirecrawlGuardPlugin(deps: FirecrawlGuardDeps = {}): Plugin.Plugin {
  const now = deps.now === undefined ? () => Date.now() : deps.now
  const isolateMemory = deps.isolateMemory === true
  const fsOps = deps.fs === undefined ? DEFAULT_FS : deps.fs

  return {
    id: "local.firecrawl-guard",
    async setup(ctx) {
      const options = firecrawlGuardOptions(ctx.options)
      const cooldownMs = options.cooldownSeconds * 1000
      const probeTimeoutMs = options.probeTimeoutSeconds * 1000
      const store = options.stateFile === undefined
        ? createMemoryStore(isolateMemory)
        : createFileStore(options.stateFile, isolateMemory, fsOps)

      await store.init()

      const warnedNotices = new Set<string>()
      const deliveringNotices = new Set<string>()

      async function deliverPendingNoticesFor(targetSessionID?: string): Promise<void> {
        const snapshot = store.peek()
        if (snapshot.exhausted === null || snapshot.exhausted.pendingNotices.length === 0) return

        const episode = snapshot.episode
        const due = (
          targetSessionID === undefined
            ? snapshot.exhausted.pendingNotices
            : snapshot.exhausted.pendingNotices.filter(item => item.sessionID === targetSessionID)
        ).map(item => ({ ...item }))
        if (due.length === 0) return

        for (const item of due) {
          const inflightKey = `${episode}:${item.sessionID}`
          if (deliveringNotices.has(inflightKey)) continue
          deliveringNotices.add(inflightKey)
          const text = leadExhaustionNoticeText(item.triggeredBy, item.reason, options.cooldownSeconds)
          try {
            await ctx.session.synthetic({
              sessionID: item.sessionID as SessionID,
              id: item.noticeID as MessageID,
              text,
              description: NOTICE_DESCRIPTION,
              metadata: { source: "firecrawl-guard", episode },
              resume: false,
            })
            await store.update(state => {
              if (state.episode !== episode || state.exhausted === null) return { result: undefined, changed: false }
              const before = state.exhausted.pendingNotices.length
              state.exhausted.pendingNotices = state.exhausted.pendingNotices.filter(p => p.sessionID !== item.sessionID)
              let changed = state.exhausted.pendingNotices.length !== before
              if (!state.exhausted.notified.includes(item.sessionID)) {
                state.exhausted.notified.push(item.sessionID)
                changed = true
              }
              return { result: undefined, changed }
            })
          } catch {
            const warnKey = `${episode}:${item.sessionID}`
            if (!warnedNotices.has(warnKey)) {
              warnedNotices.add(warnKey)
              console.warn(`Firecrawl guard notice delivery failed for ${item.sessionID}; will retry at its next step.`)
            }
          } finally {
            deliveringNotices.delete(inflightKey)
          }
        }
      }

      async function releaseStuckProbe(sessionID: string): Promise<void> {
        const snapshot = store.peek()
        if (!hasActiveProbeFor(snapshot, sessionID)) return
        const staleCallID = snapshot.exhausted!.probe!.callID
        await store.update(state => {
          if (state.exhausted === null || state.exhausted.probe === null) return { result: undefined, changed: false }
          if (state.exhausted.probe.callID !== staleCallID) return { result: undefined, changed: false }
          state.exhausted.probe = null
          return { result: undefined, changed: true }
        })
      }

      await ctx.tool.hook("execute.before", async event => {
        if (!isFirecrawlToolCall(event.tool, event.info)) return

        const currentTime = now()

        const decision = await store.update<"allow" | { block: string }>(state => {
          if (state.exhausted === null) return { result: "allow", changed: false }

          const ex = state.exhausted
          if (currentTime < ex.retryAfter) {
            const remainingSeconds = Math.max(1, Math.ceil((ex.retryAfter - currentTime) / 1000))
            return {
              result: { block: blockedDuringCooldownMessage(ex.triggeredBy, event.sessionID, ex.reason, remainingSeconds) },
              changed: false,
            }
          }

          // Cooldown has elapsed: half-open recovery probe window.
          if (ex.probe !== null) {
            const probeExpired = currentTime >= ex.probe.startedAt + probeTimeoutMs
            if (!probeExpired) {
              return { result: { block: blockedDuringProbeMessage() }, changed: false }
            }
            // Previous probe timed out without settling; release its slot.
            ex.probe = null
          }

          // Admit this single actual Firecrawl call as the concurrent recovery probe.
          ex.probe = {
            callID: event.id,
            sessionID: event.sessionID,
            startedAt: currentTime,
          }
          return { result: "allow", changed: true }
        })

        if (decision !== "allow") throw new Error(decision.block)
      })

      await ctx.tool.hook("execute.after", async event => {
        if (!isFirecrawlToolCall(event.tool, event.info)) {
          if (hasPendingNoticeFor(store.peek(), event.sessionID)) {
            await deliverPendingNoticesFor(event.sessionID)
          }
          return
        }

        const currentTime = now()
        const exhaustionReason = detectFirecrawlExhaustion(event)

        if (exhaustionReason !== undefined) {
          const outcome = await store.update<{ newEpisode: boolean; episode: number }>(state => {
            if (state.exhausted === null) {
              const episode = state.episode + 1
              state.episode = episode
              state.exhausted = {
                since: currentTime,
                retryAfter: currentTime + cooldownMs,
                triggeredBy: event.sessionID,
                reason: exhaustionReason,
                notified: [],
                pendingNotices: [],
                probe: null,
              }
              return { result: { newEpisode: true, episode }, changed: true }
            }

            const ex = state.exhausted
            if (ex.probe !== null && ex.probe.callID === event.id) {
              ex.probe = null
              ex.retryAfter = currentTime + cooldownMs
              ex.reason = exhaustionReason
              return { result: { newEpisode: false, episode: state.episode }, changed: true }
            }

            // Concurrent in-flight sibling hit 402 during the same already-open episode:
            // keep the current episode and avoid spamming duplicate notices.
            return { result: { newEpisode: false, episode: state.episode }, changed: false }
          })

          if (outcome.newEpisode) {
            const leads = await resolveLeadSessions(ctx, event.sessionID)
            if (leads.length > 0) {
              await store.update(state => {
                if (state.episode !== outcome.episode || state.exhausted === null) return { result: undefined, changed: false }
                let changed = false
                for (const leadID of leads) {
                  if (
                    state.exhausted.notified.includes(leadID) ||
                    state.exhausted.pendingNotices.some(item => item.sessionID === leadID)
                  ) continue
                  state.exhausted.pendingNotices.push({
                    sessionID: leadID,
                    noticeID: createMessageID(),
                    triggeredBy: event.sessionID,
                    reason: exhaustionReason,
                  })
                  changed = true
                }
                return { result: undefined, changed }
              })
              await deliverPendingNoticesFor()
            }
          }
          return
        }

        // Not a 402 exhaustion error: settle only if this exact call holds the active probe slot.
        const cached = store.peek()
        if (cached.exhausted !== null && cached.exhausted.probe !== null && cached.exhausted.probe.callID === event.id) {
          const completedCleanly = event.status === "completed" && !isCompletedErrorResult(event.result)
          await store.update(state => {
            if (state.exhausted === null || state.exhausted.probe === null) return { result: undefined, changed: false }
            if (state.exhausted.probe.callID !== event.id) return { result: undefined, changed: false }

            if (completedCleanly) {
              // Recovery probe succeeded cleanly: close the circuit breaker for all agents.
              state.exhausted = null
              return { result: undefined, changed: true }
            }

            // Non-402 failure during probe: keep exhaustion active and release the probe slot.
            state.exhausted.probe = null
            return { result: undefined, changed: true }
          })
        }

        if (hasPendingNoticeFor(store.peek(), event.sessionID)) {
          await deliverPendingNoticesFor(event.sessionID)
        }
      })

      await ctx.session.hook("context", async event => {
        const cached = store.peek()
        if (cached.exhausted === null) return
        if (hasPendingNoticeFor(cached, event.sessionID)) {
          await deliverPendingNoticesFor(event.sessionID)
        }
      })

      await ctx.session.hook("experimental.idle", async event => {
        const cached = store.peek()
        if (!hasActiveProbeFor(cached, event.sessionID)) return
        const hasCodemodeJob = event.background.some(job => job.kind === "codemode" && job.sessionID === event.sessionID)
        if (!hasCodemodeJob) await releaseStuckProbe(event.sessionID)
      })

      return () => {
        warnedNotices.clear()
        store.release()
      }
    },
  }
}
