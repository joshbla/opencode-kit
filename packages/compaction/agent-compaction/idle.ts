// Idle compaction: compacts a large chat its user has left, while its prompt cache is still warm enough to make that cheap.
// This file decides when; `compaction.ts` does the compacting.
import type { Plugin } from "@opencode/plugin"
import type { SessionContext, SessionIdle } from "@opencode/plugin/promise/session"
import { directoryKey, hasActiveBranchWork, isHandedOffSession } from "@opencode-kit/core/capabilities"
import { cachePolicy } from "@opencode-kit/core/model-policy"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { contextTokens, latestTokens } from "@opencode-kit/core/runtime"
import { compactionPoint, type Point } from "./point.ts"
import { extractFinalReply, type History } from "./summary.ts"

type ID = SessionContext["sessionID"]

/** Shorter caches leave no room to wait for the user first. */
const minLifetimeSeconds = 15 * 60
/** Left of the cache at the latest start, for the summary request to reach the provider. */
const startMarginSeconds = 180
const recheckMs = 60_000
/** Smaller requests say little about the cache. */
const coldCheckTokens = 50_000
/** How long past `latestStartAt` an unmatched queued intent is retained before sweeping it. */
export const intentTtlMs = 5 * 60_000

/** When to compact, and the latest moment to still start, both counted from the last reply. Undefined for a cache too short or unknown. */
export function idleTiming(lifetimeSeconds: number | undefined): { fireMs: number; latestStartMs: number } | undefined {
  if (lifetimeSeconds === undefined || !Number.isFinite(lifetimeSeconds) || lifetimeSeconds < minLifetimeSeconds) return undefined
  return { fireMs: (lifetimeSeconds - Math.min(600, Math.floor(lifetimeSeconds * 0.4))) * 1000, latestStartMs: (lifetimeSeconds - startMarginSeconds) * 1000 }
}

/** The context size from which an idle chat is worth compacting. */
export const idleThreshold = (point: Pick<Point, "due">): number => Math.ceil(point.due * 0.5)

/** Whether a large request mostly missed the cache. Unreported usage is no evidence of that. */
export function isColdCacheGenerate(tokens: unknown): boolean {
  const total = contextTokens(tokens)
  return total !== undefined && total >= coldCheckTokens && (tokens as { cache: { read: number } }).cache.read < total * 0.5
}

export type IdleEntry = {
  readonly sessionID: string
  readonly directory: string
  readonly providerID: string
  readonly modelID: string
  /** The chat's last reply. Any later one means the user came back. */
  readonly expectedAssistantID: string
  readonly finalReply?: string
  readonly minTokens: number
  /** The chat's harness compacts itself on request. */
  readonly harness: boolean
  readonly fireAt: number
  readonly latestStartAt: number
}
/** A compaction this plugin has queued. OpenCode gives the checkpoint the ID of its inbox item. */
export type IdleIntent = {
  readonly inboxID: string
  readonly expectedAssistantID: string
  readonly providerID: string
  readonly modelID: string
  readonly latestStartAt: number
  finalReply?: string
  cancelled: boolean
  /** Set once OpenCode reports `session.inbox.enqueued` for this exact `inboxID`, so its own execution start does not cancel it. */
  ownEnqueued?: boolean
  /** Set once that single matching `session.execution.started` has been observed. */
  ownStarted?: boolean
}
/** `wait` looks again in a minute; `drop` gives up until the chat's next turn. */
export type IdleVerdict = "go" | "wait" | "drop"
type Runner = { check(entry: IdleEntry): Promise<IdleVerdict>; compact(entry: IdleEntry): Promise<void> }

export const maxAbandonedInboxIDs = 256

export type IdleState = {
  /** Chats that finished their work, until the end of that execution is seen. */
  readonly observed: Map<string, { directory: string; background: number }>
  readonly arming: Map<string, object>
  readonly scheduled: Map<string, { entry: IdleEntry; timer: unknown }>
  readonly runners: Map<string, Runner[]>
  readonly suspendedProviders: Set<string>
  readonly intents: Map<string, IdleIntent>
  /** Bounded set of swept/superseded idle inbox IDs, kept without payloads so late dequeues never run as manual compactions. */
  readonly abandonedInboxIDs: Set<string>
}
export const createIdleState = (): IdleState =>
  ({ observed: new Map(), arming: new Map(), scheduled: new Map(), runners: new Map(), suspendedProviders: new Set(), intents: new Map(), abandonedInboxIDs: new Set() })

