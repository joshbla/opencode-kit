import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import * as peers from "@opencode-kit/core/capabilities"
import { isMaintenanceRequest } from "@opencode-kit/core/messages"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { createMessageID, latestTokens, type MessageID } from "@opencode-kit/core/runtime"
import { advisoryAt, interval, milestoneNote, reminder, share, targetPercent } from "./context-checkpoint-core.ts"
import { parentNotifier } from "./checkpoint-parent.ts"
import { checkpointAdvice, stages } from "./agent-compaction/advice.ts"
import * as rpc from "./agent-compaction/rpc.ts"

export { interval, milestoneNote, reminder, threshold } from "./context-checkpoint-core.ts"
export { contextTokens, latestTokens } from "@opencode-kit/core/runtime"
export const CHECKPOINT_PREFIX = "checkpoint/"
export const INCLUDED_CHILDREN: ReadonlySet<string> = new Set()
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type SessionID = SessionContext["sessionID"]
export type Note = { id: string; milestone: number; text: string; description: string }
// `announced` is the highest milestone whose note is saved in the history;
// `pending` is the note waiting for the next step boundary. `compaction` is the
// latest completed compaction already taken into account, and `stage` how urgent
// the latest compaction note was (an index into `stages`), saved or pending.
export type Checkpoint = { version: 4; child: boolean; announced: number; pending: Note | null; compaction?: string; stage?: number }
/** Label of notes created before labels stated the context size. */
const legacyDescription = "Context checkpoint"
/** The size of the single note version 1 and 2 records held. */
const legacyMilestone = 250_000
// Location instances share native plugin storage. Serialize read/check/write
// sequences for a session across overlapping hooks and parallel tool calls.
const writes = new Map<string, Promise<void>>()

export function includedChildrenOf(options: unknown): ReadonlySet<string> {
  if (options === undefined || options === null) return INCLUDED_CHILDREN
  if (typeof options !== "object" || Array.isArray(options)) throw new Error("Invalid context checkpoint options")
  const config = options as Record<string, unknown>
  if (!("agents" in config) || config.agents === undefined) return INCLUDED_CHILDREN
  if (!Array.isArray(config.agents) || !config.agents.every(item => typeof item === "string" && item.trim() !== "")) {
    throw new Error("Invalid context checkpoint agents option")
  }
  return new Set(config.agents)
}

export function parentNotificationEnabled(options: unknown): boolean {
  if (options === undefined || options === null) return false
  if (typeof options !== "object" || Array.isArray(options)) throw new Error("Invalid context checkpoint options")
  const config = options as Record<string, unknown>
  if ("notifyParent" in config && config.notifyParent !== undefined) {
    if (typeof config.notifyParent !== "boolean") throw new Error("Invalid context checkpoint notifyParent option")
    return config.notifyParent
  }
  if ("server" in config && config.server !== undefined) {
    // Compatibility bridge for legacy configs that still pass a server option.
    if (config.server === null || typeof config.server !== "object" || Array.isArray(config.server)) {
      throw new Error("Invalid context checkpoint server option")
    }
    const registrationFile = (config.server as Record<string, unknown>).registrationFile
    if (typeof registrationFile !== "string" || registrationFile.trim() === "") {
      throw new Error("Invalid context checkpoint server.registrationFile option")
    }
    return true
  }
  return false
}

function milestone(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value % interval === 0
}

