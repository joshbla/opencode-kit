// Canonical message taxonomy, dual-read predicates (structured `metadata.kit` + legacy markers),
// and the durable `notice-origin` authenticity store shared across plugin reloads.
import { createHash } from "node:crypto"

// ---------------------------------------------------------------------------
// 1. Structured `metadata.kit` taxonomy
// ---------------------------------------------------------------------------

/** JSON-compatible value matching `@opencode/plugin` `SessionSyntheticInput["metadata"]` values. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
export type JsonRecord = { readonly [key: string]: JsonValue }

export type KitMessageKind =
  | "automation"
  | "restart"
  | "maintenance"
  | "wrap-up"
  | "pause-boundary"
  | "handoff-opening"
  | "command"
  | "channel"
  | "parent"

/** `command`: the user ran it. `parent`: a parent/ancestor directed a child. `channel`: another chat's agent wrote it. */
export type NoticeOrigin = "command" | "parent" | "channel"

export type KitMessageMetadata = {
  version: 1
  kind: KitMessageKind
  origin?: NoticeOrigin
}

export type RequestMessage = {
  readonly role: string
  readonly content: unknown
  readonly metadata?: Readonly<Record<string, unknown>>
}

const VALID_KIT_KINDS = new Set<string>([
  "automation",
  "restart",
  "maintenance",
  "wrap-up",
  "pause-boundary",
  "handoff-opening",
  "command",
  "channel",
  "parent",
])

const VALID_ORIGINS = new Set<string>(["command", "parent", "channel"])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Strictly validates `metadata.kit`. Returns `undefined` when absent or malformed. */
export function kitMetadata(metadata: unknown): KitMessageMetadata | undefined {
  if (!isRecord(metadata) || !Object.hasOwn(metadata, "kit")) return undefined
  const raw = metadata.kit
  if (!isRecord(raw)) return undefined
  if (!Object.hasOwn(raw, "version") || raw.version !== 1) return undefined
  if (!Object.hasOwn(raw, "kind") || typeof raw.kind !== "string" || !VALID_KIT_KINDS.has(raw.kind)) return undefined
  if (Object.hasOwn(raw, "origin") && raw.origin !== undefined) {
    if (typeof raw.origin !== "string" || !VALID_ORIGINS.has(raw.origin)) return undefined
    return { version: 1, kind: raw.kind as KitMessageKind, origin: raw.origin as NoticeOrigin }
  }
  return { version: 1, kind: raw.kind as KitMessageKind }
}

/** Non-mutating merge attaching structured `metadata.kit` while preserving all existing keys. */
export function withKitMetadata(
  metadata: JsonRecord | undefined,
  kit: Omit<KitMessageMetadata, "version"> | KitMessageMetadata,
): { [key: string]: JsonValue } {
  const normalized: { [key: string]: JsonValue } = kit.origin === undefined
    ? { version: 1, kind: kit.kind }
    : { version: 1, kind: kit.kind, origin: kit.origin }
  return metadata === undefined ? { kit: normalized } : { ...metadata, kit: normalized }
}

// ---------------------------------------------------------------------------
// 2. Canonical constants and dual-read predicates
// ---------------------------------------------------------------------------

/** The text of a keep-warm turn. Its exact presence identifies legacy maintenance requests. */
export const MAINTENANCE_TEXT =
  "Keep-warm (OpenCode local plugin): keepalive ping that keeps this conversation's prompt cache warm while your manager may still resume you. " +
  "This is not a task. Reply with only OK and use no tools."

/** The text of an orchestration pause-boundary notice. */
export const PAUSE_BOUNDARY_TEXT =
  "A safe-boundary task pause was requested. Do not start another task step."

/** Prefix of a `/done` session wrap-up request. */
export const WRAP_UP_LABEL = "Session wrap-up (OpenCode local plugin)"

/** Prefix of the opening message in a chat started by a session handoff. */
export const HANDOFF_OPENING_PREFIX = "Handoff note from the previous session, not the user:"

const KEEP_WARM_PREFIX = "Keep-warm (OpenCode local plugin):"

/** A system message that the Claude bridge rewrote into a user block before hooks see it.
 * Its normalizer escapes `<` and `>` inside, so the body never contains them. */
const SYSTEM_UPDATE = /^<system-update>\n[^<>]*\n<\/system-update>$/

function messageMetadata(message: unknown): Record<string, unknown> | undefined {
  if (!isRecord(message) || !Object.hasOwn(message, "metadata")) return undefined
  return isRecord(message.metadata) ? message.metadata : undefined
}

function isInputMessage(message: Record<string, unknown>): boolean {
  if (Object.hasOwn(message, "role") && message.role !== undefined && message.role !== "user") return false
  if (Object.hasOwn(message, "type") && message.type !== undefined && message.type !== "user" && message.type !== "synthetic") return false
  return true
}