// Kept with the process: a reloaded plugin goes on with what was scheduled, while a restarted service starts with nothing and
// so never compacts a chat whose cache may have expired meanwhile.
const key = Symbol.for("local.agent-compaction.idle")
const host = globalThis as Record<symbol, Partial<IdleState> | undefined>
if (host[key] === undefined) host[key] = createIdleState()
else if (host[key].abandonedInboxIDs === undefined) (host[key] as { abandonedInboxIDs?: Set<string> }).abandonedInboxIDs = new Set()
export const idleState: IdleState = host[key] as IdleState

export function isProviderSuspended(providerID: string, state: IdleState = idleState): boolean {
  return state.suspendedProviders.has(providerID)
}

/** Remembers an expired or superseded idle inbox ID (without its payload) so a late dequeue cannot be mistaken for `/compact`. */
export function recordAbandonedInboxID(inboxID: string, state: IdleState = idleState): void {
  if (state.abandonedInboxIDs.has(inboxID)) state.abandonedInboxIDs.delete(inboxID)
  state.abandonedInboxIDs.add(inboxID)
  while (state.abandonedInboxIDs.size > maxAbandonedInboxIDs) {
    const oldest = state.abandonedInboxIDs.values().next().value
    if (oldest === undefined) break
    state.abandonedInboxIDs.delete(oldest)
  }
}

export function consumeAbandonedInboxID(inboxID: string, state: IdleState = idleState): boolean {
  return state.abandonedInboxIDs.delete(inboxID)
}

/** Drops queued idle intents whose deadline passed more than `intentTtlMs` ago, keeping only their bounded inbox IDs. */
export function sweepIdleIntents(state: IdleState = idleState, now: number = Date.now()): void {
  for (const [sessionID, intent] of state.intents) {
    if (now > intent.latestStartAt + intentTtlMs) {
      state.intents.delete(sessionID)
      recordAbandonedInboxID(intent.inboxID, state)
    }
  }
}

/** Marks a queued idle intent cancelled while keeping its ID until matched or swept, releasing `finalReply` immediately. */
export function cancelIdleIntent(sessionID: string, state: IdleState = idleState, now: number = Date.now()): void {
  sweepIdleIntents(state, now)
  const intent = state.intents.get(sessionID)
  if (intent === undefined) return
  intent.cancelled = true
  delete intent.finalReply
}

export type IdleSchedulerOptions = {
  readonly directory: string
  readonly qualify: (sessionID: string) => Promise<IdleEntry | undefined>
  readonly check: Runner["check"]
  readonly compact: Runner["compact"]
  readonly state?: IdleState
  readonly now?: () => number
  readonly setTimer?: (run: () => void, ms: number) => unknown
  readonly clearTimer?: (timer: unknown) => void
}