export function checkpoint(value: unknown): Checkpoint | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== "object") throw new Error("Invalid context checkpoint state")
  const item = value as { version?: unknown; [key: string]: unknown }
  // Versions 1 and 2 held only the 250,000-token note. A delivered one was
  // already seen; a pending one is carried forward as that milestone's note.
  if (item.version === 1) {
    if (typeof item.text !== "string" || typeof item.delivered !== "boolean" || typeof item.child !== "boolean")
      throw new Error("Invalid context checkpoint state")
    return item.delivered ? { version: 4, child: item.child, announced: legacyMilestone, pending: null }
      : { version: 4, child: item.child, announced: 0, pending: { id: createMessageID(), milestone: legacyMilestone, text: item.text, description: legacyDescription } }
  }
  if (item.version === 2) {
    if (typeof item.id !== "string" || typeof item.text !== "string" || typeof item.child !== "boolean" || typeof item.admitted !== "boolean")
      throw new Error("Invalid context checkpoint state")
    return item.admitted ? { version: 4, child: item.child, announced: legacyMilestone, pending: null }
      : { version: 4, child: item.child, announced: 0, pending: { id: item.id, milestone: legacyMilestone, text: item.text, description: legacyDescription } }
  }
  const pending = item.pending as { id?: unknown; milestone?: unknown; text?: unknown; description?: unknown } | null | undefined
  if ((item.version !== 3 && item.version !== 4) || typeof item.child !== "boolean" || !milestone(item.announced) || (pending !== null &&
    (typeof pending !== "object" || typeof pending.id !== "string" || typeof pending.text !== "string" ||
      (item.version === 4 && typeof pending.description !== "string") ||
      !milestone(pending.milestone) || pending.milestone < item.announced ||
      // Only a compaction note can come between milestones.
      (pending.milestone === item.announced && item.stage === undefined))) ||
    (item.stage !== undefined && (typeof item.stage !== "number" || stages[item.stage] === undefined))) throw new Error("Invalid context checkpoint state")
  if (item.version === 4) return item as Checkpoint
  // Version 3 notes predate size labels and keep the label they were created with.
  const state = item as unknown as Omit<Checkpoint, "version" | "pending"> & { pending: Omit<Note, "description"> | null }
  return { version: 4, child: state.child, announced: state.announced,
    pending: state.pending === null ? null : { ...state.pending, description: legacyDescription } }
}

/** The label Desktop shows for the note; the note text itself stays collapsed. */
export function description(tokens: number, limit: number | undefined): string {
  const target = targetPercent(tokens, limit)
  return `Context checkpoint · ${Math.round(tokens / 1000)}k tokens${target === undefined ? "" : ` · ${target}% of typical · ${share(tokens, limit)}% of window`}`
}

function reached(state: Checkpoint | undefined): number {
  if (state === undefined) return 0
  return state.pending === null ? state.announced : state.pending.milestone
}

function latestCompaction(messages: History): string | undefined {
  return messages.findLast(message => message.type === "compaction" && message.status === "completed")?.id
}

// Agent-controlled compaction is optional. The provider registered for this location answers; without one its RPC does, and with neither the
// chat has no compaction setting and gets the ordinary notes.
const compactionState = (ctx: Plugin.Context, sessionID: string) =>
  peers.compactionProvider(ctx.location.directory) === undefined ? rpc.compactionState(ctx, sessionID) : peers.compactionState(ctx, sessionID)
const compactOverdue = (ctx: Plugin.Context, sessionID: string, messageID: string) =>
  peers.compactionProvider(ctx.location.directory) === undefined ? rpc.compactOverdue(ctx, sessionID, messageID) : peers.compactOverdue(ctx, sessionID, messageID)
const compactionAdvice = async (input: peers.CheckpointAdviceInput) =>
  peers.compactionProvider(input.ctx.location.directory) === undefined ? checkpointAdvice(input) : peers.checkpointAdvice(input)

async function serialized(key: string, action: () => Promise<void>) {
  const previous = writes.get(key)
  const run = (async () => {
    if (previous !== undefined) await previous.catch(() => {})
    await action()
  })()
  writes.set(key, run)
  try { await run } finally { if (writes.get(key) === run) writes.delete(key) }
}

