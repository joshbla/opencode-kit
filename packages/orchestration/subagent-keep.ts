import type { Plugin } from "@opencode/plugin"
import { MODEL_ACTIVITY_PREFIX } from "./lead-reporting.ts"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { harnessBackground, notifyWarmFailed, registerActiveBranchWork, warmAllowed } from "@opencode-kit/core/capabilities"
import { isAutomation, withKitMetadata } from "@opencode-kit/core/messages"
import { warmingSchedule } from "@opencode-kit/core/model-policy"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { createMessageID, latestTokens, type MessageID } from "@opencode-kit/core/runtime"
import { Schema } from "effect"
import { duration } from "@opencode-kit/elapsed-time"
import { createOrchestrationStore, generateText, isAutomaticActivity, isMaintenanceRequest, maintenanceText, type CachePolicy, type OrchestrationStore, type Participant,
  type RefreshMethod, type StoreStorage } from "./orchestration-store.ts"
import { backgroundWork } from "./orchestration-work.ts"

export const label = "Keep-warm (OpenCode local plugin)"
export const KEEP_PREFIX = "subagent-keep/"
export const KEEP_NOTE_PREFIX = "subagent-keep-note/"
export const INSTALLED_KEY = "subagent-keep-installed"
export const toolName = "subagent_keep"
/** Tools a manager may use while a decision is pending. */
const UNBLOCKED = new Set([toolName, "subagent_cancel"])
/** Ticks after which a keep-warm turn with no recorded reply counts as failed. */
const MAINTENANCE_STALE_TICKS = 10
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type SessionID = SessionContext["sessionID"]
/** Seconds after a session's last activity: `remind` asks its manager to decide;
 * `rescue` pings a kept child directly when no decision has arrived in time.
 * Short-lived caches use `ping` instead: the kept child is pinged directly at
 * that interval and never wakes its manager, which still decides through its own
 * provider's reminders. `method` selects how a refresh is sent: `turn` (the
 * default) is a real keepalive turn in the conversation; `generate` is a native
 * side request that is not recorded, used only where its cache reuse is proven. */
export type Timing = ({ remind: number; rescue: number } | { ping: number }) & { method?: RefreshMethod }
/** `providers` and `models` override the schedules in core/model-policy.ts. `models` is by
 * provider ID then model ID and takes precedence over `providers`. `orchestration`
 * enables participant retention for every session in a delegation tree. */
export type SubagentKeepOptions = { agents: readonly string[]; providers: Readonly<Record<string, Timing>>; tick: number
  models?: Readonly<Record<string, Readonly<Record<string, Timing>>>>; orchestration?: boolean; rootIdleSeconds?: number; leadReports?: "explicit" | "automatic" }
export type Child = { child: string; agent: string; title: string }
/** A finished subagent run waiting for its manager's decision. */
export type Completion = Child & { marker: string; time: number }
// `handled` holds decided or pre-existing completion markers still in the
// history. `due` lists kept children named in an unanswered reminder.
// `nudge` is the one end-of-turn request to decide; `key` identifies what it covered.
export type KeepState = {
  version: 1
  handled: string[]
  pending: Completion[]
  kept: Child[]
  due: string[]
  pinged: Record<string, number>
  reminder: string | null
  nudge: { key: string; id: string } | null
  ended: string | null
}