export function createIdleScheduler({
  directory, qualify, check, compact, state = idleState, now = () => Date.now(),
  setTimer = (run, ms) => { const timer = setTimeout(run, ms); timer.unref(); return timer },
  clearTimer = timer => clearTimeout(timer as NodeJS.Timeout),
}: IdleSchedulerOptions) {
  const own = directoryKey(directory)
  const runner: Runner = { check, compact }
  const runners = state.runners.get(own)
  if (runners === undefined) state.runners.set(own, [runner])
  else runners.push(runner)

  function cancelScheduled(sessionID: string): void {
    state.observed.delete(sessionID)
    state.arming.delete(sessionID)
    const scheduled = state.scheduled.get(sessionID)
    if (scheduled === undefined) return
    clearTimer(scheduled.timer)
    state.scheduled.delete(sessionID)
  }

  function cancel(sessionID: string): void {
    cancelScheduled(sessionID)
    cancelIdleIntent(sessionID, state, now())
  }

  function schedule(entry: IdleEntry, ms: number): void {
    const scheduled = { entry, timer: undefined as unknown }
    state.scheduled.set(entry.sessionID, scheduled)
    scheduled.timer = setTimer(() => { void fire(scheduled) }, ms)
  }

  async function fire(scheduled: { entry: IdleEntry; timer: unknown }): Promise<void> {
    const { entry } = scheduled
    const current = () => state.scheduled.get(entry.sessionID) === scheduled
    // A computer that slept wakes with timers long overdue, and the cache gone.
    const over = () => now() > entry.latestStartAt || isProviderSuspended(entry.providerID, state)
    if (!current()) return
    if (over()) { state.scheduled.delete(entry.sessionID); return }
    // The newest instance for the chat's folder acts, also for a schedule an earlier one made.
    const active = state.runners.get(directoryKey(entry.directory))?.at(-1)
    let verdict: IdleVerdict = "wait"
    if (active !== undefined) {
      try { verdict = await active.check(entry) }
      catch { /* What cannot be read now may be readable in a minute. */ }
    }
    if (!current()) return
    if (verdict === "drop" || over()) { state.scheduled.delete(entry.sessionID); return }
    if (verdict === "wait" || active === undefined) { schedule(entry, recheckMs); return }
    state.scheduled.delete(entry.sessionID)
    try { await active.compact(entry) }
    catch (cause) { console.warn(`Idle compaction of ${entry.sessionID} did not complete: ${String(cause)}`) }
  }

  return {
    cancel,
    onIdle({ sessionID, background }: { readonly sessionID: string; readonly background: SessionIdle["background"] }): void {
      state.observed.set(sessionID, { directory: own, background: background.length })
    },
    /** Schedules only after model work: OpenCode reports no idle chat for a run that only compacted. */
    async onExecutionSucceeded(sessionID: string): Promise<void> {
      const observed = state.observed.get(sessionID)
      if (observed === undefined || observed.directory !== own) return
      state.observed.delete(sessionID)
      if (observed.background > 0) return
      const arming = {}
      state.arming.set(sessionID, arming)
      let entry: IdleEntry | undefined
      try { entry = await qualify(sessionID) }
      catch { console.warn(`Idle compaction could not be scheduled for ${sessionID}; the chat stays as it is.`) }
      if (state.arming.get(sessionID) !== arming) return
      cancel(sessionID)
      if (entry === undefined || now() > entry.latestStartAt || isProviderSuspended(entry.providerID, state)) return
      schedule(entry, Math.max(0, entry.fireAt - now()))
    },
    onExecutionStarted(sessionID: string): void {
      cancelScheduled(sessionID)
      sweepIdleIntents(state, now())
      const intent = state.intents.get(sessionID)
      if (intent === undefined) return
      // OpenCode emits `session.execution.started` for our own queued compaction after `session.inbox.enqueued` for its ID.
      if (intent.ownEnqueued === true && intent.ownStarted !== true) {
        intent.ownStarted = true
        return
      }
      cancelIdleIntent(sessionID, state, now())
    },
    onInboxEvent(sessionID: string, inboxID: string, kind: "enqueued" | "delivered"): void {
      sweepIdleIntents(state, now())
      const intent = state.intents.get(sessionID)
      if (intent === undefined) return
      if (inboxID === intent.inboxID) {
        if (kind === "enqueued") intent.ownEnqueued = true
        return
      }
      cancelIdleIntent(sessionID, state, now())
    },
    onPrompt: cancel,
    // The compaction hook immediately matches `checkpoint.id` against any pending intent, so only timers are cleared here.
    onCompacting: cancelScheduled,
    /** Leaves the schedule to the instance that replaces this one. */
    dispose(): void {
      const list = state.runners.get(own)
      if (list === undefined) return
      const index = list.indexOf(runner)
      if (index !== -1) list.splice(index, 1)
      if (list.length === 0) state.runners.delete(own)
    },
  }
}

type Assistant = Extract<History[number], { type: "assistant" }>
type IdleContext = Pick<Plugin.Context, "session" | "model" | "location">

