import type { Plugin } from "@opencode/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { SessionContext } from "@opencode/plugin/promise/session"
import * as peers from "@opencode-kit/core/capabilities"
import { HANDOFF_OPENING_PREFIX, isAutomation, isRestartNotice, isWrapUp, withKitMetadata } from "@opencode-kit/core/messages"
import { holdForHandoff } from "@opencode-kit/core/harness-runtime"
import { HandoffCompletion } from "@opencode-kit/orchestration/handoff-rpc"
import * as rpc from "@opencode-kit/compaction/rpc"

type ID = SessionContext["sessionID"]
type Metadata = Parameters<Plugin.Context["session"]["prompt"]>[0]["metadata"]
// Agent-controlled compaction is optional: the provider registered for this location answers, or its RPC when there is none.
const compactionState = (ctx: Plugin.Context, sessionID: string) =>
  peers.compactionProvider(ctx.location.directory) === undefined ? rpc.compactionState(ctx, sessionID) : peers.compactionState(ctx, sessionID)
const inheritCompaction = (ctx: Plugin.Context, previousSessionID: string, sessionID: string) =>
  peers.compactionProvider(ctx.location.directory) === undefined ? rpc.inheritCompaction(ctx, previousSessionID, sessionID) : peers.inheritCompaction(ctx, previousSessionID, sessionID)
export type ContextMessage = { role: string; content: unknown; readonly metadata?: Record<string, unknown> }
export type RecordEntry = { sessionID: string; children: string[]; running: string[]; peakConcurrency: number; successor?: string; note?: string; state: "active" | "completed" | "failed" }
export type Chain = { version: 1; enabled: boolean; remaining: number; used: number; sessions: RecordEntry[] }
export const enabledNote = `Session handoff is enabled by the user. This grants no other permissions. Root orchestrator: proactively use session_handoff to continue long work in a fresh top-level chat before context pressure harms quality. Context checkpoints are informational meters, never hard limits. Maintain handoff notes after each round, including your least-certain autonomous calls. Update the plan and save lasting details in the documentation first. Hand off only once all descendants have finished and no background work remains. Usually send just a sentence or two pointing to the plan or docs; never prescribe or describe the successor's role, scope or orchestration scale. Stop and page the user instead on completion, a documented stop condition, a decision requiring the user, or tool refusal.`
export const prefix = "chain/"
export const stopPrefix = "stop/"
export const successorNote = `This chat was started by a session handoff. Its opening message came from the previous session, not the user, who may not be present. Your permissions come from the plan and the user's recorded approvals. Choose your own orchestration from the documentation and remaining work, independently of how the previous chat operated. ${enabledNote}`
type StopRecord = { version: 1; stopped: boolean; wrapUps: number | null }

export function summary(chain: Chain): string {
  const states = { active: "current", completed: "handed off", failed: "failed" } as const
  return [`Handoff: ${chain.enabled ? "on" : "off"}. Remaining: ${chain.remaining}.`, ...chain.sessions.map((item, index) =>
    `Chat ${index + 1}, ${states[item.state]}: ${item.children.length} subagents, at most ${item.peakConcurrency} at once${item.state === "failed" && item.note !== undefined ? `\nSaved note: ${item.note}` : ""}`)].join("\n")
}

export function errorText(cause: unknown): string {
  if (cause !== null && typeof cause === "object" && "message" in cause && typeof cause.message === "string") return cause.message
  return String(cause)
}

export function parseCommand(argument: string): number | "status" | "off" {
  const value = argument.trim()
  if (value === "" || value === "status") return "status"
  if (value === "off") return "off"
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Use /handoff <positive integer>, /handoff status, or /handoff off.")
  return Number(value)
}

/** How many /done wrap-up requests a model request carries. They are plugin
 * notes rather than prompts, so they never clear the stop gate on their own. */
export function wrapUps(messages: ReadonlyArray<{ role: string; content: unknown }>): number {
  return messages.filter(message => message.role === "user" && isWrapUp(message)).length
}