export function subagentKeepOptions(options: Readonly<Record<string, unknown>>): SubagentKeepOptions {
  const { agents, tick, models, orchestration, rootIdleSeconds, leadReports } = options
  if (!Array.isArray(agents) || agents.length === 0 || !agents.every(agent => typeof agent === "string" && agent !== ""))
    throw new Error("Subagent keep needs an explicit non-empty agents list")
  const providers = options.providers === undefined ? {} : options.providers
  if (!record(providers)) throw new Error("Subagent keep providers must map provider IDs to timings")
  for (const timing of Object.values(providers)) checkTiming(timing)
  if (models !== undefined) {
    if (!record(models)) throw new Error("Subagent keep models must map provider IDs to model timings")
    for (const entries of Object.values(models)) {
      if (!record(entries) || Object.keys(entries).length === 0) throw new Error("Each provider under models needs at least one model timing")
      for (const timing of Object.values(entries)) checkTiming(timing)
    }
  }
  if (orchestration !== undefined && typeof orchestration !== "boolean") throw new Error("Subagent keep orchestration must be true or false")
  if (leadReports !== undefined && leadReports !== "automatic" && leadReports !== "explicit") throw new Error("Subagent keep leadReports must be automatic or explicit")
  if (leadReports === "explicit" && orchestration !== true) throw new Error("Explicit lead reports require orchestration mode")
  if (rootIdleSeconds !== undefined && !positive(rootIdleSeconds)) throw new Error("Subagent keep rootIdleSeconds must be positive seconds")
  if (!positive(tick)) throw new Error("Subagent keep needs a positive tick in seconds")
  return { agents, providers: providers as Record<string, Timing>, tick, ...(models === undefined ? {} : { models: models as Record<string, Record<string, Timing>> }),
    ...(orchestration === undefined ? {} : { orchestration }), ...(rootIdleSeconds === undefined ? {} : { rootIdleSeconds: rootIdleSeconds as number }),
    ...(leadReports === undefined ? {} : { leadReports }) }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function checkTiming(value: unknown) {
  if (!record(value)) throw new Error("Each provider timing must be an object")
  const timing = value as { remind?: unknown; rescue?: unknown; ping?: unknown; method?: unknown }
  if (timing.method !== undefined && timing.method !== "turn" && timing.method !== "generate") throw new Error("A timing method must be turn or generate")
  const keys = Object.keys(timing).filter(key => key !== "method").sort().join(",")
  if (keys === "ping") { if (positive(timing.ping)) return; throw new Error("A ping timing needs positive seconds") }
  if (keys !== "remind,rescue" || !positive(timing.remind) || !positive(timing.rescue) || (timing.rescue as number) <= (timing.remind as number))
    throw new Error("Each provider timing needs either ping seconds or positive remind and rescue seconds, with rescue after remind")
}

/** The schedule for a model: a configured override for the model, then for its provider, then core/model-policy.ts. */
export function timingFor(options: SubagentKeepOptions, providerID: string | undefined, modelID: string | undefined): Timing | undefined {
  return warmingSchedule<Timing>(providerID, modelID, options)
}

/** Wait before retrying after consecutive refresh failures: one tick, doubling with
 * each further failure, never longer than the refresh interval. */
export function retryDelay(failures: number, tick: number, interval: number): number {
  return Math.min(interval, tick * 2 ** Math.max(0, failures - 1)) * 1000
}

/** Seconds of idleness after which a session is refreshed directly. */
export function refreshInterval(timing: Timing): number {
  return "ping" in timing ? timing.ping : timing.rescue
}

export function refreshMethod(timing: Timing): RefreshMethod {
  return timing.method === "generate" ? "generate" : "turn"
}

/** Whether a failed session read means the session no longer exists. Other failures never remove state. */
export function sessionGone(error: unknown): boolean {
  const tagged = (value: unknown) => value !== null && typeof value === "object" && (value as { _tag?: unknown })._tag === "SessionNotFoundError"
  return tagged(error) || (error !== null && typeof error === "object" && tagged((error as { cause?: unknown }).cause))
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
}

export function keepState(value: unknown): KeepState | undefined {
  if (value === undefined) return undefined
  const item = value as Partial<KeepState> | null
  if (item === null || typeof item !== "object" || item.version !== 1 || !Array.isArray(item.handled) || !Array.isArray(item.pending) ||
    !Array.isArray(item.kept) || !Array.isArray(item.due) || item.pinged === null || typeof item.pinged !== "object" ||
    (item.reminder !== null && typeof item.reminder !== "string") || (item.nudge !== null && typeof item.nudge !== "object") ||
    (item.ended !== null && typeof item.ended !== "string")) throw new Error("Invalid subagent keep state")
  return item as KeepState
}

export function emptyState(handled: string[]): KeepState {
  return { version: 1, handled, pending: [], kept: [], due: [], pinged: {}, reminder: null, nudge: null, ended: null }
}

/** Successful runs of tracked subagents, in history order: foreground results
 * of the subagent tool and background completion notices. */
export function completions(messages: History, agents: readonly string[]): Completion[] {
  const result: Completion[] = []
  for (const entry of messages) {
    if (entry.type === "assistant") {
      for (const part of entry.content) {
        if (part.type !== "tool" || part.name !== "subagent" || part.state.status !== "completed") continue
        const metadata = part.state.metadata as { sessionID?: unknown; status?: unknown } | undefined
        const input = part.state.input as { agent?: unknown; description?: unknown }
        if (metadata?.status !== "completed" || typeof metadata.sessionID !== "string" || typeof input.agent !== "string" || !agents.includes(input.agent)) continue
        result.push({ marker: part.id, child: metadata.sessionID, agent: input.agent, title: typeof input.description === "string" ? input.description : "",
          time: entry.time.created })
      }
    } else if (entry.type === "synthetic") {
      if ((entry.text.startsWith("<subagent ") || entry.text.startsWith('<background-result kind="subagent" ')) && /state="running"/.test(entry.text.split("\n")[0])) continue
      const metadata = entry.metadata as { source?: unknown; childID?: unknown; agent?: unknown; state?: unknown } | undefined
      if (metadata?.source !== "subagent" || metadata.state !== "completed" || typeof metadata.childID !== "string" ||
        typeof metadata.agent !== "string" || !agents.includes(metadata.agent)) continue
      result.push({ marker: entry.id, child: metadata.childID, agent: metadata.agent, title: entry.description === undefined ? "" : entry.description,
        time: entry.time.created })
    }
  }
  return result
}

/** Adds completions not yet seen and forgets markers no longer in the history. */
export function observe(state: KeepState, found: readonly Completion[]): KeepState {
  const markers = new Set(found.map(item => item.marker))
  const known = new Set([...state.handled, ...state.pending.map(item => item.marker)])
  return { ...state, handled: state.handled.filter(marker => markers.has(marker)),
    pending: [...state.pending, ...found.filter(item => !known.has(item.marker))] }
}

/** Children awaiting a decision: finished runs and kept children named in a reminder. */
export function undecided(state: KeepState): Child[] {
  const result = new Map<string, Child>()
  for (const item of state.pending) result.set(item.child, { child: item.child, agent: item.agent, title: item.title })
  for (const id of state.due) {
    const kept = state.kept.find(item => item.child === id)
    if (kept !== undefined) result.set(id, kept)
  }
  return [...result.values()]
}

export function formatContextTokens(tokens: number): string {
  return tokens >= 1000 ? `~${Math.round(tokens / 1000)}k tokens` : `${tokens} tokens`
}

function name(item: Child & { tokens?: number }): string {
  const detail = [
    item.agent,
    ...(item.title === "" ? [] : [`"${item.title}"`]),
    ...(item.tokens === undefined ? [] : [formatContextTokens(item.tokens)]),
  ]
  return `${item.child} (${detail.join(", ")})`
}

export function pendingReminder(items: readonly (Child & { tokens?: number })[]): string {
  return `${label}: pending keep/drop decision for finished subagents: ${items.map(name).join("; ")}. ` +
    `Call ${toolName} with each sessionID under keep (you will resume it) or drop (you won't); resuming one with the subagent tool also keeps it.`
}

export function completionNote(child: string, tokens?: number): string {
  const size = tokens === undefined ? "" : ` (context ${formatContextTokens(tokens)})`
  return `${label}: decide whether to keep this subagent warm for reuse${size}. Call ${toolName} with ${child} under keep if you will resume it, ` +
    "or under drop if not."
}

export function reminderText(items: readonly (Child & { idle: number; tokens?: number })[]): string {
  return `${label}: you are keeping these subagents warm for reuse, and their prompt caches expire soon unless pinged: ` +
    `${items.map(item => `${name(item)}, idle ${duration(item.idle)}`).join("; ")}. Call ${toolName} now: keep the ones you will still resume ` +
    "(each gets a short keepalive ping) and drop the rest, including all of them if your work with them is finished. " +
    "Afterwards continue what you were doing, or end your turn if you were waiting."
}

export function nudgeText(items: readonly (Child & { tokens?: number })[], orchestration = false): string {
  return `${label}: before ending, decide which finished subagents to keep warm for reuse: ${items.map(name).join("; ")}. ` +
    `Call ${toolName} with each under keep or drop. ` + (orchestration
      ? "Any still undecided are cleared when you end your turn again. Automatic clearing does not complete assignments. Enrolled participants preserve their retention decision; completion releases by default, and explicitly retained follow-up remains bounded by root inactivity."
      : "Any still undecided are dropped when you end your turn again.")
}

export const pingText = maintenanceText

export const maintenanceBlocked = `${label}: this turn is only a keepalive ping. Tools are disabled for it; reply with only OK.`

export function toolDescription(agents: readonly string[], orchestration = false): string {
  if (orchestration) return "Decide whether your subagents stay retained for reuse. keep: sessionIDs of subagents you will resume later; while retained, " +
    "each one's prompt cache is refreshed automatically on its model's schedule, or reported as not warmed when no cache policy covers its model. " +
    "Warming expires after three hours without genuine root task activity; maintenance does not renew it, and genuine running root work prevents expiry. " +
    "drop: direct children whose assignments are finished; this completes and releases their entire idle branch, ending retention and warming. Running sessions, background shells or other outstanding background work block the drop and are named. Cancelled children can be dropped once their background work is settled. " +
    `Every finished ${agents.join(", ")} subagent you launch needs one of these decisions; pending decisions are reminded on subsequent tool results and at turn end. ` +
    "An interim report alone is not completion. Automatic clearing of undecided choices does not complete assignments or override enrolled retention."
  return `Decide whether your finished subagents stay warm for reuse. keep: sessionIDs of subagents you will resume later; their prompt caches are kept warm, ` +
    "and you are reminded to confirm each before it would expire. drop: sessionIDs you will not resume. " +
    `Every finished ${agents.join(", ")} subagent you launch needs one of these decisions; pending decisions are reminded on subsequent tool results and at turn end. ` +
    "Other subagent types never do. Dropping a subagent also drops the subagents it was keeping."
}

function insertSubagentNote(text: string, note: string): string {
  if (text.includes(note)) return text
  const closing = text.startsWith('<background-result kind="subagent" ') ? "\n</background-result>" : "\n</subagent>"
  return text.endsWith(closing) ? `${text.slice(0, -closing.length)}\n\n${note}${closing}` : `${text}\n\n${note}`
}

function isStructuredJson(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length < 2) return false
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

function canAnnotateToolResult(result: { content?: string | readonly { type: string }[] }): boolean {
  const content = result.content
  if (content === undefined) return false
  if (typeof content === "string") return !isStructuredJson(content)
  const texts = content.filter((part): part is { type: "text"; text: string } =>
    part.type === "text" && "text" in part && typeof part.text === "string")
  if (texts.length === 0) return true
  if (texts.some(part => isStructuredJson(part.text))) return false
  return !isStructuredJson(texts.map(part => part.text).join("\n"))
}

function appendToolNote<T extends { content?: string | readonly { type: string }[] }>(result: T, note: string): T {
  const content = result.content
  if (content === undefined) return { ...result, content: note }
  if (typeof content === "string") return { ...result, content: content === "" ? note : `${content}\n\n${note}` }
  const last = content.length - 1
  if (last >= 0 && content[last].type === "text" && "text" in content[last] && typeof content[last].text === "string") {
    return {
      ...result,
      content: content.map((part, index) => index === last && part.type === "text" && "text" in part && typeof part.text === "string"
        ? { ...part, text: `${part.text}\n\n${note}` } : part),
    }
  }
  return { ...result, content: [...content, { type: "text" as const, text: note }] }
}

/** Shared by every location instance in the service process: per-session
 * serialization, running sessions, and the one instance running reminders. */
type Shared = { writes: Map<string, Promise<void>>; running: Set<string>; owner: symbol | undefined }
const sharedKey = Symbol.for("local.subagent-keep")
const registry = globalThis as Record<symbol, Shared | undefined>
if (registry[sharedKey] === undefined) registry[sharedKey] = { writes: new Map(), running: new Set(), owner: undefined }
const shared = registry[sharedKey]
/** Sessions whose latest model request was a keep-warm turn. */
const maintenanceKey = Symbol.for("local.subagent-keep.maintenance")
const maintenanceRegistry = globalThis as Record<symbol, Set<string> | undefined>
if (maintenanceRegistry[maintenanceKey] === undefined) maintenanceRegistry[maintenanceKey] = new Set()
const maintenance = maintenanceRegistry[maintenanceKey]
/** Sessions with a run event seen by this service process, whose running state is therefore known. */
const observedKey = Symbol.for("local.subagent-keep.observed")
if (maintenanceRegistry[observedKey] === undefined) maintenanceRegistry[observedKey] = new Set()
const observed = maintenanceRegistry[observedKey]
/** Process-local evidence only: never recover a busy exemption from persisted state. */
const taskRunsKey = Symbol.for("local.subagent-keep.task-runs")
if (maintenanceRegistry[taskRunsKey] === undefined) maintenanceRegistry[taskRunsKey] = new Set()
const taskRuns = maintenanceRegistry[taskRunsKey]
const automaticKey = Symbol.for("local.subagent-keep.automatic")
if (maintenanceRegistry[automaticKey] === undefined) maintenanceRegistry[automaticKey] = new Set()
const automatic = maintenanceRegistry[automaticKey]
const boundaryKey = Symbol.for("local.subagent-keep.task-boundaries")
const boundaryRegistry = globalThis as Record<symbol, Map<string, number> | undefined>
if (boundaryRegistry[boundaryKey] === undefined) boundaryRegistry[boundaryKey] = new Map()
const taskBoundaries = boundaryRegistry[boundaryKey]

async function serialized<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = shared.writes.get(key)
  const run = (async () => {
    if (previous !== undefined) await previous.catch(() => {})
    return await action()
  })()
  const settled = run.then(() => {}, () => {})
  shared.writes.set(key, settled)
  try { return await run } finally { if (shared.writes.get(key) === settled) shared.writes.delete(key) }
}