function requestTextParts(content: unknown): string[] {
  const raw = typeof content === "string"
    ? [content]
    : Array.isArray(content)
      ? content.flatMap(part => isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [])
      : []
  return raw.filter(text => !SYSTEM_UPDATE.test(text))
}

function messageTexts(message: Record<string, unknown>): string[] {
  if (Object.hasOwn(message, "text") && typeof message.text === "string") return [message.text]
  if (Object.hasOwn(message, "content")) {
    if (typeof message.content === "string") return [message.content]
    if (Array.isArray(message.content)) {
      return message.content.flatMap(part =>
        isRecord(part) && (part.type === undefined || part.type === "text") && typeof part.text === "string" ? [part.text] : [])
    }
  }
  return []
}

function isAutomationMetadata(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false
  if (kitMetadata(metadata)?.kind === "automation") return true
  return Object.hasOwn(metadata, "automation") && metadata.automation !== undefined && metadata.automation !== null && metadata.automation !== false
}

function isPauseBoundaryMetadata(metadata: unknown): boolean {
  if (!isRecord(metadata)) return false
  if (kitMetadata(metadata)?.kind === "pause-boundary") return true
  return metadata.source === "orchestration" && metadata.action === "pause"
}

/** Whether a message (or a raw metadata record, matching legacy `automation-prompt.ts` callers)
 * marks input sent by an automation (or its paused notice) rather than the user. */
export function isAutomation(message: unknown): boolean {
  if (!isRecord(message)) return false
  if (Object.hasOwn(message, "metadata")) return isInputMessage(message) && isAutomationMetadata(message.metadata)
  const hasRole = Object.hasOwn(message, "role") && typeof message.role === "string"
  const hasType = Object.hasOwn(message, "type") && typeof message.type === "string"
  const hasBody = Object.hasOwn(message, "content") || Object.hasOwn(message, "text")
  if ((hasRole || hasType) && hasBody) return false
  return isAutomationMetadata(message)
}

/** OpenCode's own note to a session whose run was still claimed when the service restarted. */
export function isRestartNotice(message: unknown): boolean {
  if (!isRecord(message) || !isInputMessage(message)) return false
  const meta = messageMetadata(message)
  if (meta === undefined) return false
  return kitMetadata(meta)?.kind === "restart" || meta.notice === "restart"
}

/** Synthetic-only restart notice check for session history entries (used by `gemini-lead`). */
export function isSyntheticRestartNotice(message: unknown): boolean {
  return isRecord(message) && message.type === "synthetic" && isRestartNotice(message)
}

/** Whether a single message is an orchestration pause-boundary notice. */
export function isPauseBoundary(message: unknown): boolean {
  if (!isRecord(message) || !isInputMessage(message)) return false
  const meta = messageMetadata(message)
  if (meta !== undefined && isPauseBoundaryMetadata(meta)) return true
  const texts = messageTexts(message).filter(text => !SYSTEM_UPDATE.test(text))
  return texts.length === 1 && texts[0] === PAUSE_BOUNDARY_TEXT
}

function automaticText(text: string | undefined): boolean {
  if (text === undefined || text.startsWith("<background-result ") || text.startsWith("<subagent ")) return false
  return text.includes(MAINTENANCE_TEXT) || text.includes(KEEP_WARM_PREFIX) || text.includes(PAUSE_BOUNDARY_TEXT)
}

function latestInputMatches(
  messages: readonly RequestMessage[] | undefined,
  matches: (text: string, metadata: Readonly<Record<string, unknown>> | undefined) => boolean,
  matchesMetadataOnly: (metadata: Readonly<Record<string, unknown>> | undefined) => boolean,
): boolean {
  if (!Array.isArray(messages)) return false
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!isRecord(message) || message.role !== "user") continue
    const meta = messageMetadata(message)
    const texts = requestTextParts(message.content)
    if (texts.length === 0) {
      if (matchesMetadataOnly(meta)) return true
      continue
    }
    return matches(texts[texts.length - 1], meta)
  }
  return false
}

/** Whether a model request belongs to a keep-warm turn: the latest user input,
 * looking past assistant replies, tool results, user messages without text and
 * normalized system updates, is a maintenance ping. */
export function isMaintenanceRequest(messages: readonly RequestMessage[] | undefined): boolean {
  const isMaintenanceMeta = (metadata: Readonly<Record<string, unknown>> | undefined) =>
    kitMetadata(metadata)?.kind === "maintenance"
  return latestInputMatches(
    messages,
    (text, metadata) => isMaintenanceMeta(metadata) || text.includes(MAINTENANCE_TEXT),
    isMaintenanceMeta,
  )
}

/** Lifecycle decision nudges, pause boundaries, maintenance pings, and automations
 * are not genuine task activity for warming leases or report attribution. */