/** Which chats are compacted while idle. `enabled` is the chat's own setting. */
export function idlePolicy(ctx: IdleContext, enabled: (sessionID: string) => Promise<boolean>) {
  const { directory } = ctx.location

  /** Undefined for a chat that idle compaction never touches. A chat without a model of its own stays on the one that last answered. */
  async function look(sessionID: string) {
    const session = await ctx.session.get({ sessionID: sessionID as ID })
    if (session.parentID !== undefined || session.time?.archived !== undefined) return undefined
    if (directoryKey(session.location.directory) !== directoryKey(directory)) return undefined
    if (!await enabled(sessionID) || await isHandedOffSession(directory, sessionID)) return undefined
    const history = await ctx.session.context({ sessionID: sessionID as ID })
    const last = history.findLast((message): message is Assistant => message.type === "assistant")
    if (last === undefined) return undefined
    const model = session.model === undefined ? last.model : session.model
    if (model.providerID !== last.model.providerID || model.id !== last.model.id) return undefined
    return { session, history, last, model }
  }

  /** The size from the last reply. A harness can end a turn with steps that report none, so an earlier reply's size then counts. */
  function size(history: History, harness: boolean): number | undefined {
    const latest = latestTokens(history)
    if (latest !== undefined || !harness) return latest
    const compacted = history.findLastIndex(message => message.type === "compaction" && message.status === "completed")
    return history.slice(compacted + 1).flatMap(message => message.type === "assistant" ? [contextTokens(message.tokens)] : []).findLast(tokens => tokens !== undefined)
  }

  async function formPending(sessionID: string): Promise<boolean> {
    try {
      const forms = await ctx.session.form.list({ sessionID: sessionID as ID })
      const details = await Promise.all(forms.map(form => ctx.session.form.get({ sessionID: sessionID as ID, formID: form.id })))
      return details.some(form => form.state.status === "pending")
    } catch { return true }
  }

  return {
    async qualify(sessionID: string): Promise<IdleEntry | undefined> {
      const found = await look(sessionID)
      if (found === undefined || found.session.revert !== undefined) return undefined
      const { history, last, model } = found
      if (last.time.completed === undefined || last.error !== undefined) return undefined
      const timing = idleTiming(cachePolicy(model).lifetime)
      if (timing === undefined) return undefined
      const point = compactionPoint((await ctx.model.list()).data.find(item => item.providerID === model.providerID && item.id === model.id))
      if (point === undefined) return undefined
      const harness = providerCapabilities(model.providerID).compaction.mode === "harness"
      const minTokens = idleThreshold(point)
      const tokens = size(history, harness)
      // A harness checks its own meter against `minTokens`, so an unknown size is left to it.
      if (tokens === undefined ? !harness : tokens < minTokens) return undefined
      const finalReply = extractFinalReply(history, last.id)
      // Notices can touch `time.updated` long after the reply; the cache was last used for the reply itself.
      const completed = Number(last.time.completed)
      return { sessionID, directory, providerID: model.providerID, modelID: model.id, expectedAssistantID: last.id, minTokens, harness,
        ...(finalReply === undefined ? {} : { finalReply }), fireAt: completed + timing.fireMs, latestStartAt: completed + timing.latestStartMs }
    },
    async check(entry: IdleEntry): Promise<IdleVerdict> {
      const found = await look(entry.sessionID)
      if (found === undefined || found.last.id !== entry.expectedAssistantID || found.model.providerID !== entry.providerID || found.model.id !== entry.modelID) return "drop"
      const lastIndex = found.history.findLastIndex(message => message.type === "assistant")
      if (lastIndex !== -1 && found.history.slice(lastIndex + 1).some(message => message.type === "user")) return "drop"
      // Compacting would make a staged rewind final.
      if (found.session.revert !== undefined || await formPending(entry.sessionID) || await hasActiveBranchWork(directory, entry.sessionID)) return "wait"
      return "go"
    },
  }
}

/** The plugin's `idle` option. */
export function idleOption(options: Readonly<Record<string, unknown>>): boolean {
  if (options.idle === undefined) return false
  if (typeof options.idle !== "boolean") throw new Error("Agent compaction's idle option must be true or false")
  return options.idle
}