/** What orchestration controls composed into this plugin receive. */
export type KeepRuntime = {
  ctx: Plugin.Context
  options: SubagentKeepOptions
  store: OrchestrationStore
  now: () => number
  /** Whether the session's latest model request was a keep-warm turn. */
  isMaintenance(sessionID: string): boolean
  /** Whether the session has an active execution observed in this process. */
  isRunning(sessionID: string): boolean
  /** Whether this process has observed any run event for the session. */
  isObserved(sessionID: string): boolean
  /** Registers a session and its ancestors as participants, re-retaining them. */
  register(sessionID: string): Promise<Participant>
}
/** Runs at setup in orchestration mode. `unblocked` names tools that stay usable while keep decisions are pending. */
export type KeepExtension = (runtime: KeepRuntime) => Promise<{
  unblocked?: readonly string[]
  dispose?: () => void
  drop?: (caller: string, sessionIDs: readonly string[]) => Promise<void>
  activeBranchWork?: (sessionID: string) => Promise<boolean>
} | void>

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function createSubagentKeepPlugin(now: () => number = Date.now, extensions: readonly KeepExtension[] = []): Plugin.Plugin {
  return {
    id: "local.subagent-keep",
    async setup(ctx) {
      const options = subagentKeepOptions(ctx.options)
      // Runs that finished before the plugin was first installed never ask for a decision.
      let installed = await ctx.storage.get(INSTALLED_KEY)
      if (installed === undefined) {
        installed = now()
        await ctx.storage.set(INSTALLED_KEY, installed)
      }
      if (typeof installed !== "number") throw new Error("Invalid subagent keep installation time")
      const since = installed
      const token = Symbol("subagent-keep instance")
      const lifetime = new AbortController()
      const warned = new Set<string>()
      function warn(sessionID: string, what: string) {
        if (warned.has(sessionID)) return
        warned.add(sessionID)
        console.warn(`Subagent keep-warm ${what} unavailable for ${sessionID}; work continues.`)
      }
      const key = (sessionID: string) => `${KEEP_PREFIX}${sessionID}`
      const load = async (sessionID: string) => keepState(await ctx.storage.get(key(sessionID)))
      const save = (sessionID: string, state: KeepState) => ctx.storage.set(key(sessionID), state)
      const store = options.orchestration === true ? createOrchestrationStore(ctx.storage as unknown as StoreStorage, now, {
        inactivitySeconds: options.rootIdleSeconds, history: rootID => ctx.session.context({ sessionID: rootID as SessionID }),
        isRunning: rootID => taskRuns.has(rootID),
      }) : undefined
      const unblocked = new Set(UNBLOCKED)
      const disposers: (() => void)[] = []
      const parentOf = new Map<string, string | null>()
      const noteCache = new Map<string, string | null>()
      const tokenCache = new Map<string, number | undefined>()
      const remindedMessage = new Map<string, string>()
      let completeDropped: ((caller: string, sessionIDs: readonly string[]) => Promise<void>) | undefined
      let activeBranchCheck: ((sessionID: string) => Promise<boolean>) | undefined
      async function activity(sessionID: string, at = now()) {
        if (store === undefined) return
        try { await store.activity(sessionID, at) } catch { warn(sessionID, "root activity") }
      }

      /** Whether `childID` belongs directly to `parentID`. Cached because `parentID` is immutable. */
      async function isDirectChild(parentID: string, childID: string): Promise<boolean> {
        const cached = parentOf.get(childID)
        if (cached !== undefined) return cached === parentID
        try {
          const child = await ctx.session.get({ sessionID: childID as SessionID })
          const actual = child.parentID === undefined ? null : child.parentID
          parentOf.set(childID, actual)
          return actual === parentID
        } catch (error) {
          if (sessionGone(error)) { parentOf.set(childID, null); return false }
          throw error
        }
      }

      /** Latest context size in tokens for a child session, cached until that child runs again. */
      async function childContextTokens(childID: string, refresh = false): Promise<number | undefined> {
        if (!refresh && tokenCache.has(childID)) return tokenCache.get(childID)
        try {
          const session = await ctx.session.get({ sessionID: childID as SessionID })
          const tokens = providerCapabilities(session.model?.providerID).orchestration.omitCompletionContextTotal
            ? undefined
            : latestTokens(await ctx.session.context({ sessionID: childID as SessionID }))
          tokenCache.set(childID, tokens)
          return tokens
        } catch {
          return undefined
        }
      }

      async function withContextTokens<T extends Child>(items: readonly T[], refresh = false): Promise<(T & { tokens?: number })[]> {
        return await Promise.all(items.map(async item => {
          const tokens = await childContextTokens(item.child, refresh)
          return tokens === undefined ? item : { ...item, tokens }
        }))
      }

      async function ownedWaiting(sessionID: string, items: readonly Child[]): Promise<Child[]> {
        const owned: Child[] = []
        for (const item of items) {
          try { if (await isDirectChild(sessionID, item.child)) owned.push(item) }
          catch { warn(sessionID, "decision check"); owned.push(item) }
        }
        return owned
      }

      /** Attaches frozen completion notes (including context size) to newly tracked
       * background subagent reports without mutating pre-existing history. */
      async function enrichBackgroundReports(event: Pick<SessionContext, "sessionID" | "messages">) {
        if (!Array.isArray(event.messages)) return
        const updated: typeof event.messages = []
        let changed = false
        for (const message of event.messages) {
          const metadata = message.metadata
          if (message.role !== "user" || typeof message.id !== "string" || metadata?.source !== "subagent" || metadata.state !== "completed") {
            updated.push(message)
            continue
          }
          const noteKey = `${KEEP_NOTE_PREFIX}${event.sessionID}/${message.id}`
          let note = noteCache.get(noteKey)
          if (note === undefined) {
            try {
              const stored = await ctx.storage.get(noteKey)
              note = typeof stored === "string" ? stored : null
              noteCache.set(noteKey, note)
            } catch { updated.push(message); continue }
          }
          if (note === null) { updated.push(message); continue }
          const text = note
          if (!Array.isArray(message.content)) { updated.push(message); continue }
          changed = true
          updated.push({
            ...message,
            content: message.content.map((part, index) => part.type === "text" && index === message.content.length - 1
              ? { ...part, text: insertSubagentNote(part.text, text) } : part),
          })
        }
        if (changed) event.messages = updated
      }

      async function ping(child: string) {
        if (!await warmAllowed(child)) return
        if (shared.running.has(child)) return
        if (store !== undefined && (await store.get(child) === undefined || !(await store.warmth(child)).eligible)) return
        await ctx.session.synthetic({ sessionID: child as SessionID, id: createMessageID(), text: pingText,
          description: "Keep-warm ping", metadata: withKitMetadata(undefined, { kind: "maintenance" }), resume: true })
      }

      /** Drops a subagent's own kept subagents, all the way down. */
      async function release(sessionID: string) {
        const state = await serialized(key(sessionID), async () => {
          const state = await load(sessionID)
          if (state !== undefined) await ctx.storage.remove(key(sessionID))
          return state
        })
        if (state !== undefined) for (const item of state.kept) await release(item.child)
      }

      /** Registers a session and every ancestor up to its root. */
      async function register(sessionID: string): Promise<Participant> {
        const orchestration = store!
        const session = await ctx.session.get({ sessionID: sessionID as SessionID })
        const info = session as { agent?: unknown; title?: unknown }
        const agent = typeof info.agent === "string" ? info.agent : null
        const title = typeof info.title === "string" ? info.title : ""
        if (session.parentID === undefined) return await orchestration.registerRoot({ sessionID, agent, title })
        const known = await orchestration.get(session.parentID)
        const parent = known === undefined ? await register(session.parentID) : known
        return await orchestration.registerChild({ sessionID, parentID: session.parentID, rootID: parent!.rootID, agent, title })
      }

      /** A child run starting is genuine work, unless it is a keep-warm turn. Roots join when they delegate. */
      async function started(sessionID: string) {
        const existing = await store!.get(sessionID)
        if (existing !== undefined) return
        const session = await ctx.session.get({ sessionID: sessionID as SessionID })
        if (session.parentID !== undefined) await register(sessionID)
      }

      /** Applies decisions to the caller's state; returns children to ping and to release. */
      function decide(state: KeepState, child: string, keep: boolean, pingDue: boolean) {
        const entries = state.pending.filter(item => item.child === child)
        const known = entries.length > 0 ? entries[0] : state.kept.find(item => item.child === child)
        if (known === undefined) return { state, ping: false, release: false, known: false }
        const wasDue = state.due.includes(child)
        const kept = state.kept.filter(item => item.child !== child)
        const next: KeepState = {
          ...state,
          handled: [...state.handled, ...entries.map(item => item.marker)],
          pending: state.pending.filter(item => item.child !== child),
          due: state.due.filter(id => id !== child),
          kept: keep ? [...kept, { child, agent: known.agent, title: known.title }] : kept,
          nudge: null,
        }
        if (!keep) { const { [child]: _, ...pinged } = next.pinged; next.pinged = pinged }
        if (keep && wasDue && pingDue) next.pinged = { ...next.pinged, [child]: now() }
        if (next.due.length === 0) next.reminder = null
        return { state: next, ping: keep && wasDue && pingDue, release: !keep, known: true }
      }

      await ctx.tool.transform(tools => {
        tools.add({
          name: toolName,
          description: toolDescription(options.agents, store !== undefined),
          input: Schema.Struct({
            keep: Schema.Array(Schema.String).annotate({ description: "sessionIDs of subagents to keep warm (empty list if none)" }),
            drop: Schema.Array(Schema.String).annotate({ description: store === undefined ? "sessionIDs of subagents you will not resume (empty list if none)" : "Finished direct children to complete and release with their idle descendants; running/background work blocks the drop (empty list if none)" }),
          }),
          options: { codemode: false },
          async execute({ keep, drop }, context) {
            const caller = context.sessionID
            const overlap = keep.filter(id => drop.includes(id))
            if (overlap.length > 0) return { content: `Listed under both keep and drop: ${overlap.join(", ")}. Nothing was changed.` }
            const unwarmed: string[] = []
            for (const id of keep) {
              const child = await ctx.session.get({ sessionID: id as SessionID })
              if (child.parentID !== caller) return { content: `Session ${id} is not a subagent of this session. Nothing was changed.` }
              const provider = child.model?.providerID
              if (timingFor(options, provider, child.model?.id) !== undefined) continue
              const policy = `${provider === undefined ? "no model" : `${provider}/${child.model?.id}`}`
              if (store === undefined)
                return { content: `Subagent ${id} runs on a provider whose cache cannot be kept warm (${provider === undefined ? "no model" : provider}). Drop it instead. Nothing was changed.` }
              unwarmed.push(`${id} (${policy})`)
            }
            if (store !== undefined && drop.length > 0) {
              if (completeDropped === undefined) throw new Error("Orchestration completion controls are unavailable. Nothing was changed.")
              await completeDropped(caller, drop)
            }
            const result = await serialized(key(caller), async () => {
              let state = await load(caller)
              if (state === undefined) return { unknown: [...keep, ...drop], pings: [], releases: [], remaining: [] }
              const unknown: string[] = [], pings: string[] = [], releases: string[] = []
              for (const [ids, kept] of [[keep, true], [drop, false]] as const) {
                for (const id of ids) {
                  const outcome = decide(state, id, kept, true)
                  if (!outcome.known) { unknown.push(id); continue }
                  state = outcome.state
                  if (outcome.ping) pings.push(id)
                  if (outcome.release) releases.push(id)
                }
              }
              await save(caller, state)
              return { unknown, pings, releases, remaining: undecided(state) }
            })
            for (const id of result.pings) await ping(id)
            for (const id of result.releases) await release(id)
            if (store !== undefined) {
              // Registered children need no prior native completion notice. The
              // explicit drop preflight above already completed their idle branch.
              for (const id of [...result.unknown]) {
                const item = await store.get(id)
                if (item === undefined || item.parentID !== caller) continue
                result.unknown.splice(result.unknown.indexOf(id), 1)
                if (!drop.includes(id)) continue
                await release(id)
                result.releases.push(id)
              }
              for (const id of keep.filter(id => !result.unknown.includes(id))) {
                const existing = await store.get(id)
                if (existing === undefined) await register(id)
                else if (!existing.retained) await store.retain(id)
              }
              for (const id of result.releases) await store.release(id, { descendants: true, reason: "dropped by its manager" })
            }
            const list = (ids: readonly string[]) => {
              const applied = ids.filter(id => !result.unknown.includes(id))
              return applied.length === 0 ? "none" : applied.join(", ")
            }
            const lines = [`Kept warm: ${list(keep)}.`, `Dropped: ${list(drop)}.`]
            const retainedOnly = unwarmed.filter(item => !result.unknown.some(id => item.startsWith(`${id} `)))
            if (retainedOnly.length > 0) lines.push(`Retained but not warmed, because no cache policy is configured for their model: ${retainedOnly.join(", ")}.`)
            if (store !== undefined) for (const id of keep.filter(id => !result.unknown.includes(id))) {
              const warmth = await store.warmth(id)
              if (warmth.expired) lines.push(`Retained but warming expired for ${id}: root ${warmth.rootID} has no current genuine-activity lease. New genuine root activity can restore warming.`)
            }
            if (result.unknown.length > 0) lines.push(`Not finished, kept or undecided subagents of this session, so unchanged: ${result.unknown.join(", ")}.`)
            if (result.remaining.length === 0) {
              remindedMessage.delete(caller)
              lines.push("No decisions remain.")
            } else {
              const remaining = await withContextTokens(result.remaining)
              lines.push(`Still undecided: ${remaining.map(name).join("; ")}.`)
            }
            return { content: lines.join(" ") }
          },
        })
      })

      // Before each model request: classify keep-warm turns and record subagent
      // runs that finished since the last one.
      await ctx.session.hook("context", async event => {
        if (store !== undefined) taskBoundaries.set(event.sessionID, now())
        if (isMaintenanceRequest(event.messages as typeof event.messages | undefined)) maintenance.add(event.sessionID)
        else maintenance.delete(event.sessionID)
        if (store !== undefined && isAutomaticActivity(event.messages as typeof event.messages | undefined)) {
          automatic.add(event.sessionID)
          taskRuns.delete(event.sessionID)
        } else if (store !== undefined) {
          automatic.delete(event.sessionID)
          taskRuns.add(event.sessionID)
          await activity(event.sessionID)
        }
        try {
          const history = await ctx.session.context({ sessionID: event.sessionID })
          const found = completions(history, options.agents)
          const syntheticMarkers = new Set(history.filter(entry => entry.type === "synthetic").map(entry => entry.id))
          await serialized(key(event.sessionID), async () => {
            const state = await load(event.sessionID)
            if (state === undefined && found.length === 0) return
            const handledSet = new Set(state === undefined ? [] : state.handled)
            const ownedFound: Completion[] = []
            const foreignMarkers: string[] = []
            for (const item of found) {
              if (handledSet.has(item.marker)) { ownedFound.push(item); continue }
              if (await isDirectChild(event.sessionID, item.child)) ownedFound.push(item)
              else foreignMarkers.push(item.marker)
            }
            if (state === undefined && ownedFound.length === 0) return
            let current = state === undefined
              ? emptyState([...ownedFound.filter(item => item.time < since).map(item => item.marker), ...foreignMarkers])
              : state
            if (state !== undefined) {
              const foreignPending: string[] = []
              for (const item of current.pending) {
                if (!(await isDirectChild(event.sessionID, item.child))) foreignPending.push(item.marker)
              }
              if (foreignPending.length > 0 || foreignMarkers.length > 0) {
                const ignored = new Set([...foreignPending, ...foreignMarkers])
                current = {
                  ...current,
                  handled: [...new Set([...current.handled, ...ignored])],
                  pending: current.pending.filter(item => !ignored.has(item.marker)),
                }
              }
            }
            const previousMarkers = new Set([...current.handled, ...current.pending.map(item => item.marker)])
            let next = observe(current, ownedFound)
            if (store !== undefined) for (const child of undecided(next)) {
              const participant = await store.get(child.child)
              // Explicit completion already decided retention. Reflect that
              // choice in the older keep-decision UI without warming or reviving.
              if (participant?.parentID === event.sessionID && participant.task === "completed")
                next = decide(next, child.child, participant.retained, false).state
            }
            for (const item of next.pending) {
              if (previousMarkers.has(item.marker)) continue
              const tokens = await childContextTokens(item.child, true)
              if (!syntheticMarkers.has(item.marker)) continue
              const noteKey = `${KEEP_NOTE_PREFIX}${event.sessionID}/${item.marker}`
              const existingNote = noteCache.get(noteKey)
              if (existingNote !== undefined && existingNote !== null) continue
              if (existingNote === undefined && await ctx.storage.get(noteKey) !== undefined) continue
              const note = completionNote(item.child, tokens)
              await ctx.storage.set(noteKey, note)
              noteCache.set(noteKey, note)
            }
            await save(event.sessionID, next)
          })
        } catch { warn(event.sessionID, "tracking") }
        await enrichBackgroundReports(event)
      })
      await ctx.session.hook("generate", enrichBackgroundReports)

      if (store !== undefined) await ctx.session.hook("prompt", async event => {
        if (!isAutomation({ metadata: event.metadata })) await activity(event.sessionID)
      })

      await ctx.tool.hook("execute.before", async event => {
        if (maintenance.has(event.sessionID)) throw new Error(maintenanceBlocked)
        if (store !== undefined && !automatic.has(event.sessionID)) await activity(event.sessionID)
        if (event.tool !== "subagent") return
        const input = event.input as { sessionID?: unknown } | null
        if (input === null || typeof input !== "object" || typeof input.sessionID !== "string") return
        const resumed = input.sessionID
        tokenCache.delete(resumed)
        let state: KeepState | undefined
        try { state = await load(event.sessionID) }
        catch { warn(event.sessionID, "decision check"); return }
        if (state === undefined) return
        const waiting = undecided(state)
        if (waiting.some(item => item.child === resumed) || state.kept.some(item => item.child === resumed)) {
          // Resuming is a keep decision; the run itself warms the child.
          await serialized(key(event.sessionID), async () => {
            const current = await load(event.sessionID)
            if (current !== undefined) await save(event.sessionID, decide(current, resumed, true, false).state)
          })
        }
      })

      await ctx.tool.hook("execute.after", async event => {
        if (store !== undefined && !automatic.has(event.sessionID)) await activity(event.sessionID)
        if (event.status !== "completed" || event.result === undefined) return
        if (event.tool === "subagent") {
          const input = event.input as { agent?: unknown }
          const metadata = event.result.metadata as { sessionID?: unknown; status?: unknown } | undefined
          if (typeof input.agent === "string" && options.agents.includes(input.agent) && metadata?.status === "completed" && typeof metadata.sessionID === "string") {
            const note = completionNote(metadata.sessionID, await childContextTokens(metadata.sessionID, true))
            const content = event.result.content
            if (content === undefined) return
            event.result = { ...event.result, content: typeof content === "string" ? insertSubagentNote(content, note)
              : content.map((part, index) => part.type === "text" && index === content.length - 1 ? { ...part, text: insertSubagentNote(part.text, note) } : part) }
            return
          }
        }
        if (event.codemode || unblocked.has(event.tool)) return
        const messageID = typeof event.messageID === "string" ? event.messageID : undefined
        if (messageID !== undefined && remindedMessage.get(event.sessionID) === messageID) return
        let state: KeepState | undefined
        try { state = await load(event.sessionID) }
        catch { warn(event.sessionID, "decision check"); return }
        if (state === undefined) return
        const waiting = await ownedWaiting(event.sessionID, undecided(state))
        if (waiting.length === 0) {
          remindedMessage.delete(event.sessionID)
          return
        }
        if (!canAnnotateToolResult(event.result)) return
        if (messageID !== undefined && remindedMessage.get(event.sessionID) === messageID) return
        if (messageID !== undefined) remindedMessage.set(event.sessionID, messageID)
        event.result = appendToolNote(event.result, pendingReminder(await withContextTokens(waiting)))
      })

      // A turn ending with decisions outstanding: a main conversation is asked
      // once more; a subagent's run, or a second end, drops what is undecided.
      async function ended(sessionID: string, eventID: string) {
        const releases = await serialized(key(sessionID), async () => {
          const state = await load(sessionID)
          if (state === undefined || state.ended === eventID) return []
          const waiting = await ownedWaiting(sessionID, undecided(state))
          if (waiting.length === 0) {
            const ownedIDs = new Set(waiting.map(item => item.child))
            const foreign = state.pending.filter(item => !ownedIDs.has(item.child)).map(item => item.marker)
            await save(sessionID, {
              ...state,
              handled: foreign.length === 0 ? state.handled : [...new Set([...state.handled, ...foreign])],
              pending: state.pending.filter(item => ownedIDs.has(item.child)),
              ended: eventID,
              nudge: null,
            })
            return []
          }
          const session = await ctx.session.get({ sessionID: sessionID as SessionID })
          const ownedSet = new Set(waiting.map(item => item.child))
          const nudgeKey = [...state.pending.filter(item => ownedSet.has(item.child)).map(item => item.marker),
            ...state.due.filter(id => ownedSet.has(id))].sort().join(" ")
          if (session.parentID === undefined && state.nudge?.key !== nudgeKey) {
            const nudge = { key: nudgeKey, id: createMessageID() }
            await save(sessionID, { ...state, ended: eventID, nudge })
            const enriched = await withContextTokens(waiting)
            await ctx.session.synthetic({ sessionID: sessionID as SessionID, id: nudge.id as MessageID, text: nudgeText(enriched, store !== undefined),
              description: "Keep-warm decision", resume: true })
            return []
          }
          let next = state
          const releases: string[] = []
          for (const item of waiting) {
            next = decide(next, item.child, false, false).state
            releases.push(item.child)
          }
          await save(sessionID, { ...next, ended: eventID })
          return releases
        })
        for (const id of releases) {
          if (store === undefined) { await release(id); continue }
          // Completion already made the retention decision. An automatic nudge
          // must not undo explicit retain:true for a completed follow-up.
          const item = await store.get(id)
          if (item !== undefined && item.retained) continue
          await release(id)
        }
      }

      const refreshes = createRefreshes(ctx, options, store, now)

      void (async () => {
        for await (const event of ctx.event.subscribe({ signal: lifetime.signal,
          types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] })) {
          const sessionID = event.data.sessionID
          observed.add(sessionID)
          tokenCache.delete(sessionID)
          if (event.type === "session.execution.started") {
            shared.running.add(sessionID)
            if (store !== undefined) try { await started(sessionID) } catch { warn(sessionID, "participant registration") }
            continue
          }
          const boundary = taskBoundaries.get(sessionID)
          // Delivery can lag behind a newer model boundary. An old maintenance
          // terminal must not clear a genuine run that is already in progress.
          if (boundary !== undefined && event.created !== undefined && event.created < boundary) continue
          shared.running.delete(sessionID)
          taskBoundaries.delete(sessionID)
          // Only a run classified at a genuine model boundary may renew on end.
          // Unobserved/stale terminal events and maintenance never grant time.
          if (taskRuns.delete(sessionID) && store !== undefined) {
            await activity(sessionID, event.created === undefined ? now() : event.created)
          }
          // A keep-warm turn never makes decisions for its session.
          const wasMaintenance = maintenance.delete(sessionID)
          if (refreshes !== undefined) try { await refreshes.settle(sessionID, event.type === "session.execution.succeeded" ? "succeeded"
            : event.type === "session.execution.failed" ? "failed" : "interrupted") } catch { warn(sessionID, "refresh accounting") }
          if (event.type !== "session.execution.succeeded" || wasMaintenance) continue
          try { await ended(sessionID, event.id) } catch { warn(sessionID, "end-of-turn check") }
        }
      })().catch(() => { if (!lifetime.signal.aborted) console.warn("Subagent keep-warm stopped observing sessions; reminders continue.") })

      async function timing(sessionID: string) {
        const session = await ctx.session.get({ sessionID: sessionID as SessionID })
        return { session, timing: timingFor(options, session.model?.providerID, session.model?.id) }
      }

      /** Reminds a manager before a kept child, or the manager itself, would go
       * cold, and pings kept children directly once their rescue time passes. */
      async function check(manager: string) {
        const rescues: string[] = []
        await serialized(key(manager), async () => {
          let state = await load(manager)
          if (state === undefined || state.kept.length === 0) return
          const current = now()
          let session
          try { session = await timing(manager) }
          catch (error) { if (sessionGone(error)) await ctx.storage.remove(key(manager)); else warn(manager, "session read"); return }
          const children: (Child & { idle: number })[] = []
          let remind = session.timing !== undefined && "remind" in session.timing && current - session.session.time.updated >= session.timing.remind * 1000
          for (const item of state.kept) {
            let child
            try { child = await timing(item.child) }
            catch (error) {
              if (sessionGone(error)) state = { ...state, kept: state.kept.filter(other => other.child !== item.child), due: state.due.filter(id => id !== item.child) }
              else warn(item.child, "session read")
              continue
            }
            if (child.timing === undefined) continue
            const pinged = state.pinged[item.child]
            const idle = current - Math.max(child.session.time.updated, pinged === undefined ? 0 : pinged)
            children.push({ ...item, idle })
            if (shared.running.has(item.child)) continue
            if ("remind" in child.timing && idle >= child.timing.remind * 1000) remind = true
            if (idle >= refreshInterval(child.timing) * 1000) {
              rescues.push(item.child)
              state = { ...state, pinged: { ...state.pinged, [item.child]: current } }
            }
          }
          if (remind && state.due.length === 0 && !shared.running.has(manager) && children.length > 0) {
            state = { ...state, due: children.map(item => item.child), reminder: createMessageID() }
            await save(manager, state)
            const text = reminderText(await withContextTokens(children, true))
            await ctx.session.synthetic({ sessionID: manager as SessionID, id: state.reminder as MessageID, text,
              description: "Keep-warm reminder", resume: true })
            return
          }
          await save(manager, state)
        })
        for (const id of rescues) await ping(id)
      }

      /** Registers children kept before orchestration was enabled, with their old pings as attempts only. */
      async function migrate() {
        const orchestration = store!
        let after: string | undefined
        do {
          const page = await ctx.storage.scan({ prefix: KEEP_PREFIX, ...(after === undefined ? {} : { after }) })
          for (const entry of page.entries) {
            let state: KeepState | undefined
            try { state = keepState(entry.value) } catch { continue }
            if (state === undefined) continue
            for (const item of state.kept) {
              if (await orchestration.get(item.child) !== undefined) continue
              try { await register(item.child) } catch { warn(item.child, "participant migration"); continue }
              const pinged = state.pinged[item.child]
              if (pinged !== undefined) await orchestration.update(item.child, current => current.refresh.lastAttempt !== null ? undefined
                : { ...current, refresh: { ...current.refresh, attempts: 1, lastAttempt: pinged } })
            }
          }
          after = page.next
        } while (after !== undefined)
      }

      async function tick() {
        if (shared.owner === undefined) shared.owner = token
        if (shared.owner !== token) return
        if (refreshes !== undefined) {
          for (const item of await store!.retained()) {
            try { await refreshes.warm(item) } catch { warn(item.sessionID, "refresh") }
          }
          return
        }
        let after: string | undefined
        do {
          const page = await ctx.storage.scan({ prefix: KEEP_PREFIX, ...(after === undefined ? {} : { after }) })
          for (const entry of page.entries) {
            const manager = entry.key.slice(KEEP_PREFIX.length)
            try { await check(manager) } catch { warn(manager, "reminder") }
          }
          after = page.next
        } while (after !== undefined)
      }

      if (store !== undefined) {
        const runtime: KeepRuntime = {
          ctx, options, store, now,
          isMaintenance: sessionID => maintenance.has(sessionID),
          isRunning: sessionID => shared.running.has(sessionID),
          isObserved: sessionID => observed.has(sessionID),
          register,
        }
        for (const extension of extensions) {
          const added = await extension(runtime)
          if (added === undefined) continue
          for (const tool of added.unblocked === undefined ? [] : added.unblocked) unblocked.add(tool)
          if (added.dispose !== undefined) disposers.push(added.dispose)
          if (added.drop !== undefined) completeDropped = added.drop
          if (added.activeBranchWork !== undefined) activeBranchCheck = added.activeBranchWork
        }
        void migrate().catch(() => console.warn("Subagent keep-warm could not register previously kept subagents; they stay kept."))
      }

      async function fallbackActiveBranchWork(sessionID: string): Promise<boolean> {
        if (shared.running.has(sessionID)) return true
        const session = await ctx.session.get({ sessionID: sessionID as SessionID })
        const time = session.time as { busy?: number; idle?: number }
        if (!observed.has(sessionID) && time.busy !== undefined && (time.idle === undefined || time.busy > time.idle)) return true
        const state = await load(sessionID)
        const kept = state === undefined ? [] : state.kept.map(item => item.child)
        const targets = new Set([sessionID, ...kept])
        if (harnessBackground().some(item => targets.has(item.owner))) return true
        for (const childID of kept) if (shared.running.has(childID)) return true
        const history = await ctx.session.context({ sessionID: sessionID as SessionID })
        return backgroundWork(sessionID, history, [], new Set()).length > 0
      }

      if (ctx.location?.directory !== undefined) {
        disposers.push(registerActiveBranchWork(ctx.location.directory, async sessionID => {
          if (shared.running.has(sessionID)) return true
          if (activeBranchCheck !== undefined) return await activeBranchCheck(sessionID)
          return await fallbackActiveBranchWork(sessionID)
        }))
      }

      let ticking = false
      const timer = setInterval(() => {
        if (ticking) return
        ticking = true
        tick().catch(() => console.warn("Subagent keep-warm check failed; it runs again shortly.")).finally(() => { ticking = false })
      }, options.tick * 1000)
      return () => {
        clearInterval(timer)
        lifetime.abort()
        if (shared.owner === token) shared.owner = undefined
        for (const dispose of disposers) dispose()
      }
    },
  }
}