export function isAutomaticActivity(messages: readonly RequestMessage[] | undefined): boolean {
  const isAutomaticMeta = (metadata: Readonly<Record<string, unknown>> | undefined) =>
    kitMetadata(metadata)?.kind === "maintenance" ||
    isAutomationMetadata(metadata) ||
    isPauseBoundaryMetadata(metadata)
  return latestInputMatches(
    messages,
    (text, metadata) => isAutomaticMeta(metadata) || automaticText(text),
    isAutomaticMeta,
  )
}

/** Whether a message is a `/done` wrap-up request. */
export function isWrapUp(message: unknown): boolean {
  if (!isRecord(message) || !isInputMessage(message)) return false
  const meta = messageMetadata(message)
  if (meta !== undefined && kitMetadata(meta)?.kind === "wrap-up") return true
  return messageTexts(message).some(text => text.startsWith(WRAP_UP_LABEL))
}

/** Whether a message is the opening handoff note of a successor session. */
export function isHandoffOpening(message: unknown): boolean {
  if (!isRecord(message) || !isInputMessage(message)) return false
  const meta = messageMetadata(message)
  if (meta !== undefined && kitMetadata(meta)?.kind === "handoff-opening") return true
  return messageTexts(message).some(text => text.startsWith(HANDOFF_OPENING_PREFIX))
}

// ---------------------------------------------------------------------------
// 3. Durable `notice-origin` store
// ---------------------------------------------------------------------------

// Lets the Gemini lead recognise synthetic notices whose origin upgrades their label above an unverified notice:
// `command` (user ran a slash command), `parent` (an ancestor steered or resumed a child), or `channel` (another
// chat's agent wrote it). The plugin that writes the notice records it here first. When a durable plugin storage
// (`ctx.storage`, backed by OpenCode's SQLite KV table and inaccessible to HTTP API clients) is attached, each chat's
// records are persisted there so labels survive service restarts. If a record is missing, the message is still
// delivered as an ordinary unverified notice rather than withheld.

export interface NoticeStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: any): Promise<void>
  remove(key: string): Promise<void>
}

type Recorded = {
  readonly sessionID: string
  readonly digest: string
  readonly origin: NoticeOrigin
  persisted: boolean
  queued: boolean
}

interface StoredSession {
  readonly version: 1
  readonly ids: [string, string, NoticeOrigin][]
}

interface NoticeState {
  readonly known: Map<string, Recorded>
  readonly storages: Set<NoticeStorage>
  readonly pending: Map<string, Promise<void>>
}

/** Plugins are loaded separately and reloaded on their own, so the state lives with the process. */
const NOTICE_ORIGIN_KEY = Symbol.for("local.notice-origin.v2")
/** Bounded per-process in-memory cache and per-session durable cap. Oldest entries go first. */
const NOTICE_LIMIT = 2000
const NOTICE_STORAGE_PREFIX = "notice-origin/s/"
const noticeHost = globalThis as unknown as Record<symbol, NoticeState | undefined>

function noticeState(): NoticeState {
  let current = noticeHost[NOTICE_ORIGIN_KEY]
  if (current === undefined) {
    current = { known: new Map(), storages: new Set(), pending: new Map() }
    noticeHost[NOTICE_ORIGIN_KEY] = current
  }
  return current
}

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex")
const sessionKey = (sessionID: string) => `${NOTICE_STORAGE_PREFIX}${sessionID}`
const activeStorage = (s: NoticeState): NoticeStorage | undefined => s.storages.values().next().value

function emptyStored(): StoredSession {
  return { version: 1, ids: [] }
}

function decodeStored(value: unknown): StoredSession {
  if (!isRecord(value)) return emptyStored()
  if (value.version !== 1 || !Array.isArray(value.ids)) return emptyStored()
  const ids: [string, string, NoticeOrigin][] = []
  for (const item of value.ids) {
    if (
      Array.isArray(item) &&
      item.length === 3 &&
      typeof item[0] === "string" &&
      typeof item[1] === "string" &&
      typeof item[2] === "string" &&
      VALID_ORIGINS.has(item[2])
    ) {
      ids.push([item[0], item[1], item[2] as NoticeOrigin])
    }
  }
  return { version: 1, ids }
}

function cacheKnown(s: NoticeState, id: string, entry: Recorded): void {
  s.known.set(id, entry)
  if (s.known.size > NOTICE_LIMIT) s.known.delete(s.known.keys().next().value!)
}

function enqueueNotice(sessionID: string, task: () => Promise<void>): Promise<void> {
  const s = noticeState()
  const existing = s.pending.get(sessionID)
  const previous = existing === undefined ? Promise.resolve() : existing
  const next = previous.then(task, task).finally(() => {
    if (s.pending.get(sessionID) === next) s.pending.delete(sessionID)
  })
  s.pending.set(sessionID, next)
  return next
}

