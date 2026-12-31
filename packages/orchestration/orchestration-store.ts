/**
 * Durable participant records for background orchestration.
 *
 * One record per session taking part in a delegation tree: the root
 * conversation, intermediate leads and workers. Records hold three independent
 * kinds of state that callers must not conflate:
 *
 * - task: whether the participant's assignment is still outstanding;
 * - control: lifecycle requests (pause) owned by orchestration controls;
 * - retention and refresh: whether its prompt cache is kept warm, and the
 *   evidence of each refresh attempt, owned by the keep-warm scheduler.
 *
 * Records live in the storage of the `local.subagent-keep` plugin, which is the
 * only owner. Releasing a participant keeps its record (retained: false) so the
 * tree stays inspectable; nothing here deletes a record because a lookup failed.
 */

import type { Plugin } from "@opencode/plugin"
import { isAutomaticActivity } from "@opencode-kit/core/messages"

export { isAutomaticActivity, isMaintenanceRequest, isRestartNotice, MAINTENANCE_TEXT as maintenanceText } from "@opencode-kit/core/messages"

export const PARTICIPANT_PREFIX = "orchestration/participant/"
export const ROOT_IDLE_SECONDS = 10800
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
export type Warmth = { rootID: string; lastActivity: number | null; deadline: number | null; running: boolean; expired: boolean; eligible: boolean;
  recoveryPending: boolean; recoveryError: string | null }
type ActivityOptions = { inactivitySeconds?: number; history?: (rootID: string) => Promise<History>; isRunning?: (rootID: string) => boolean }

export type Role = "root" | "lead" | "worker"
/** `active` until an explicit completion; an interim report does not change it. */
export type TaskState = "active" | "completed"
/** Lifecycle control requested for the participant. The cache scheduler never changes it. */
export type ControlState = "running" | "pause-requested" | "paused"

/** Keep-warm method of the policy that applies to a participant. */
export type RefreshMethod = "turn" | "generate"

/** Cache policy found for the participant's current model, recorded at each check.
 * `basis` is the confirmed activity the schedule counts from: the later of the
 * last successful refresh and native session activity not caused by an
 * unconfirmed refresh. `dueAt` is when the next refresh may be sent: the
 * schedule's due time, or the retry time after failures if that is later. */
export type CachePolicy =
  | { status: "configured"; providerID: string; modelID: string; method: RefreshMethod; interval: number; basis: number; dueAt: number }
  | { status: "missing"; providerID: string | null; modelID: string | null }

/** A keep-warm turn that was sent and whose outcome is not yet known. */
export type Outstanding = { id: string; method: "turn"; at: number }

export type Usage = { read: number; write: number }

/** Refresh evidence. Only `lastSuccess` proves freshness; attempts, skips,
 * misses and failures are recorded separately and never advance it. A turn
 * refresh succeeds when its model reply is recorded; a `generate` refresh
 * succeeds only when it read more from the cache than it wrote. */
export type Refresh = {
  attempts: number
  successes: number
  misses: number
  failures: number
  skips: number
  lastAttempt: number | null
  lastSuccess: number | null
  lastFailure: number | null
  lastSkip: number | null
  /** Last `generate` refresh that wrote the cache instead of reading it. */
  lastMiss: number | null
  /** Native session activity observed just before the last attempt. Activity
   * after an attempt that was not confirmed may come from that attempt itself. */
  activityAtAttempt: number | null
  /** Failures since the last success; each doubles the wait before the next attempt. */
  consecutiveFailures: number
  /** Earliest next attempt after a failure, or null when none is pending. Not evidence of freshness. */
  retryAt: number | null
  lastUsage: Usage | null
  lastError: string | null
  lastSkipReason: string | null
  outstanding: Outstanding | null
}

export type Participant = {
  version: 1
  sessionID: string
  parentID: string | null
  rootID: string
  agent: string | null
  title: string
  role: Role
  task: TaskState
  retained: boolean
  control: ControlState
  registered: number
  updated: number
  /** Set while the session cannot be read; cleared on the next successful read. */
  unavailable: { since: number; reason: string } | null
  /** Why retention ended, when it has. */
  released: { at: number; reason: string } | null
  cache: CachePolicy | null
  refresh: Refresh
  /** Genuine root work only. Null on new/unmigrated records; registration is not activity. */
  rootActivity: number | null
}

/** The subset of plugin storage the store needs. */
export type StoreStorage = {
  get(key: string): Promise<unknown>
  set(key: string, value: never): Promise<void>
  remove(key: string): Promise<void>
  scan(options: { prefix: string; after?: string }): Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>
}

export type RegisterChild = { sessionID: string; parentID: string; rootID: string; agent: string | null; title: string }
export type RegisterRoot = { sessionID: string; agent: string | null; title: string }
export type ListFilter = { retained?: boolean; rootID?: string; task?: TaskState }