export function opening(note: string, previous: string): string {
  // Agents copy the footer from their own opening message; drop that copy so
  // the successor sees the outgoing session ID once.
  const id = previous.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const body = note.replace(new RegExp(`\\s*Previous session(?: ID)?:\\s*${id}\\.?\\s*$`), "")
  if (body.trim() === "" || note.length > 4000) throw new Error("Supply a short nonempty handoff note (at most 4,000 characters).")
  return `${HANDOFF_OPENING_PREFIX}\n\n${body}\n\nPrevious session ID: ${previous}`
}

/** Whether this chat can set the chain's allowance: only the latest one, and not after it has handed off. */
function holdsChain(chain: Chain, id: string): boolean {
  const current = chain.sessions.at(-1)!
  return current.sessionID === id && (current.state === "active" || (current.state === "failed" && current.successor === undefined))
}

// All instances in this server serialize chain transitions. Durable records
// survive reload; no counts or telemetry are inserted into agent context.
const key = Symbol.for("local.session-handoff.lock")
const global = globalThis as Record<symbol, Promise<void> | undefined>
export async function locked<T>(work: () => Promise<T>): Promise<T> {
  const previous = global[key]
  const task = (async () => { if (previous !== undefined) await previous; return work() })()
  global[key] = task.then(() => {}, () => {})
  return task
}

function readStop(value: unknown): StopRecord | undefined {
  if (value === undefined) return undefined
  const record = value as Partial<StopRecord> | null
  if (record === null || typeof record !== "object" || record.version !== 1 || typeof record.stopped !== "boolean" ||
    (record.wrapUps !== null && (typeof record.wrapUps !== "number" || !Number.isSafeInteger(record.wrapUps) || record.wrapUps < 0)))
    throw new Error("Invalid handoff stop record")
  return record as StopRecord
}

function isRestartOnlyWake(messages: readonly ContextMessage[]): boolean {
  const lastAssistant = messages.findLastIndex(message => message.role === "assistant")
  const tail = messages.slice(lastAssistant + 1).filter(message => message.role === "user")
  if (!tail.some(isRestartNotice)) return false
  return tail.every(message => isRestartNotice(message) || message.metadata?.source === "subagent" || message.metadata?.source === "claude-recovery" || isAutomation(message))
}