function persistEntry(id: string, entry: Recorded): void {
  const s = noticeState()
  if (entry.persisted || entry.queued || s.storages.size === 0) return
  entry.queued = true
  const { sessionID, digest, origin } = entry
  void enqueueNotice(sessionID, async () => {
    const storage = activeStorage(s)
    if (storage === undefined) {
      entry.queued = false
      return
    }
    try {
      const stored = decodeStored(await storage.get(sessionKey(sessionID)))
      const existing = stored.ids.find(([savedID]) => savedID === id)
      if (existing !== undefined) {
        // First durable record of an ID stands across restarts; restore it in memory if a post-restart call collided.
        cacheKnown(s, id, { sessionID, digest: existing[1], origin: existing[2], persisted: true, queued: false })
        entry.persisted = true
        entry.queued = false
        return
      }
      stored.ids.push([id, digest, origin])
      if (stored.ids.length > NOTICE_LIMIT) stored.ids.splice(0, stored.ids.length - NOTICE_LIMIT)
      await storage.set(sessionKey(sessionID), stored)
      entry.persisted = true
      entry.queued = false
    } catch (error) {
      entry.queued = false
      console.warn(`Notice origin: could not persist record for ${sessionID}: ${String(error)}`)
    }
  })
}

/** Attaches OpenCode's durable plugin storage so recorded notices survive service restarts.
 * Flushes only notices not yet queued or persisted, and returns a cleanup that drains pending writes. */
export function attachNoticeStorage(storage: NoticeStorage): () => Promise<void> {
  const s = noticeState()
  s.storages.add(storage)
  for (const [id, entry] of s.known) if (!entry.persisted && !entry.queued) persistEntry(id, entry)
  return async () => {
    await flushNoticeStorage()
    s.storages.delete(storage)
  }
}

/** Waits for all in-flight durable notice writes to settle. */
export async function flushNoticeStorage(): Promise<void> {
  const s = noticeState()
  while (s.pending.size > 0) await Promise.allSettled([...s.pending.values()])
}

/** Removes persisted and cached notice records for a deleted session. */
export async function forgetNoticeSession(sessionID: string): Promise<void> {
  const s = noticeState()
  for (const [id, entry] of s.known) if (entry.sessionID === sessionID) s.known.delete(id)
  await enqueueNotice(sessionID, async () => {
    const storage = activeStorage(s)
    if (storage === undefined) return
    try { await storage.remove(sessionKey(sessionID)) }
    catch (error) { console.warn(`Notice origin: could not forget ${sessionID}: ${String(error)}`) }
  })
}

/** Clears the in-memory cache without touching durable storage, simulating a service restart in tests. */
export function resetNoticeMemoryForTest(): void {
  noticeState().known.clear()
}

/** Records a notice just before it is posted and returns its ID. The first record of an ID stands until
 * it is evicted, so an ID used again for another text or chat is not recognised, even if the first post failed. */
export function recordNotice<ID extends string>(origin: NoticeOrigin, sessionID: string, id: ID, text: string): ID {
  const s = noticeState()
  if (s.known.has(id)) return id
  const entry: Recorded = { sessionID, digest: digestOf(text), origin, persisted: false, queued: false }
  cacheKnown(s, id, entry)
  persistEntry(id, entry)
  return id
}

/** Synchronous in-memory lookup (for callers that only inspect records made in this process). */
export function noticeOrigin(sessionID: string, id: string, text: string): NoticeOrigin | undefined {
  const found = noticeState().known.get(id)
  return found !== undefined && found.sessionID === sessionID && found.digest === digestOf(text) ? found.origin : undefined
}

/** Who a message came from, checking in-memory records and durable plugin storage across restarts. */
export async function resolveNoticeOrigin(sessionID: string, id: string, text: string): Promise<NoticeOrigin | undefined> {
  const s = noticeState()
  const pending = s.pending.get(sessionID)
  if (pending !== undefined) await pending
  const digest = digestOf(text)
  const found = s.known.get(id)
  if (found !== undefined) return found.sessionID === sessionID && found.digest === digest ? found.origin : undefined
  const storage = activeStorage(s)
  if (storage === undefined) return undefined
  let stored: StoredSession | undefined
  try { stored = decodeStored(await storage.get(sessionKey(sessionID))) }
  catch (error) { console.warn(`Notice origin: could not load records for ${sessionID}: ${String(error)}`) }
  const saved = stored?.ids.find(([savedID]) => savedID === id)
  if (saved === undefined) return undefined
  cacheKnown(s, id, { sessionID, digest: saved[1], origin: saved[2], persisted: true, queued: false })
  return saved[1] === digest ? saved[2] : undefined
}