type Refreshes = {
  /** Refreshes a retained participant that is due, or settles its outstanding turn. */
  warm(item: Participant): Promise<void>
  /** Records the outcome of an outstanding keep-warm turn once its run ends. */
  settle(sessionID: string, outcome: "succeeded" | "failed" | "interrupted" | undefined): Promise<void>
}

/** Participant refresh scheduling and evidence. Never changes task or control state. */
export function createRefreshes(ctx: Plugin.Context, options: SubagentKeepOptions, store: OrchestrationStore | undefined, now: () => number): Refreshes | undefined {
  if (store === undefined) return undefined
  const orchestration = store
  const stale = MAINTENANCE_STALE_TICKS * options.tick * 1000

  const succeed = (sessionID: string, outstanding: string | null, usage: { read: number; write: number } | null, miss: boolean) =>
    orchestration.update(sessionID, item => {
      if (outstanding !== null && item.refresh.outstanding?.id !== outstanding) return undefined
      const time = now()
      return { ...item, refresh: { ...item.refresh, successes: item.refresh.successes + 1, lastSuccess: time, lastUsage: usage, lastError: null,
        consecutiveFailures: 0, retryAt: null,
        misses: item.refresh.misses + (miss ? 1 : 0), lastMiss: miss ? time : item.refresh.lastMiss, outstanding: outstanding === null ? item.refresh.outstanding : null } }
    })
  const fail = async (sessionID: string, outstanding: string | null, reason: string) => {
    if (outstanding !== null && (await orchestration.get(sessionID))?.refresh.outstanding?.id !== outstanding) return
    await notifyWarmFailed(sessionID)
    return orchestration.update(sessionID, item => {
      if (outstanding !== null && item.refresh.outstanding?.id !== outstanding) return undefined
      const failures = item.refresh.consecutiveFailures + 1
      // Without a configured policy there is no interval; one tick is then the cap.
      const interval = item.cache !== null && item.cache.status === "configured" ? item.cache.interval : options.tick
      const time = now()
      return { ...item, refresh: { ...item.refresh, failures: item.refresh.failures + 1, lastFailure: time, lastError: reason,
        consecutiveFailures: failures, retryAt: time + retryDelay(failures, options.tick, interval),
        outstanding: outstanding === null ? item.refresh.outstanding : null } }
    })
  }

  /** The first completed model reply to the ping itself: recorded after the ping,
   * with usage, and before any other input that it might instead be answering. */
  function pingReply(history: History, id: string) {
    const position = history.findIndex(entry => entry.id === id)
    if (position === -1) return { found: false, reply: undefined }
    for (const entry of history.slice(position + 1)) {
      if (entry.type === "user" || entry.type === "synthetic") break
      if (entry.type === "assistant" && entry.time.completed !== undefined && entry.tokens !== undefined) return { found: true, reply: entry }
    }
    return { found: true, reply: undefined }
  }

  async function settle(sessionID: string, outcome: "succeeded" | "failed" | "interrupted" | undefined) {
    const outstanding = (await orchestration.get(sessionID))?.refresh.outstanding
    if (outstanding === null || outstanding === undefined) return
    if (outcome === undefined && shared.running.has(sessionID)) return
    // A reply to the ping refreshed the cache even if the run was then stopped
    // before a follow-on request; only a run with no such reply failed.
    const { found, reply } = pingReply(await ctx.session.context({ sessionID: sessionID as SessionID }), outstanding.id)
    if (reply !== undefined && reply.type === "assistant") {
      const cache = reply.tokens!.cache
      await succeed(sessionID, outstanding.id, { read: cache.read, write: cache.write }, cache.read < cache.write)
      return
    }
    if (outcome === "failed" || outcome === "interrupted") await fail(sessionID, outstanding.id, `keep-warm turn ${outcome} before a reply`)
    else if (outcome === "succeeded" && found) await fail(sessionID, outstanding.id, "keep-warm turn ended without a recorded reply")
    else if (now() - outstanding.at >= stale) await fail(sessionID, outstanding.id, "keep-warm turn has no recorded outcome")
  }

  async function warm(snapshot: Participant) {
    const sessionID = snapshot.sessionID
    let session
    try { session = await ctx.session.get({ sessionID: sessionID as SessionID }) }
    catch (error) {
      if (sessionGone(error)) {
        await orchestration.update(sessionID, current => current.retained ? { ...current, retained: false, released: { at: now(), reason: "the session no longer exists" } } : undefined)
        return
      }
      await orchestration.update(sessionID, current => current.unavailable !== null ? undefined : { ...current, unavailable: { since: now(), reason: message(error) } })
      return
    }
    const item = await orchestration.get(sessionID)
    if (item === undefined || !item.retained) return
    if (item.refresh.outstanding !== null) { await settle(sessionID, undefined); return }
    const providerID = session.model?.providerID
    const modelID = session.model?.id
    const timing = timingFor(options, providerID, modelID)
    const time = session.time as { updated: number; idle?: number; busy?: number }
    const modelActivity = options.leadReports === "explicit" ? await ctx.storage.get(`${MODEL_ACTIVITY_PREFIX}${sessionID}`) : undefined
    const native = typeof modelActivity === "number" ? modelActivity : Math.max(time.updated, time.idle === undefined ? 0 : time.idle)
    const refresh = item.refresh
    const unconfirmed = refresh.lastAttempt !== null && (refresh.lastSuccess === null || refresh.lastSuccess < refresh.lastAttempt)
    const activity = unconfirmed && native >= refresh.lastAttempt! ? (refresh.activityAtAttempt === null ? 0 : refresh.activityAtAttempt) : native
    const missed = timing !== undefined && refreshMethod(timing) === "generate" && refresh.lastMiss !== null ? refresh.lastMiss : 0
    const basis = Math.max(activity, refresh.lastSuccess === null ? 0 : refresh.lastSuccess, missed)
    const cache: CachePolicy = timing === undefined || providerID === undefined || modelID === undefined
      ? { status: "missing", providerID: providerID === undefined ? null : providerID, modelID: modelID === undefined ? null : modelID }
      : { status: "configured", providerID, modelID, method: refreshMethod(timing), interval: refreshInterval(timing), basis,
        dueAt: Math.max(basis + refreshInterval(timing) * 1000, refresh.retryAt === null ? 0 : refresh.retryAt) }
    await orchestration.update(sessionID, current =>
      current.unavailable === null && JSON.stringify(current.cache) === JSON.stringify(cache) ? undefined : { ...current, unavailable: null, cache })
    if (cache.status === "missing" || now() < cache.dueAt) return
    const skip = (reason: string) => orchestration.update(sessionID, current => current.refresh.lastSkip !== null && current.refresh.lastSkip >= cache.dueAt ? undefined
      : { ...current, refresh: { ...current.refresh, skips: current.refresh.skips + 1, lastSkip: now(), lastSkipReason: reason } })
    if (!(await orchestration.warmth(sessionID)).eligible) { await skip("root task inactivity deadline expired"); return }
    if (!await warmAllowed(sessionID)) { await skip("task temporarily interrupted"); return }
    // Running sessions are not refreshed; a long tool wait is not covered.
    if (shared.running.has(sessionID)) { await skip("running"); return }
    // Without a run event since this process started, a recorded start with no
    // later end may be a run in progress or one whose end was not recorded.
    const uncertain = !observed.has(sessionID) && time.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
    if (uncertain && now() - Math.max(time.busy!, time.updated) < cache.interval * 1000) { await skip("run state unconfirmed since restart"); return }
    const at = now()
    const id = createMessageID()
    let armed = false
    await orchestration.update(sessionID, current => {
      if (!current.retained || current.refresh.outstanding !== null || current.refresh.lastAttempt !== refresh.lastAttempt) return undefined
      armed = true
      return { ...current, refresh: { ...current.refresh, attempts: current.refresh.attempts + 1, lastAttempt: at, activityAtAttempt: activity,
        outstanding: cache.method === "turn" ? { id, method: "turn", at } : null } }
    })
    if (!armed) return
    if (cache.method === "turn") {
      try {
        await ctx.session.synthetic({ sessionID: sessionID as SessionID, id, text: pingText,
          description: "Keep-warm ping", metadata: withKitMetadata(undefined, { kind: "maintenance" }), resume: true })
      } catch (error) { await fail(sessionID, id, message(error)) }
      return
    }
    let result
    try { result = await ctx.session.generate({ sessionID: sessionID as SessionID, prompt: generateText }) }
    catch (error) { await fail(sessionID, null, message(error)); return }
    const usage = { read: result.tokens.cache.read, write: result.tokens.cache.write }
    if (usage.read > 0 && usage.read >= usage.write) { await succeed(sessionID, null, usage, false); return }
    await orchestration.update(sessionID, current => ({ ...current, refresh: { ...current.refresh, misses: current.refresh.misses + 1, lastMiss: now(),
      lastUsage: usage, lastError: "cache miss" } }))
  }

  return { warm, settle }
}