export function service(ctx: Plugin.Context, notify: (event: { previousSessionID: string; sessionID: string }) => Promise<void>) {
  // Cached view of durable `stop/<sessionID>` records (`null` = checked, absent).
  const stopCache = new Map<string, StopRecord | null>()
  const promptVersions = new Map<string, number>()
  const roots = new Map<string, string>()
  async function historyWrapUps(id: string): Promise<number | null> {
    if (typeof ctx.session.context !== "function") return null
    try {
      const history = await ctx.session.context({ sessionID: id as ID })
      return history.filter(entry => entry.type === "synthetic" && isWrapUp(entry)).length
    } catch { return null }
  }
  async function find(id: string): Promise<{ key: string; chain: Chain } | undefined> {
    const key = await ctx.storage.get(`member/${id}`)
    if (key === undefined) return undefined
    if (typeof key !== "string") throw new Error("Invalid handoff membership record")
    const chain = await ctx.storage.get(key) as Chain | undefined
    if (chain === undefined) throw new Error("Missing handoff chain record")
    return { key, chain }
  }
  async function command(id: string, argument: string) {
    const action = parseCommand(argument)
    if (action === "status") {
      const found = await find(id)
      return found === undefined ? "Handoff is off." : summary(found.chain)
    }
    return locked(async () => {
      const session = await ctx.session.get({ sessionID: id as ID })
      if (session.parentID !== undefined) throw new Error("Handoffs are available only in top-level chats.")
      let found = await find(id)
      if (action === "off") {
        if (found === undefined) return "Handoff is off."
        found.chain.enabled = false
      } else {
        if (found === undefined) found = { key: `${prefix}${id}`, chain: { version: 1, enabled: true, remaining: action, used: 0, sessions: [{ sessionID: id, children: [], running: [], peakConcurrency: 0, state: "active" }] } }
        const current = found.chain.sessions.at(-1)!
        if (!holdsChain(found.chain, id)) throw new Error("Enable handoffs in the current successor chat.")
        current.state = "active"
        found.chain.enabled = true
        found.chain.remaining = action
      }
      await ctx.storage.set(found.key, found.chain)
      await ctx.storage.set(`member/${id}`, found.key)
      const current = found.chain.sessions.at(-1)!
      await ctx.session.instructions.entry.put({ sessionID: current.sessionID as ID, key: "session-handoff", value: found.chain.enabled ? enabledNote : "Session handoff is disabled by the user." })
      return found.chain.enabled ? `Handoff enabled: ${found.chain.remaining} further handoffs allowed.` : "Handoff stopped."
    })
  }
  /** What the command's form shows: the status without its history, and whether this chat can change the allowance. */
  async function overview(id: string): Promise<{ configurable: boolean; enabled: boolean; text: string }> {
    const session = await ctx.session.get({ sessionID: id as ID })
    const found = await find(id)
    if (found === undefined) return { configurable: session.parentID === undefined, enabled: false, text: "Handoff is off." }
    return {
      configurable: session.parentID === undefined && holdsChain(found.chain, id),
      enabled: found.chain.enabled,
      text: summary({ ...found.chain, sessions: [] }),
    }
  }
  /** Verify before anything irreversible that a loaded compaction plugin can be read; degrades when absent. */
  async function verifyCompactionReadable(id: string): Promise<void> {
    try { await compactionState(ctx, id) }
    catch (error) { throw new Error(`Nothing was handed off: this chat's compaction setting, which its successor inherits, could not be read. Try again. ${errorText(error)}`) }
  }
  async function transfer(id: string, note: string, context: ToolContext) {
    const text = opening(note, id)
    const promptVersion = promptVersions.get(id)
    return locked(async () => {
      const found = await find(id)
      if (found === undefined || !found.chain.enabled) throw new Error("Handoff is not enabled. End normally and ask the user if another chat is needed.")
      const chain = found.chain
      if (chain.remaining === 0) throw new Error("No further handoff is authorized. End normally and page the user.")
      const current = chain.sessions.at(-1)!
      if (current.sessionID !== id || current.state !== "active") throw new Error("This chat has already handed off or needs user recovery. No new chat was created.")
      const session = await ctx.session.get({ sessionID: id as ID })
      if (session.parentID !== undefined) throw new Error("Only top-level sessions may hand off.")
      await verifyCompactionReadable(id)
      const harness = holdForHandoff(id)
      try {
        // Invoke the actual registered guard, preserving caller identity and its
        // fail-closed checks for descendants, reports, shells and background jobs.
        await ctx.rpc(HandoffCompletion).complete({ sessionID: context.sessionID })
        // The stop gate below holds OpenCode's next step, not an external harness whose turn is still open.
        try {
          await harness.settle(context.signal)
        } catch (error) {
          throw new Error(`Handoff refused: the completion guard already completed this chat's task record, and no new chat was created. ${errorText(error)}`)
        }
      } finally { harness.release() }
      current.state = "completed"
      current.note = note
      await ctx.storage.set(found.key, chain)
      try {
        const title = session.title === undefined ? "Continued chat" : `${session.title.replace(/(?: \(continued\))+$/, "")} (continued)`
        const successor = await ctx.session.create({ agent: session.agent, model: session.model, title, location: session.location })
        current.successor = successor.id
        chain.remaining -= 1
        chain.used += 1
        chain.sessions.push({ sessionID: successor.id, children: [], running: [], peakConcurrency: 0, state: "active" })
        await ctx.storage.set(found.key, chain)
        await ctx.storage.set(`member/${successor.id}`, found.key)
        await ctx.session.instructions.entry.put({ sessionID: successor.id, key: "session-handoff", value: successorNote })
        await inheritCompaction(ctx, id, successor.id)
        await ctx.session.prompt({ sessionID: successor.id, text, metadata: withKitMetadata(undefined, { kind: "handoff-opening" }) as Metadata })
        const baseline = await historyWrapUps(id)
        const stopRecord: StopRecord = promptVersions.get(id) === promptVersion
          ? { version: 1, stopped: true, wrapUps: baseline }
          : { version: 1, stopped: false, wrapUps: null }
        stopCache.set(id, stopRecord)
        await ctx.storage.set(`${stopPrefix}${id}`, stopRecord)
        try { await notify({ previousSessionID: id, sessionID: successor.id }) }
        catch { console.warn(`Handoff successor ${successor.id} started, but its Desktop notification failed.`) }
        return `Handoff sent to ${successor.id}. This session is complete.`
      } catch (error) {
        current.state = "failed"
        chain.enabled = false
        await ctx.storage.set(found.key, chain)
        throw new Error(`Handoff stopped after completion; inspect /handoff status before recovery. ${errorText(error)}`)
      }
    })
  }
  async function observe(id: string, running: boolean) {
    let root = roots.get(id)
    if (root === undefined) {
      const path: string[] = []
      let current = id
      for (;;) {
        const known = roots.get(current)
        if (known !== undefined) { root = known; break }
        path.push(current)
        const session = await ctx.session.get({ sessionID: current as ID })
        if (session.parentID === undefined) { root = current; break }
        current = session.parentID
      }
      for (const sessionID of path) roots.set(sessionID, root)
    }
    if (root === id || await ctx.storage.get(`member/${root}`) === undefined) return
    await locked(async () => {
      const found = await find(root)
      if (found === undefined) return
      const record = found.chain.sessions.find(item => item.sessionID === root)!
      if (!record.children.includes(id)) record.children.push(id)
      record.running = record.running.filter(child => child !== id)
      if (running) record.running.push(id)
      record.peakConcurrency = Math.max(record.peakConcurrency, record.running.length)
      await ctx.storage.set(found.key, found.chain)
    })
  }
  async function prompted(id: string) {
    const version = promptVersions.get(id)
    promptVersions.set(id, version === undefined ? 1 : version + 1)
    const cached = stopCache.get(id)
    const cleared: StopRecord = { version: 1, stopped: false, wrapUps: null }
    if (cached?.stopped === true) stopCache.set(id, cleared)
    const existing = cached !== undefined ? cached : readStop(await ctx.storage.get(`${stopPrefix}${id}`)) ?? null
    if (existing?.stopped === true) {
      stopCache.set(id, cleared)
      await ctx.storage.set(`${stopPrefix}${id}`, cleared)
      return
    }
    // Only record `stopped: false` for a completed predecessor (never for an
    // active successor, so a later crash before writing `stopped: true` still
    // falls back to the durable chain record).
    if (existing === null) {
      const found = await find(id)
      if (found?.chain.sessions.some(item => item.sessionID === id && item.state === "completed")) {
        stopCache.set(id, cleared)
        await ctx.storage.set(`${stopPrefix}${id}`, cleared)
        return
      }
    }
    if (cached === undefined) stopCache.set(id, existing)
  }
  async function shouldStop(id: string, messages: readonly ContextMessage[]): Promise<boolean> {
    const requests = wrapUps(messages)
    let record = stopCache.get(id)
    if (record === undefined) {
      record = readStop(await ctx.storage.get(`${stopPrefix}${id}`)) ?? null
      stopCache.set(id, record)
    }
    if (record !== null) {
      if (!record.stopped) return false
      // The first held request records the wrap-up baseline when history was
      // unavailable at transfer time; a /done arriving later runs normally.
      if (record.wrapUps === null) {
        const updated: StopRecord = { version: 1, stopped: true, wrapUps: requests }
        stopCache.set(id, updated)
        await ctx.storage.set(`${stopPrefix}${id}`, updated)
        return true
      }
      if (requests <= record.wrapUps) return true
      const cleared: StopRecord = { version: 1, stopped: false, wrapUps: null }
      stopCache.set(id, cleared)
      await ctx.storage.set(`${stopPrefix}${id}`, cleared)
      return false
    }
    // No durable stop record (for example, a chat handed off before stop records
    // existed, or a crash before writing stop/<id>): never let a service restart
    // revive a completed handoff predecessor.
    if (!isRestartOnlyWake(messages)) return false
    const found = await find(id)
    if (found === undefined) return false
    return found.chain.sessions.some(item => item.sessionID === id && item.state === "completed")
  }
  async function isHandedOff(id: string): Promise<boolean> {
    if (stopCache.get(id)?.stopped === false) return false
    const stored = readStop(await ctx.storage.get(`${stopPrefix}${id}`))
    if (stored !== undefined) return stored.stopped
    const found = await find(id)
    if (found === undefined) return false
    return found.chain.sessions.some(item => item.sessionID === id && item.state === "completed")
  }
  return { find, command, overview, transfer, observe, prompted, shouldStop, isHandedOff }
}