export function createCheckpointPlugin(): Plugin.Plugin {
  return {
    id: "local.context-checkpoint",
    async setup(ctx) {
      const warned = new Set<string>()
      const includedChildren = includedChildrenOf(ctx.options)
      const notifyParent = parentNotificationEnabled(ctx.options) ? parentNotifier(ctx) : undefined
      async function guarded(sessionID: string, action: (key: string) => Promise<void>) {
        const key = `${CHECKPOINT_PREFIX}${sessionID}`
        try {
          await serialized(key, () => action(key))
        } catch {
          // Do not leak transcript/provider failures into logs or stop the work.
          if (warned.has(sessionID)) return
          warned.add(sessionID)
          console.warn(`Context checkpoint unavailable for ${sessionID}; work continues.`)
        }
      }

      // Saved notes are delivered at the next native step boundary. Saving one
      // only when that boundary is already certain (after a tool call, or with a
      // new prompt) keeps the note from starting an extra model turn. Native
      // admission is idempotent per message ID, so a retry never duplicates it.
      async function save(sessionID: SessionID, key: string, state: Checkpoint, note: Note) {
        await ctx.session.synthetic({ sessionID, id: note.id as MessageID,
          text: note.text, description: note.description, resume: false })
        await ctx.storage.set(key, { ...state, announced: note.milestone, pending: null })
      }

      // Converted older records are written back so their note ID stays stable.
      async function load(key: string) {
        const stored = await ctx.storage.get(key)
        const state = checkpoint(stored)
        if (state !== undefined && (stored as { version: unknown }).version !== state.version) await ctx.storage.set(key, state)
        return state
      }

      async function included(sessionID: SessionID, state: Checkpoint, agent: string | undefined) {
        if (!state.child) return true
        if (agent !== undefined) return includedChildren.has(agent)
        const session = await ctx.session.get({ sessionID })
        return session.agent !== undefined && includedChildren.has(session.agent)
      }

      // `messageID` is the message whose tool call just finished; a prompt has none.
      async function deliver(sessionID: SessionID, agent: string | undefined, messageID?: string) {
        await guarded(sessionID, async key => {
          const state = await load(key)
          if (state === undefined || state.pending === null || !(await included(sessionID, state, agent))) return
          // A sub-agent whose compaction is long overdue is compacted for it, which only a tool call makes safe: another step
          // follows, so the compaction cannot displace the report. Until then the note waits too.
          if (state.child && state.stage === stages.indexOf("critical")) {
            if (messageID === undefined) return
            if (await compactOverdue(ctx, sessionID, messageID)) {
              await ctx.storage.set(key, { ...state, announced: state.pending.milestone, pending: null })
              return
            }
          }
          await save(sessionID, key, state, state.pending)
        })
      }

      // Each newly reached multiple of the interval gets one note; a jump past
      // several milestones, or a new milestone before a pending note is saved,
      // leaves a single note for the highest. The first note at or above the
      // advisory size is the longer handoff advisory. With agent-controlled
      // compaction on, reaching a more urgent stage also gets a note at once.
      await ctx.session.hook("context", event => guarded(event.sessionID, async key => {
        const { compaction: capability } = providerCapabilities(event.model.providerID)
        if (capability.suppressCheckpoints) return // Harness usage is a whole task, not one context window.
        let state = await load(key)
        const session = await ctx.session.get({ sessionID: event.sessionID })
        const child = session.parentID !== undefined
        if (child && !includedChildren.has(event.agent)) return
        const history = await ctx.session.context({ sessionID: event.sessionID })
        const setting = await compactionState(ctx, event.sessionID)
        // A compacted chat (OpenCode or Antigravity) starts a new cycle of notes, whoever compacted it.
        const enabled = setting !== undefined && setting.enabled ? setting : undefined
        const compaction = child && enabled === undefined ? undefined : (setting?.latest ?? latestCompaction(history))
        const changed = state?.compaction !== compaction
        if (changed) {
          state = { ...(state === undefined ? { version: 4, child, announced: 0, pending: null } : state), compaction, ...(child && enabled === undefined ? {} : { announced: 0, pending: null }),
            ...(enabled === undefined && state?.stage === undefined ? {} : { stage: 0 }) }
          await ctx.storage.set(key, state)
        }
        const compactedChild = child && enabled !== undefined && enabled.used > 0
        if (compactedChild && notifyParent !== undefined && !isMaintenanceRequest(event.messages))
          await notifyParent(event.sessionID, session.parentID as SessionID, event.agent, "compacted")
        // After a compaction inside Antigravity, the latest reply in the history can still show the size before it.
        if (changed && setting?.latest !== undefined) return
        const tokens = latestTokens(history)
        if (tokens === undefined) return
        const current = Math.floor(tokens / interval) * interval
        // Compaction advice replaces the handoff advisory, so the two never disagree. The parent hears of a compaction instead.
        const controlled = capability.mode === "self" ? undefined : enabled
        const notifying = child && notifyParent !== undefined && controlled === undefined
        if (current <= reached(state) && !notifying && controlled === undefined) return
        let model: Awaited<ReturnType<typeof ctx.model.list>>["data"][number] | undefined
        try {
          const models = await ctx.model.list()
          model = models.data.find(item => item.providerID === event.model.providerID && item.id === event.model.id)
        } catch { /* Capacity is optional; usage is never guessed. */ }
        const limit = model?.limit.context
        const due = advisoryAt(tokens, limit)
        if (notifying && tokens >= due && !isMaintenanceRequest(event.messages))
          await notifyParent!(event.sessionID, session.parentID as SessionID, event.agent, tokens)
        const announced = state === undefined ? 0 : state.announced
        if (controlled !== undefined) {
          const advice = await compactionAdvice({ ctx, sessionID: event.sessionID, tokens, state: controlled, model, harness: capability.mode === "harness" })
          if (advice === undefined) return
          const noted = state === undefined || state.stage === undefined ? 0 : state.stage
          if (current <= reached(state) && advice.stage <= noted) return
          await ctx.storage.set(key, { version: 4, child, announced, ...(compaction === undefined ? {} : { compaction }), stage: advice.stage,
            pending: { id: createMessageID(), milestone: Math.max(current, announced), text: advice.text, description: advice.description } } satisfies Checkpoint)
          return
        }
        if (current <= reached(state)) return
        const audience = child ? "subagent" : "conversation"
        const text = current >= due && announced < due ? reminder(tokens, limit, audience) : milestoneNote(tokens, limit, audience)
        await ctx.storage.set(key, { version: 4, child, announced, ...(compaction === undefined ? {} : { compaction }),
          pending: { id: createMessageID(), milestone: current, text, description: description(tokens, limit) } } satisfies Checkpoint)
      }))
      await ctx.tool.hook("execute.after", event => deliver(event.sessionID, event.agent, event.messageID))
      await ctx.session.hook("prompt", event => event.delivery === "steer" ? deliver(event.sessionID, undefined) : undefined)
      // A sub-agent can be compacted during its last step, with no further request to tell the parent at.
      if (notifyParent !== undefined) await ctx.session.hook("experimental.idle", event => guarded(event.sessionID, async () => {
        const { parentID, agent } = await ctx.session.get({ sessionID: event.sessionID })
        if (parentID === undefined || agent === undefined || !includedChildren.has(agent)) return
        const setting = await compactionState(ctx, event.sessionID)
        if (setting?.enabled === true && setting.used > 0) await notifyParent(event.sessionID, parentID as SessionID, agent, "compacted")
      }))
      // A note not yet saved describes context that compaction is about to
      // replace. Drop it; saved milestones stay announced.
      await ctx.session.hook("compaction", event => guarded(event.sessionID, async key => {
        const state = await load(key)
        if (state !== undefined && state.pending !== null) await ctx.storage.set(key, { ...state, pending: null, ...(state.stage === undefined ? {} : { stage: 0 }) })
      }))
    },
  }
}