export type OrchestrationStore = {
  get(sessionID: string): Promise<Participant | undefined>
  list(filter?: ListFilter): Promise<Participant[]>
  /** Retained participants, in storage order. */
  retained(): Promise<Participant[]>
  /** Direct and nested children recorded under a participant. */
  descendants(sessionID: string): Promise<Participant[]>
  /** Registers a root conversation, or re-retains an existing record. Idempotent. */
  registerRoot(input: RegisterRoot): Promise<Participant>
  /** Registers a native child under a registered parent, promoting the parent
   * from worker to lead. Re-registering re-retains it and reopens its task. */
  registerChild(input: RegisterChild): Promise<Participant>
  /** Serialized read-modify-write. Returning undefined leaves the record unchanged. */
  update(sessionID: string, change: (current: Participant) => Participant | undefined): Promise<Participant | undefined>
  activity(sessionID: string, at?: number): Promise<void>
  warmth(sessionID: string): Promise<Warmth>
  completeTask(sessionID: string): Promise<Participant | undefined>
  reopenTask(sessionID: string): Promise<Participant | undefined>
  requestPause(sessionID: string): Promise<Participant | undefined>
  markPaused(sessionID: string): Promise<Participant | undefined>
  resume(sessionID: string): Promise<Participant | undefined>
  retain(sessionID: string): Promise<Participant | undefined>
  /** Ends retention; with `descendants`, for every recorded descendant too. Returns those released. */
  release(sessionID: string, options: { descendants: boolean; reason: string }): Promise<string[]>
}

export function emptyRefresh(): Refresh {
  return { attempts: 0, successes: 0, misses: 0, failures: 0, skips: 0, lastAttempt: null, lastSuccess: null, lastFailure: null, lastSkip: null, lastMiss: null, activityAtAttempt: null, consecutiveFailures: 0, retryAt: null,
    lastUsage: null, lastError: null, lastSkipReason: null, outstanding: null }
}

export function participant(value: unknown): Participant | undefined {
  if (value === undefined) return undefined
  const item = value as Partial<Participant> | null
  if (item === null || typeof item !== "object" || item.version !== 1 || typeof item.sessionID !== "string" || typeof item.rootID !== "string" ||
    (item.parentID !== null && typeof item.parentID !== "string") || typeof item.retained !== "boolean" ||
    (item.task !== "active" && item.task !== "completed") || (item.control !== "running" && item.control !== "pause-requested" && item.control !== "paused") ||
    (item.rootActivity !== undefined && item.rootActivity !== null && !Number.isFinite(item.rootActivity)) ||
    (item.role !== "root" && item.role !== "lead" && item.role !== "worker") || item.refresh === null || typeof item.refresh !== "object")
    throw new Error("Invalid orchestration participant record")
  return { ...item, rootActivity: item.rootActivity === undefined ? null : item.rootActivity } as Participant
}

/** Prompt for a `generate` refresh, which never enters the conversation. */
export const generateText = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

/** Recover evidence from message/tool timestamps, never session.time.updated.
 * A delivered report alone is not root work; reading/responding to it is. */
export function genuineActivity(history: History): number | null {
  let latest: number | null = null
  let automatic = false
  const note = (at: number | undefined) => { if (at !== undefined && Number.isFinite(at)) latest = latest === null ? at : Math.max(latest, at) }
  for (const entry of history) {
    if (entry.type === "user" || entry.type === "synthetic") {
      automatic = isAutomaticActivity([{ role: "user", content: entry.text, metadata: entry.metadata }])
      if (!automatic && entry.type === "user") note(entry.time.created)
      continue
    }
    if (entry.type !== "assistant" || automatic) continue
    note(entry.time.created)
    note(entry.time.completed)
    for (const part of entry.content) {
      if (part.type !== "tool") continue
      note(part.time?.created)
      note(part.time?.ran)
      note(part.time?.completed)
    }
  }
  return latest
}

type Shared = { writes: Map<string, Promise<void>> }
const sharedKey = Symbol.for("local.orchestration-store")
const registry = globalThis as Record<symbol, Shared | undefined>
if (registry[sharedKey] === undefined) registry[sharedKey] = { writes: new Map() }
const shared = registry[sharedKey]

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

export function createOrchestrationStore(storage: StoreStorage, now: () => number, activityOptions: ActivityOptions = {}): OrchestrationStore {
  const seconds = activityOptions.inactivitySeconds === undefined ? ROOT_IDLE_SECONDS : activityOptions.inactivitySeconds
  const key = (sessionID: string) => `${PARTICIPANT_PREFIX}${sessionID}`
  const load = async (sessionID: string) => participant(await storage.get(key(sessionID)))
  const save = (item: Participant) => storage.set(key(item.sessionID), item as never)
  // One recovery per root per instance covers plugin downtime, even when a
  // durable clock exists. Share in-flight reads; failed recoveries remain retryable.
  const recoveries = new Map<string, Promise<void>>()
  function recoverActivity(rootID: string): Promise<void> {
    const history = activityOptions.history
    if (history === undefined) return Promise.resolve()
    const existing = recoveries.get(rootID)
    if (existing !== undefined) return existing
    const recovery = Promise.resolve().then(async () => {
      const historical = genuineActivity(await history(rootID))
      if (historical !== null) await store.activity(rootID, historical)
    }).catch(error => {
      recoveries.delete(rootID)
      throw error
    })
    recoveries.set(rootID, recovery)
    return recovery
  }

  async function all(): Promise<Participant[]> {
    const result: Participant[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix: PARTICIPANT_PREFIX, ...(after === undefined ? {} : { after }) })
      for (const entry of page.entries) {
        try { const item = participant(entry.value); if (item !== undefined) result.push(item) }
        catch { console.warn(`Ignoring an unreadable orchestration record: ${entry.key}`) }
      }
      after = page.next
    } while (after !== undefined)
    return result
  }

  function update(sessionID: string, change: (current: Participant) => Participant | undefined) {
    return serialized(key(sessionID), async () => {
      const current = await load(sessionID)
      if (current === undefined) return undefined
      const next = change(current)
      if (next === undefined) return current
      const saved = { ...next, updated: now() }
      await save(saved)
      return saved
    })
  }

  function fresh(input: { sessionID: string; parentID: string | null; rootID: string; agent: string | null; title: string; role: Role }): Participant {
    const time = now()
    return { version: 1, ...input, task: "active", retained: true, control: "running", registered: time, updated: time, unavailable: null, released: null,
      cache: null, refresh: emptyRefresh(), rootActivity: null }
  }

  const retainedAgain = (item: Participant): Participant => ({ ...item, retained: true, released: null })

  const store: OrchestrationStore = {
    get: load,
    async list(filter = {}) {
      return (await all()).filter(item => (filter.retained === undefined || item.retained === filter.retained) &&
        (filter.rootID === undefined || item.rootID === filter.rootID) && (filter.task === undefined || item.task === filter.task))
    },
    retained: () => store.list({ retained: true }),
    async descendants(sessionID) {
      const items = await all()
      const result: Participant[] = []
      const queue = [sessionID]
      const seen = new Set(queue)
      while (queue.length > 0) {
        const parent = queue.shift()!
        for (const item of items) {
          if (item.parentID !== parent || seen.has(item.sessionID)) continue
          seen.add(item.sessionID)
          result.push(item)
          queue.push(item.sessionID)
        }
      }
      return result
    },
    registerRoot({ sessionID, agent, title }) {
      return serialized(key(sessionID), async () => {
        const current = await load(sessionID)
        const next = current === undefined ? fresh({ sessionID, parentID: null, rootID: sessionID, agent, title, role: "root" })
          : current.retained ? current : { ...retainedAgain(current), updated: now() }
        if (next !== current) await save(next)
        return next
      })
    },
    async registerChild({ sessionID, parentID, rootID, agent, title }) {
      await update(parentID, parent => parent.role === "worker" ? { ...parent, role: "lead" } : undefined)
      return serialized(key(sessionID), async () => {
        const current = await load(sessionID)
        const next = current === undefined ? fresh({ sessionID, parentID, rootID, agent, title, role: "worker" })
          : current.retained && current.task === "active" ? current
          : { ...retainedAgain(current), task: "active" as const, updated: now() }
        if (next !== current) await save(next)
        return next
      })
    },
    update,
    async activity(sessionID, at = now()) {
      await update(sessionID, item => item.rootID !== sessionID || (item.rootActivity !== null && item.rootActivity >= at) ? undefined : { ...item, rootActivity: at })
    },
    async warmth(sessionID) {
      const item = await load(sessionID)
      if (item === undefined) throw new Error(`Missing orchestration participant ${sessionID}`)
      let recoveryError: string | null = null
      try { await recoverActivity(item.rootID) }
      catch (error) { recoveryError = error instanceof Error ? error.message : String(error) }
      const root = await load(item.rootID)
      const lastActivity = root === undefined ? null : root.rootActivity
      const deadline = lastActivity === null ? null : lastActivity + seconds * 1000
      const running = activityOptions.isRunning === undefined ? false : activityOptions.isRunning(item.rootID)
      const expired = deadline === null || (!running && now() >= deadline)
      return { rootID: item.rootID, lastActivity, deadline, running, expired, eligible: item.retained && !expired,
        recoveryPending: recoveryError !== null, recoveryError }
    },
    completeTask: id => update(id, item => item.task === "completed" ? undefined : { ...item, task: "completed" }),
    reopenTask: id => update(id, item => item.task === "active" ? undefined : { ...item, task: "active" }),
    requestPause: id => update(id, item => item.control === "running" ? { ...item, control: "pause-requested" } : undefined),
    markPaused: id => update(id, item => item.control === "paused" ? undefined : { ...item, control: "paused" }),
    resume: id => update(id, item => item.control === "running" ? undefined : { ...item, control: "running" }),
    retain: id => update(id, item => item.retained ? undefined : retainedAgain(item)),
    async release(sessionID, { descendants, reason }) {
      const targets = [sessionID, ...(descendants ? (await store.descendants(sessionID)).map(item => item.sessionID) : [])]
      const released: string[] = []
      for (const id of targets) {
        const before = await load(id)
        if (before === undefined || !before.retained) continue
        await update(id, item => ({ ...item, retained: false, released: { at: now(), reason } }))
        released.push(id)
      }
      return released
    },
  }
  return store
}
