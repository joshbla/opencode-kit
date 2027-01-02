import { randomUUID } from "node:crypto"
import { chmod, lstat, mkdir, open, rm } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction, SessionContext, SessionStep } from "@opencode/plugin/promise/session"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { registerCompactionProvider } from "@opencode-kit/core/capabilities"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { contextTokens, createMessageID, latestTokens } from "@opencode-kit/core/runtime"
import { INCLUDED_CHILDREN } from "../context-checkpoint.ts"
import {
  compactHarnessLive,
  compactHarnessNow,
  requestHarnessCompaction,
  type HarnessCompactionEvent,
} from "@opencode-kit/core/harness-runtime"
import { checkpointAdvice, pointText } from "./advice.ts"
import {
  cancelIdleIntent,
  consumeAbandonedInboxID,
  type IdleEntry,
  type IdleIntent,
  idleState,
  isColdCacheGenerate,
  isProviderSuspended,
  recordAbandonedInboxID,
  sweepIdleIntents,
} from "./idle.ts"
import { compactionPoint } from "./point.ts"
import { type CompactionState, instructionKey } from "./rpc.ts"
import {
  changedFiles,
  format,
  geminiRecord,
  type History,
  incompleteSections,
  manualPrompt,
  quoting,
  record,
  retryManualPrompt,
  sections,
  type Span,
  spanSize,
  stamp,
  transcript,
  type UserMessage,
  userMessages,
} from "./summary.ts"

type ID = SessionContext["sessionID"]
const modeOf = (providerID: string) => providerCapabilities(providerID).compaction.mode
/** The agent's summary, waiting for the compaction it asked for. Null when the plugin asked for it, and writes the summary then. */
type Request = { messageID: string; summary: string | null; covers: string }
/**
 * What a compaction is about to hide, saved before it runs and counted only once it has completed. `checkpointID` is the
 * entry OpenCode opened for it, which keeps its ID when it completes or fails. `mark` is stored on the checkpoint that uses
 * the requested summary.
 */
type Capture = Omit<Span, "id"> & { messages: UserMessage[]; checkpointID: string; mark: string | null }
/** A note for the agent, kept until it is seen in the chat's history. The record is `id`'d by its checkpoint or span. */
type Note = { id: string; kind: "record" | "gemini-record" | "gemini-auto" | "failed" | "gemini-failed" | "unsaved" }
/** `cycle` is the allowance each handoff successor starts with. `child` marks a sub-agent, which has one compaction and no setting. */
export type Chat = {
  version: 1
  enabled: boolean
  cycle: number
  remaining: number
  spans: Span[]
  request: Request | null
  capture: Capture | null
  notes: Note[]
  instructionMode?: "native" | "gemini"
  child?: true
  /** The chat's own choice about idle compaction. Without one it follows the plugin's `idle` option. */
  idle?: boolean
}
/** `files` holds only what was recorded before each compaction kept its own list. */
type Kept = { messages: UserMessage[]; files: string[] }

export type StatusRecord = {
  enabled: boolean
  idleEnabled: boolean
  used: number
  remaining: number
  cycle: number
  child: boolean
  over: number
  pointText: string
  spans: Array<{
    at: number
    when: string
    tokens: number | null
    tokensAfter: number | null
    by: Span["by"]
    over: boolean
    covers: string
  }>
}

export const chatKey = (id: string) => `chat/${id}`
export const keptKey = (id: string) => `kept/${id}`

/** Where the count stands as an instruction is written. It is not rewritten as compactions happen, which would change earlier
 * content; the records and size notes carry the count from there. */
const allowed = (remaining: number) => remaining === 0
  ? "This chat had no compactions left when this instruction was given."
  : `The user allows ${remaining} ${remaining === 1 ? "compaction" : "compactions"} in this chat, counted from this instruction. Every compaction record you get after it says how many are left; without one, all of them are.`

export const enabledNote = (remaining: number) => `Agent-controlled compaction is enabled by the user for this chat, so a long effort can continue here instead of in a new chat. You decide when: nothing compacts automatically. The context-size notes give a heads-up first, when any natural break is a good moment to compact, and then tell you to compact now.

${allowed(remaining)}

While compactions remain, compacting here takes precedence over handing off: a standing instruction to hand off proactively, or before context grows large, applies to this chat only once its compactions are used up. You may still hand off earlier when a fresh chat would clearly serve the work better.

To compact, bring the project's documents up to date, then call session_compact({ covers, summary }) through Code Mode, with nothing else running in that response. Put the whole summary in the summary argument; do not write it as message text. ${quoting} ${format}

The chat is compacted before your next step and you then carry on with the task. Sub-agents and background jobs keep running and still report here. Afterwards you get a record of every compaction so far, how many remain before a handoff, all the user's messages, the files changed, and transcripts of the original messages to search.`

export const geminiEnabledNote = (remaining: number) => `Agent-controlled compaction is enabled by the user for this chat, so a long effort can continue here instead of in a new chat. You decide when: the context-size notes give a heads-up first, when any natural break is a good moment to compact, and then tell you to compact now. Compact before Antigravity's own automatic compaction near 510,000 tokens; an automatic compaction still uses one of your compactions without your focus.

${allowed(remaining)}

While compactions remain, compacting here takes precedence over handing off: a standing instruction to hand off proactively, or before context grows large, applies to this chat only once its compactions are used up. You may still hand off earlier when a fresh chat would clearly serve the work better.

To compact, bring the project's documents up to date, then call session_compact({ covers }) through Code Mode, with nothing else running in that response. covers is one line naming the work being compacted. Do not write a summary: Antigravity writes it itself, and keeps the user's messages and the paths of its conversation logs beside it.

Antigravity compacts this chat right after that call and you then carry on with the task. Sub-agents and background jobs keep running and still report here. Afterwards you get a short note with every compaction so far and how many remain before a handoff.`

export const disabledNote = "Agent-controlled compaction is disabled by the user."

// Antigravity reads the text after `/compact` both as the summary's focus and as what to do next. Without any, it stops
// silently after compacting.
const idleFocus = "Keep everything the work still needs. Afterwards only say in one sentence where the work stands. Do not use tools or continue the task; wait for the user."
const agentFocus = (covers: string) => `Keep everything the work still needs. What is being compacted: ${covers}. Afterwards carry on with the task from your next steps.`
const overdueCovers = "everything until then, compacted automatically"
const userCovers = "compacted by the user"
const idleCovers = "compacted automatically while idle"

/** The user's own `/compact`, or an idle compaction, has no summary to use. Nothing is compacted, which is better than a different summary than promised. */
export class ManualCompactionError extends Error {}

export function parseCommand(argument: string): number | "status" | "off" | "idle on" | "idle off" {
  const value = argument.trim()
  if (value === "" || value === "status") return "status"
  if (value === "off") return "off"
  const idle = /^idle\s+(on|off)$/.exec(value)
  if (idle !== null) return idle[1] === "on" ? "idle on" : "idle off"
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Use /compaction <positive integer>, /compaction status, /compaction idle on, /compaction idle off, or /compaction off.")
  return Number(value)
}

export function errorText(cause: unknown): string {
  if (cause !== null && typeof cause === "object" && "message" in cause && typeof cause.message === "string") return cause.message
  return String(cause)
}

export function transcriptDirectory(options: Readonly<Record<string, unknown>>): string {
  const value = options.transcripts
  if (typeof value !== "string" || !isAbsolute(value)) throw new Error("Agent compaction needs an absolute transcripts directory")
  return value
}

/** Records from before `cost` was kept hold only compactions by the agent, which used one each, and by the user. */
const spanCost = (span: Span): number => span.cost === undefined ? (span.by === "agent" ? 1 : 0) : span.cost
const refundOf = (dropped: readonly Span[]) => dropped.reduce((sum, span) => sum + (span.refunded === true ? 0 : spanCost(span)), 0)
/** Antigravity's compactions after the allowance was used up. */
const overAllowance = (chat: Chat) => chat.spans.filter(span => span.over === true).length
const used = (chat: Chat) => chat.spans.reduce((sum, span) => sum + spanCost(span), 0)

function byText({ by, source, over }: Span): string {
  if (by === "agent") return "the agent"
  if (by === "auto") return source === "antigravity" ? `Antigravity automatically${over === true ? ", over the allowance" : ""}` : "the plugin automatically"
  if (by === "idle") return "the plugin while idle"
  return "you"
}

export function status(chat: Chat): string {
  const head = chat.child === true
    ? `This sub-agent has used ${used(chat)} of the one compaction it gets.`
    : chat.enabled
    ? `Compaction is on. The agent has compacted this chat ${used(chat)} of ${used(chat) + chat.remaining} times; ${chat.remaining === 0 ? "it hands off next" : `${chat.remaining} left before a handoff`}. A chat it hands off to starts with ${chat.cycle}.`
    : "Compaction is off."
  const over = overAllowance(chat)
  return [over === 0 ? head : `${head} Over the allowance: ${over} automatic compaction${over === 1 ? "" : "s"}.`, ...chat.spans.map((span, index) => `${index + 1}. ${stamp(span.at)}, by ${byText(span)}${spanSize(span)}: ${span.covers}`)].join("\n")
}

// Plugin instances for several folders share one server and its storage.
const key = Symbol.for("local.agent-compaction.locks")
const registry = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>
if (registry[key] === undefined) registry[key] = new Map()
const locks = registry[key]
async function locked<T>(id: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(id)
  const task = (async () => { if (previous !== undefined) await previous; return work() })()
  const settled = task.then(() => {}, () => {})
  locks.set(id, settled)
  try { return await task } finally { if (locks.get(id) === settled) locks.delete(id) }
}

// Tracks in-flight Gemini (harness) idle compactions across reloads so `stepping()` waits for `addHarness()` before reading `known`.
const pendingGeminiIdleKey = Symbol.for("local.agent-compaction.pending-gemini-idle")
const pendingGeminiIdleRegistry = globalThis as Record<symbol, Map<string, Promise<void>> | undefined>
if (pendingGeminiIdleRegistry[pendingGeminiIdleKey] === undefined) pendingGeminiIdleRegistry[pendingGeminiIdleKey] = new Map()
const pendingGeminiIdle = pendingGeminiIdleRegistry[pendingGeminiIdleKey]

// Whether a chat has a record. Every write goes through this server, so a chat that never opted in costs one storage
// read per server run instead of one per step.
const knownKey = Symbol.for("local.agent-compaction.known")
const knownRegistry = globalThis as Record<symbol, Map<string, boolean> | undefined>
if (knownRegistry[knownKey] === undefined) knownRegistry[knownKey] = new Map()
export const known = knownRegistry[knownKey]
/** Chats seen to have no parent, which never changes. They are not looked up again. */
const topLevel = new Set<string>()

const latestCheckpoint = (history: History) => history.findLast(message => message.type === "compaction" && message.status === "completed")
const noteKey = "agentCompactionNote"
const MAX_FORK_HOPS = 16

function emptyChat(): Chat {
  return { version: 1, enabled: false, cycle: 0, remaining: 0, spans: [], request: null, capture: null, notes: [] }
}

/** Slices `history` to entries strictly before a staged revert, if one is active. */
function effectiveHistory(history: History, revertMessageID: string | undefined): History {
  if (revertMessageID === undefined) return history
  const index = history.findIndex(entry => entry.id === revertMessageID)
  return index === -1 ? [] : history.slice(0, index)
}

/** The history's entry for the captured compaction. A rewind to before the compaction removes it. */
const captured = (capture: Capture, history: History) => history.find(message => message.type === "compaction" && message.id === capture.checkpointID)

/** Counts the captured compaction once its checkpoint has completed. Returns `chat` itself while there is nothing to count. */
function counted(chat: Chat, history: History): Chat {
  if (chat.capture === null) return chat
  const { messages: _, checkpointID, mark, ...span } = chat.capture
  const done = captured(chat.capture, history)
  if (done?.type !== "compaction" || done.status !== "completed") return chat
  // Without the mark the checkpoint holds another summary, so it does not use the agent's allowance.
  const own = mark !== null && done.metadata !== undefined && done.metadata.agentCompaction === mark
  // An overdue compaction counts even when OpenCode had to write its summary.
  const by: Span["by"] = span.by === "auto" || span.by === "idle" ? span.by : own ? "agent" : "user"
  const cost = (by === "agent" || by === "auto") && chat.enabled && chat.remaining > 0 ? 1 : 0
  return {
    ...chat,
    capture: null,
    remaining: chat.remaining - cost,
    spans: [...chat.spans, { ...span, by, id: done.id, anchorID: done.id, anchorCreated: Number(done.time.created), cost }],
    notes: [{ id: done.id, kind: "record" }],
  }
}

function withMessages(stored: Kept | undefined, messages: readonly UserMessage[]): Kept {
  const earlier: Kept = stored === undefined ? { messages: [], files: [] } : stored
  const seen = new Set(earlier.messages.map(message => message.id))
  return { ...earlier, messages: [...earlier.messages, ...messages.filter(message => !seen.has(message.id))] }
}

/**
 * Resolves pending Antigravity anchors, backfills post-compaction sizes for OpenCode compactions, and un-counts
 * any compactions that a rewind removed from the chat's history.
 */
function reconcileSpans(chat: Chat, history: History, revertMessageID: string | undefined): { chat: Chat; changed: boolean; pruned: boolean } {
  if (chat.spans.length === 0) return { chat, changed: false, pruned: false }
  const effective = effectiveHistory(history, revertMessageID)
  const present = new Set(effective.map(entry => entry.id))
  const latestOC = latestCheckpoint(effective)
  let changed = false

  // 1. Anchor newly recorded Antigravity spans and backfill OpenCode `tokensAfter` against full history.
  const updated = chat.spans.map(span => {
    let next = span
    if (next.source === "antigravity" && next.anchorID === undefined) {
      let anchor: History[number] | undefined
      if (next.afterID !== undefined) {
        const idx = history.findIndex(entry => entry.id === next.afterID)
        if (idx !== -1) anchor = history.slice(idx + 1).find(entry => entry.type === "assistant")
      } else {
        anchor = history.findLast(entry => entry.type === "assistant")
      }
      if (anchor !== undefined) {
        next = { ...next, anchorID: anchor.id, anchorCreated: Number(anchor.time.created) }
        changed = true
      }
    }
    if ((next.tokensAfter === undefined || next.tokensAfter === null) && (next.source ?? "opencode") === "opencode") {
      const idx = history.findIndex(entry => entry.id === next.id)
      if (idx !== -1) {
        const firstAfter = history.slice(idx + 1).find(entry => entry.type === "assistant" && entry.time.completed !== undefined && contextTokens(entry.tokens) !== undefined)
        if (firstAfter?.type === "assistant") {
          const afterTokens = contextTokens(firstAfter.tokens)
          if (afterTokens !== undefined) {
            next = { ...next, tokensAfter: afterTokens }
            changed = true
          }
        }
      }
    }
    return next
  })

  // 2. Determine which spans survive `effective` history (handling rewinds across OpenCode or Antigravity compactions).
  const ocIdx = latestOC === undefined ? -1 : updated.findLastIndex(span => span.id === latestOC.id)
  const surviving: Span[] = []
  const dropped: Span[] = []
  for (let index = 0; index < updated.length; index++) {
    const span = updated[index]
    if (index <= ocIdx) {
      surviving.push(span)
      continue
    }
    if (span.source === "antigravity") {
      if (span.anchorID !== undefined) {
        if (present.has(span.anchorID)) surviving.push(span)
        else dropped.push(span)
      } else if (span.afterID === undefined || present.has(span.afterID)) {
        surviving.push(span)
      } else {
        dropped.push(span)
      }
      continue
    }
    // OpenCode-backed span after `latestOC` (or when `latestOC` is gone): rewound past.
    dropped.push(span)
  }

  if (dropped.length === 0) {
    return changed ? { chat: { ...chat, spans: surviving }, changed: true, pruned: false } : { chat, changed: false, pruned: false }
  }
  const droppedIDs = new Set(dropped.map(span => span.id))
  const remaining = chat.remaining + refundOf(dropped)
  const notes = chat.notes.filter(note => !droppedIDs.has(note.id))
  return { chat: { ...chat, spans: surviving, remaining, notes }, changed: true, pruned: true }
}

export function service(ctx: Plugin.Context, transcripts: string, includedChildren: ReadonlySet<string> = INCLUDED_CHILDREN, idleDefault = false, now: () => number = () => Date.now()) {
  async function load(id: string): Promise<Chat | undefined> {
    if (known.get(id) === false) return undefined
    const chat = await ctx.storage.get(chatKey(id)) as Chat | undefined
    // Not remembered when the chat was enabled during the read.
    if (chat === undefined && !known.has(id)) known.set(id, false)
    return chat
  }
  /** The chat's record, or what a sub-agent that can compact has before anything was recorded for it. */
  async function resolve(id: string): Promise<Chat | undefined> {
    const chat = await load(id)
    if (chat !== undefined && chat.enabled || topLevel.has(id)) return chat
    const session = await ctx.session.get({ sessionID: id as ID })
    if (session.parentID === undefined) topLevel.add(id)
    if (session.parentID === undefined || session.agent === undefined || !includedChildren.has(session.agent)) return chat
    const base = chat === undefined ? emptyChat() : chat
    return { ...base, enabled: true, cycle: 1, remaining: Math.max(0, 1 - used(base)), child: true }
  }
  /** Only top-level chats are compacted while idle. `chat` is what `resolve` found, which also settles whether this is one. */
  function idleOn(id: string, chat: Chat | undefined): boolean {
    if (chat?.child === true || (!topLevel.has(id) && chat?.enabled !== true)) return false
    return chat?.idle === undefined ? idleDefault : chat.idle
  }
  const idleEnabled = async (id: string): Promise<boolean> => idleOn(id, await resolve(id))
  /** Says nothing where idle compaction was never turned on. */
  function idleText(id: string, chat: Chat | undefined): string {
    if (idleOn(id, chat)) return " Idle compaction is on."
    return topLevel.has(id) && (idleDefault || chat?.idle !== undefined) ? " Idle compaction is off." : ""
  }
  async function save(id: string, chat: Chat): Promise<void> {
    known.set(id, true)
    await ctx.storage.set(chatKey(id), chat)
  }
  const instruct = (id: string, value: string) => ctx.session.instructions.entry.put({ sessionID: id as ID, key: instructionKey, value })

  /** A chat whose model was never picked by hand has none of its own and stays on the one that last answered. */
  async function currentModel(id: string, preloadedHistory?: History) {
    const session = await ctx.session.get({ sessionID: id as ID })
    if (session.model !== undefined) return session.model
    const history = preloadedHistory ?? await ctx.session.context({ sessionID: id as ID })
    return history.findLast(message => message.type === "assistant")?.model
  }

  function noteForMode(mode: "native" | "gemini", remaining: number): string {
    return mode === "gemini" ? geminiEnabledNote(remaining) : enabledNote(remaining)
  }

  async function syncInstructionMode(id: string, chat: Chat, preloadedHistory?: History): Promise<Chat> {
    if (!chat.enabled || chat.child === true) return chat
    const ref = await currentModel(id, preloadedHistory)
    if (ref === undefined) return chat
    const desired: "native" | "gemini" = modeOf(ref.providerID) === "harness" ? "gemini" : "native"
    if (chat.instructionMode === desired) return chat
    await instruct(id, noteForMode(desired, chat.remaining))
    const next: Chat = { ...chat, instructionMode: desired }
    await save(id, next)
    return next
  }

  async function trimKept(id: string, survivingCount: number): Promise<void> {
    const stored = await ctx.storage.get(keptKey(id)) as Kept | undefined
    if (stored === undefined) return
    const messages = stored.messages.filter(message => message.compaction <= survivingCount)
    if (messages.length !== stored.messages.length) {
      await ctx.storage.set(keptKey(id), { ...stored, messages })
    }
  }

  /** Keeps the user messages of a capture that was counted. Before the chat is saved, so that a failure repeats both. */
  async function keepMessages(id: string, before: Chat, after: Chat): Promise<void> {
    if (before.capture === null || after.capture !== null) return
    await ctx.storage.set(keptKey(id), withMessages(await ctx.storage.get(keptKey(id)) as Kept | undefined, before.capture.messages))
  }

  /**
   * The chat as its current history has it: with a compaction that has just completed, and without those a rewind took back.
   * Reads only look: saving outside the chat's lock could undo a write in progress, and the lock can be held for as long as a
   * summary takes.
   */
  async function reconcile(id: string, chat: Chat, preloadedHistory?: History, look = false): Promise<Chat> {
    if (chat.spans.length === 0 && chat.capture === null) return chat
    const session = await ctx.session.get({ sessionID: id as ID })
    const history = preloadedHistory ?? await ctx.session.context({ sessionID: id as ID })
    const revertID = session.revert?.messageID
    const current = counted(chat, history)
    const result = reconcileSpans(current, history, revertID)
    // The user can still undo a rewind until the next prompt.
    if (result.chat !== chat && revertID === undefined && !look) {
      await keepMessages(id, chat, current)
      await save(id, result.chat)
      if (result.pruned) await trimKept(id, result.chat.spans.length)
    }
    return result.chat
  }

  /** Where the chat's current model stands. A catalog that cannot be read leaves the point unknown, and says so. */
  async function pointLine(id: string): Promise<string> {
    const ref = await currentModel(id)
    if (ref === undefined) return pointText(undefined, false, undefined)
    let model: Awaited<ReturnType<typeof ctx.model.list>>["data"][number] | undefined
    try { model = (await ctx.model.list()).data.find(item => item.providerID === ref.providerID && item.id === ref.id) }
    catch { console.warn(`The model list could not be read for ${id}; its compaction point is unknown.`) }
    return pointText(model === undefined ? `${ref.providerID}/${ref.id}` : model.name, modeOf(ref.providerID) === "self", compactionPoint(model))
  }

  async function statusRecord(id: string): Promise<string> {
    const found = await resolve(id)
    const idle = idleOn(id, found)
    if (found === undefined && !idle) return "Compaction is off."
    const chat = found === undefined ? emptyChat() : await reconcile(id, found, undefined, true)
    if (!chat.enabled && !idle && chat.spans.length === 0) return "Compaction is off."
    const data: StatusRecord = {
      enabled: chat.enabled,
      idleEnabled: idle,
      used: used(chat),
      remaining: chat.remaining,
      cycle: chat.cycle,
      child: chat.child === true,
      over: overAllowance(chat),
      pointText: chat.enabled ? await pointLine(id) : "",
      spans: chat.spans.map(span => ({
        at: span.at,
        when: stamp(span.at),
        tokens: span.tokens,
        tokensAfter: span.tokensAfter === undefined ? null : span.tokensAfter,
        by: span.by,
        over: span.over === true,
        covers: span.covers,
      })),
    }
    return JSON.stringify(data)
  }

  /** What the command's form shows: the status without its history. */
  async function overview(id: string): Promise<{ enabled: boolean; idle: boolean; text: string }> {
    const found = await resolve(id)
    const idle = idleOn(id, found)
    if (found === undefined) return { enabled: false, idle, text: `Compaction is off.${idleText(id, found)}` }
    const chat = await reconcile(id, found, undefined, true)
    const head = `${status(chat).split("\n")[0]!}${idleText(id, found)}`
    return { enabled: chat.enabled, idle, text: chat.enabled ? `${head} ${await pointLine(id)}` : head }
  }

  async function command(id: string, argument: string): Promise<string> {
    const action = parseCommand(argument)
    if (action === "status") {
      const found = await resolve(id)
      if (found === undefined) return `Compaction is off.${idleText(id, found)}`
      const chat = await reconcile(id, found, undefined, true)
      const [head, ...log] = status(chat).split("\n")
      const text = [`${head}${idleText(id, found)}`, ...log].join("\n")
      return chat.enabled ? `${text}\n\n${await pointLine(id)}` : text
    }
    return locked(id, async () => {
      const session = await ctx.session.get({ sessionID: id as ID })
      if (session.parentID !== undefined) throw new Error("Compaction can be set only in top-level chats. Expert sub-agents always get one, which cannot be changed.")
      const found = await load(id)
      if (action === "idle on" || action === "idle off") {
        const idle = action === "idle on"
        await save(id, { ...(found === undefined ? emptyChat() : found), idle })
        return idle
          ? "Idle compaction is on for this chat and any chat it hands off to. If you leave it with a large context, it is compacted shortly before its prompt cache expires, starting after its next reply. That does not use the agent's allowance."
          : "Idle compaction is off for this chat and any chat it hands off to."
      }
      if (action === "off") {
        if (found === undefined) {
          if (!idleDefault) return "Compaction is off."
          await save(id, { ...emptyChat(), idle: false })
          return "Compaction stopped for this chat and any chat it hands off to."
        }
        const current = await reconcile(id, found)
        // A staged rewind can still be undone, so what it would take back stays on record.
        await save(id, { ...(session.revert === undefined ? current : found), enabled: false, idle: false, request: null })
        // A chat that only ever had idle compaction has no instruction to take back.
        if (found.enabled || found.instructionMode !== undefined) await instruct(id, disabledNote)
        return "Compaction stopped for this chat and any chat it hands off to."
      }
      const ref = await currentModel(id)
      const mode: "native" | "gemini" = ref !== undefined && modeOf(ref.providerID) === "harness" ? "gemini" : "native"
      let current = found === undefined ? undefined : await reconcile(id, found)
      if (found !== undefined && current !== undefined && session.revert !== undefined) {
        const surviving = new Set(current.spans.map(span => span.id))
        current = { ...found, spans: found.spans.map(span => surviving.has(span.id) ? span : { ...span, refunded: true as const }) }
      }
      const chat: Chat = current === undefined
        ? { version: 1, enabled: true, cycle: action, remaining: action, spans: [], request: null, capture: null, notes: [], instructionMode: mode }
        : { ...current, enabled: true, cycle: action, remaining: action, instructionMode: mode }
      await save(id, chat)
      await instruct(id, noteForMode(mode, action))
      const transcriptsNote = mode === "gemini"
        ? " Antigravity writes its own checkpoint summary and transcripts."
        : ` Each compaction saves the original messages and tool results as a text file under ${transcripts}. These files are kept until you delete them; deleting the chat does not remove them.`
      return `Compaction enabled: the agent may compact this chat ${action === 1 ? "once more" : `${action} more times`}, then hands off. Chats it hands off to get the same setting. ${await pointLine(id)}${transcriptsNote}`
    })
  }

  /** Read before every model request, right after `stepping` has saved the chat as its history has it. */
  async function state(id: string): Promise<CompactionState> {
    const chat = await resolve(id)
    if (chat === undefined) return { enabled: false, used: 0, remaining: 0 }
    const latest = chat.spans.at(-1)?.id
    return { enabled: chat.enabled, used: used(chat), remaining: chat.remaining, ...(latest === undefined ? {} : { latest }), ...(chat.child === true ? { child: true } : {}) }
  }

  async function inherit(previous: string, id: string): Promise<string> {
    const from = await load(previous)
    if (from === undefined || from.child === true) return "off"
    const idle = from.idle === undefined ? {} : { idle: from.idle }
    if (!from.enabled) {
      if (from.idle !== undefined) await locked(id, () => save(id, { ...emptyChat(), ...idle }))
      return "off"
    }
    return locked(id, async () => {
      const ref = (await currentModel(id)) ?? (await currentModel(previous))
      const mode: "native" | "gemini" = ref !== undefined && modeOf(ref.providerID) === "harness" ? "gemini" : "native"
      await save(id, { version: 1, enabled: true, cycle: from.cycle, remaining: from.cycle, spans: [], request: null, capture: null, notes: [], instructionMode: mode, ...idle })
      await instruct(id, noteForMode(mode, from.cycle))
      return "on"
    })
  }

  /** Inherits compaction setting and surviving spans on `session.fork`, un-counting compactions after the fork boundary. */
  async function forked(id: string): Promise<void> {
    const session = await ctx.session.get({ sessionID: id as ID })
    if (session.fork === undefined) return
    let sourceID: string | undefined = session.fork.sessionID
    let sourceChat: Chat | undefined
    const visited = new Set<string>([id])
    for (let hop = 0; hop < MAX_FORK_HOPS && sourceID !== undefined; hop++) {
      if (visited.has(sourceID)) break
      visited.add(sourceID)
      const found = await load(sourceID)
      if (found !== undefined) { sourceChat = found; break }
      const ancestor: Awaited<ReturnType<typeof ctx.session.get>> | undefined = await ctx.session.get({ sessionID: sourceID as ID }).catch(() => undefined)
      sourceID = ancestor?.fork?.sessionID
    }
    if (sourceChat === undefined || sourceID === undefined) return

    // The source may not have had a step since its last compaction. What that step would settle is settled here, for the fork only.
    const sourceHistory = await ctx.session.context({ sessionID: sourceID as ID })
    const settled = counted(sourceChat, sourceHistory)
    let sourceKept = await ctx.storage.get(keptKey(sourceID)) as Kept | undefined
    if (sourceChat.capture !== null && settled.capture === null) sourceKept = withMessages(sourceKept, sourceChat.capture.messages)
    const source = reconcileSpans(settled, sourceHistory, undefined).chat

    await locked(id, async () => {
      const forkHistory = await ctx.session.context({ sessionID: id as ID })
      const forkLatestOC = latestCheckpoint(forkHistory)

      let ocIdx = -1
      if (forkLatestOC !== undefined) {
        const ocCreated = Number(forkLatestOC.time.created)
        ocIdx = source.spans.findLastIndex(span => span.anchorCreated === ocCreated && span.source !== "antigravity")
        if (ocIdx === -1) {
          ocIdx = source.spans.findLastIndex(span => (span.source ?? "opencode") === "opencode" && (span.anchorCreated ?? span.at) <= ocCreated)
        }
      }

      const surviving: Span[] = []
      const dropped: Span[] = []
      for (let index = 0; index < source.spans.length; index++) {
        const span = source.spans[index]
        if (index <= ocIdx) {
          if (index === ocIdx && forkLatestOC !== undefined) {
            surviving.push({ ...span, id: forkLatestOC.id, anchorID: forkLatestOC.id, anchorCreated: Number(forkLatestOC.time.created) })
          } else {
            surviving.push(span)
          }
          continue
        }
        if (span.source === "antigravity") {
          const matched = span.anchorCreated === undefined
            ? undefined
            : forkHistory.find(entry => entry.type === "assistant" && Number(entry.time.created) === span.anchorCreated)
              ?? forkHistory.find(entry => Number(entry.time.created) === span.anchorCreated)
          if (matched !== undefined) {
            surviving.push({ ...span, anchorID: matched.id, anchorCreated: Number(matched.time.created) })
            continue
          }
        }
        dropped.push(span)
      }

      const gone = new Set(dropped.map(span => span.id))
      const next: Chat = {
        version: 1,
        // A sub-agent's compaction is its own. A fork that is a sub-agent too gets it back from its record.
        enabled: source.enabled && source.child !== true,
        cycle: source.child === true ? 0 : source.cycle,
        remaining: source.child === true ? 0 : source.remaining + refundOf(dropped),
        spans: surviving,
        request: null,
        capture: null,
        // A record its source has not been given yet is still due here. One it has been given is in the copied history.
        notes: source.notes.filter(note => note.kind !== "failed" && note.kind !== "gemini-failed" && note.kind !== "unsaved" && !gone.has(note.id)),
        ...(source.instructionMode === undefined ? {} : { instructionMode: source.instructionMode }),
        ...(source.child === true || source.idle === undefined ? {} : { idle: source.idle }),
      }
      await save(id, next)
      if (next.enabled) await instruct(id, noteForMode(next.instructionMode ?? "native", next.remaining))
      if (sourceKept !== undefined) {
        await ctx.storage.set(keptKey(id), {
          messages: sourceKept.messages.filter(message => message.compaction <= surviving.length),
          files: sourceKept.files,
        })
      }
    })
  }

  /** The tool: takes the agent's summary (or only `covers` in Gemini lead chats) and triggers compaction. */
  async function request(input: { covers: string; summary?: string }, context: Pick<ToolContext, "sessionID" | "messageID">): Promise<string> {
    const id = context.sessionID
    return locked(id, async () => {
      const found = await resolve(id)
      if (found === undefined || !found.enabled) throw new Error("Compaction is not enabled in this chat. Nothing was compacted. Only the user can enable it, with /compaction <n>.")
      const history = await ctx.session.context({ sessionID: id })
      const model = await currentModel(id, history)
      if (model !== undefined && modeOf(model.providerID) === "self") {
        throw new Error("Nothing was compacted, and nothing needs to be: Antigravity compacts this conversation by itself. Carry on with the task. If a fresh chat would serve the work better and the user has enabled handoffs, use session_handoff.")
      }
      // An earlier compaction or rewind may still need reconciling before checking the allowance.
      const settled = found.capture !== null || found.request !== null ? await settle(id, found, history) : found
      const chat = await reconcile(id, settled, history)
      if (chat.remaining === 0 && chat.child === true) throw new Error("You have used the one compaction a sub-agent gets. Nothing was compacted. Finish the work in progress and report; do not hand off.")
      if (chat.remaining === 0) throw new Error("This chat has used all its compactions. Nothing was compacted. Hand off with session_handoff if the user has enabled handoffs; otherwise stop at a natural point and tell the user.")

      if (model !== undefined && modeOf(model.providerID) === "harness") {
        const covers = input.covers.trim()
        if (covers === "") throw new Error("Nothing was compacted: supply a nonempty covers line describing the work being compacted.")
        const ok = requestHarnessCompaction(id, { by: "agent", covers, focus: agentFocus(covers) })
        if (!ok) {
          console.warn(`session_compact was refused in ${id}: the chat has no open Antigravity turn`)
          throw new Error("Nothing was compacted: this chat has no open Antigravity turn.")
        }
        return "Antigravity compacts this chat next. Do nothing else first, then continue the task from there."
      }

      if (typeof input.summary !== "string" || input.summary.trim() === "") {
        throw new Error(`Nothing was compacted: the summary argument is missing. ${format}`)
      }
      const incomplete = incompleteSections(input.summary)
      if (incomplete.length > 0) throw new Error(`Nothing was compacted: in the summary argument, ${incomplete.length === sections.length ? "all seven sections are" : `${incomplete.map(title => `"${title}"`).join(", ")} ${incomplete.length === 1 ? "is" : "are"}`} missing or empty. ${format}`)
      await save(id, { ...chat, request: { messageID: context.messageID, summary: input.summary, covers: input.covers } })
      const accepted = "Summary accepted. The chat is compacted before your next step; continue the task from there."
      // One is already on its way after an earlier call in this step, and now uses this summary.
      if (chat.request !== null && chat.request.summary === null && chat.request.messageID === context.messageID) return accepted
      try { await ctx.session.compact({ sessionID: id }) }
      catch (cause) {
        await save(id, chat)
        throw new Error(`Nothing was compacted. ${errorText(cause)}`)
      }
      return accepted
    })
  }

  /**
   * Compacts a sub-agent that let its own compaction become long overdue. Called during a tool call, so another step is certain
   * and the compaction cannot come after the sub-agent's report. False leaves the agent to its notes.
   */
  async function compactOverdue(id: string, messageID: string): Promise<boolean> {
    return locked(id, async () => {
      const found = await resolve(id)
      if (found === undefined || found.child !== true) return false
      const history = await ctx.session.context({ sessionID: id as ID })
      const model = await currentModel(id, history)
      // Antigravity is its own last resort.
      if (model === undefined || modeOf(model.providerID) !== "native") return false
      const chat = await reconcile(id, await settle(id, found, history), history)
      if (chat.remaining === 0) return false
      if (chat.request !== null && chat.request.messageID === messageID) return true
      await save(id, { ...chat, request: { messageID, summary: null, covers: overdueCovers } })
      try { await ctx.session.compact({ sessionID: id as ID }) }
      catch (cause) {
        await save(id, chat)
        console.warn(`Overdue compaction of ${id} could not be requested: ${errorText(cause)}`)
        return false
      }
      return true
    })
  }

  /** Adds a compaction inside Antigravity. OpenCode's history does not show it, so the span keeps its place there. */
  async function addHarness(id: string, chat: Chat, event: Omit<HarnessCompactionEvent, "sessionID">, place: Pick<Span, "anchorID" | "anchorCreated" | "afterID" | "finalReply">): Promise<void> {
    const cost = (event.by === "agent" || event.by === "auto") && chat.enabled && chat.remaining > 0 ? 1 : 0
    const spanID = `agy-${event.at}-${chat.spans.length + 1}`
    const span: Span = {
      id: spanID,
      by: event.by,
      at: event.at,
      tokens: event.tokensBefore,
      tokensAfter: event.tokensAfter,
      covers: event.covers,
      userMessages: 0,
      transcript: null,
      source: "antigravity",
      ...place,
      cost,
      ...(event.by === "auto" && chat.enabled && chat.remaining === 0 ? { over: true as const } : {}),
    }
    await save(id, {
      ...chat,
      remaining: chat.remaining - cost,
      spans: [...chat.spans, span],
      notes: [...chat.notes.filter(note => note.kind !== "record" && note.kind !== "gemini-record" && note.kind !== "gemini-auto"), { id: spanID, kind: event.by === "auto" ? "gemini-auto" : "gemini-record" }],
    })
  }

  /** Antigravity compacted the chat during a turn. */
  async function harnessCompacted(event: HarnessCompactionEvent): Promise<void> {
    const id = event.sessionID
    // `compactIdle` gets the outcome directly and records it with the last reply.
    if (event.by === "idle") return
    await locked(id, async () => {
      const chat = await reconcile(id, (await resolve(id)) ?? emptyChat())
      await addHarness(id, chat, event, event.afterID === undefined ? {} : { afterID: event.afterID })
    })
  }

  async function harnessCompactionFailed(id: string): Promise<void> {
    await locked(id, async () => {
      const found = await resolve(id)
      if (found === undefined) return
      await save(id, { ...found, notes: [...found.notes, { id: `failed-${Date.now()}`, kind: "gemini-failed" }] })
    })
  }

  /** Compacts a chat its user has left. Every condition was checked just before; only what can still change is checked again. */
  async function compactIdle({ sessionID: id, expectedAssistantID, finalReply, providerID, modelID, latestStartAt, minTokens, harness }: IdleEntry): Promise<void> {
    const reply = finalReply === undefined ? {} : { finalReply }
    if (!harness) {
      sweepIdleIntents(idleState, now())
      const inboxID = createMessageID()
      const intent: IdleIntent = { inboxID, expectedAssistantID, providerID, modelID, latestStartAt, ...reply, cancelled: false }
      idleState.intents.set(id, intent)
      try { await ctx.session.compact({ sessionID: id as ID, id: inboxID, delivery: "queue" }) }
      catch (cause) {
        if (idleState.intents.get(id) === intent) idleState.intents.delete(id)
        throw cause
      }
      return
    }
    // Not through OpenCode's own compaction, which the harness can only answer with a visible refusal.
    const previous = pendingGeminiIdle.get(id)
    const run = (async () => {
      if (previous !== undefined) await previous.catch(() => {})
      const result = await compactHarnessLive(id, { focus: idleFocus, minTokens })
      if (result.status !== "compacted") return
      await locked(id, async () => {
        const history = await ctx.session.context({ sessionID: id as ID })
        // The compaction covered this reply, also when the user has come back meanwhile. A rewind past it took both away.
        const anchor = history.find(entry => entry.id === expectedAssistantID)
        if (anchor === undefined) return
        const found = await resolve(id)
        const chat = await reconcile(id, found === undefined ? emptyChat() : found, history)
        await addHarness(id, chat, { by: "idle", covers: idleCovers, at: now(), tokensBefore: result.tokensBefore, tokensAfter: result.tokensAfter },
          { anchorID: anchor.id, anchorCreated: Number(anchor.time.created), ...reply })
      })
    })()
    pendingGeminiIdle.set(id, run)
    try { await run }
    finally { if (pendingGeminiIdle.get(id) === run) pendingGeminiIdle.delete(id) }
  }

  async function discard(path: string | null): Promise<void> {
    if (path === null) return
    try { await rm(path, { force: true }) }
    catch { console.warn(`An unused compaction transcript could not be removed: ${path}`) }
  }

  /** The number is only for people. After a rewind it can come again, while a fork still points at the first file. */
  async function writeTranscript(id: string, number: number, history: History): Promise<string | null> {
    const directory = join(transcripts, id)
    const path = join(directory, `compaction-${number}-${randomUUID().slice(0, 8)}.md`)
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      if (!(await lstat(directory)).isDirectory()) throw new Error("The chat's transcript folder is not a real directory")
      await chmod(directory, 0o700)
      // Exclusive creation never replaces a file or follows a link.
      const file = await open(path, "wx", 0o600)
      try { await file.writeFile(transcript(history)) }
      catch (cause) { await discard(path); throw cause }
      finally { await file.close() }
      return path
    } catch {
      console.warn(`Compaction transcript for ${id} could not be written; the original messages remain in the chat's history.`)
      return null
    }
  }

  /** Counts or drops a finished compaction and forgets notes the history already holds. Safe to repeat after a failure or restart. */
  async function settle(id: string, chat: Chat, history: History, compacting = false): Promise<Chat> {
    const delivered = new Set(history.flatMap(message => message.type === "synthetic" && message.metadata !== undefined ? [message.metadata[noteKey]] : []))
    const notes = chat.notes.filter(note => !delivered.has(note.id))
    let next: Chat = notes.length === chat.notes.length ? chat : { ...chat, notes }
    if (chat.capture !== null) {
      const { at, mark, transcript: path } = chat.capture
      next = counted(next, history)
      if (next.capture === null) await keepMessages(id, chat, next)
      // Rewound, which is no failure. A fork may refer to the transcript, so it stays.
      else if (captured(chat.capture, history) === undefined) next = { ...next, capture: null }
      else {
        await discard(path)
        // The user saw their own `/compact` fail; only the agent has to be told of its own.
        next = { ...next, capture: null, notes: mark === null ? notes : [...notes, { id: `failed-${at}`, kind: "failed" }] }
      }
    } else if (chat.request !== null && !compacting) {
      // The compaction hook could not save a capture, so OpenCode used its own summary or failed.
      const req = chat.request
      const call = history.findIndex(message => message.id === req.messageID)
      if (call === -1) next = { ...next, request: null, notes: [...notes, { id: `unsaved-${req.messageID}`, kind: "unsaved" }] }
      else if (history.slice(call + 1).some(message => message.type === "compaction" && message.status === "failed"))
        next = { ...next, request: null, notes: [...notes, { id: `failed-${req.messageID}`, kind: "failed" }] }
    }
    if (next !== chat) await save(id, next)
    return next
  }

  /**
   * The summary for the user's own `/compact`. OpenCode adds its prompt after the plugin hooks and rejects a reply without its
   * own headings, so its request cannot be reworded, only replaced. This one also reuses the chat's prompt cache. `onUsage`
   * gets the first request's usage: a second one reads what the first has just cached.
   */
  async function manualSummary(sessionID: ID, onUsage: (tokens: unknown) => void = () => {}): Promise<string> {
    let missing: string[] = []
    let first = true
    for (const prompt of [() => manualPrompt, () => retryManualPrompt(missing)]) {
      const { text, tokens } = await ctx.session.generate({ sessionID, prompt: prompt() })
        .catch(cause => { throw new ManualCompactionError(`Nothing was compacted. The summary could not be written: ${errorText(cause)}`) })
      if (first) onUsage(tokens)
      first = false
      missing = incompleteSections(text)
      if (missing.length === 0) return text
    }
    throw new ManualCompactionError(`Nothing was compacted. The model's summary lacked these sections: ${missing.join(", ")}.`)
  }

  /** Idle compaction pays off only while the cache is warm. A provider that lost it early gets no more until the service restarts. */
  function suspendIfCold(providerID: string, tokens: unknown): void {
    if (!isColdCacheGenerate(tokens) || idleState.suspendedProviders.has(providerID)) return
    idleState.suspendedProviders.add(providerID)
    console.warn(`Idle compaction is suspended for ${providerID} until the service restarts: its prompt cache had expired earlier than expected.`)
  }

  /** Every compaction OpenCode runs: the agent's own, the plugin's while idle, and the user's `/compact` in any chat. */
  async function compacting(event: Omit<SessionCompaction, "options">): Promise<void> {
    const id = event.sessionID
    if (modeOf(event.model.providerID) === "self" && idleState.intents.get(id) === undefined && idleState.abandonedInboxIDs.size === 0) return
    await locked(id, async () => {
      sweepIdleIntents(idleState, now())
      // Pure in-memory lookup before any fallible async call so an early failure cannot fall through to OpenCode's default compaction.
      const pendingAtStart = idleState.intents.get(id)
      let isOurIdle: boolean | undefined = pendingAtStart !== undefined ? undefined : false
      let matchedIdle: IdleIntent | undefined
      const assertIdleStillValid = (idle: IdleIntent) => {
        if (idle.cancelled) throw new ManualCompactionError("Nothing was compacted: the idle compaction was cancelled.")
        if (now() > idle.latestStartAt) throw new ManualCompactionError("Nothing was compacted: the prompt cache deadline passed while queued.")
        if (isProviderSuspended(event.model.providerID)) throw new ManualCompactionError("Nothing was compacted: idle compaction is suspended for this provider.")
        if (event.model.providerID !== idle.providerID || event.model.id !== idle.modelID) {
          throw new ManualCompactionError("Nothing was compacted: the chat's model changed while idle.")
        }
      }
      try {
        const history = await ctx.session.context({ sessionID: event.sessionID })
        const checkpoint = history.findLast(message => message.type === "compaction" && message.status === "running")
        if (checkpoint !== undefined && consumeAbandonedInboxID(checkpoint.id)) {
          isOurIdle = true
          throw new ManualCompactionError("Nothing was compacted: the idle compaction expired before starting.")
        }
        // The user's own `/compact` has another ID, and goes ahead whatever became of the idle one.
        const pending = idleState.intents.get(id) ?? pendingAtStart
        if (pending !== undefined && checkpoint === undefined) {
          isOurIdle = true
          if (idleState.intents.get(id) === pending) idleState.intents.delete(id)
          recordAbandonedInboxID(pending.inboxID)
          delete pending.finalReply
          throw new ManualCompactionError("Nothing was compacted: OpenCode's history has no entry for the idle compaction under way.")
        }
        if (pending !== undefined && checkpoint !== undefined) {
          if (checkpoint.id === pending.inboxID) {
            isOurIdle = true
            // Keep `pending` in `idleState.intents` across async prep below so a returning user can still cancel before generation.
            matchedIdle = pending
          } else {
            isOurIdle = false
            if (idleState.intents.get(id) === pending) idleState.intents.delete(id)
            recordAbandonedInboxID(pending.inboxID)
            pending.cancelled = true
            delete pending.finalReply
          }
        } else if (pending === undefined) {
          isOurIdle = false
        }
        if (matchedIdle !== undefined) {
          assertIdleStillValid(matchedIdle)
          const lastAssistantIndex = history.findLastIndex(message => message.type === "assistant")
          if (lastAssistantIndex === -1 || history[lastAssistantIndex].id !== matchedIdle.expectedAssistantID) {
            throw new ManualCompactionError("Nothing was compacted: the chat is no longer idle.")
          }
          if (history.slice(lastAssistantIndex + 1).some(message => message.type === "user")) {
            throw new ManualCompactionError("Nothing was compacted: the user returned while queued.")
          }
        }
        if (modeOf(event.model.providerID) === "self") return
        const found = await resolve(id)
        // An earlier compaction may still be uncounted. The request belongs to this one, so it is not settled here.
        const chat = await reconcile(id, await settle(id, found === undefined ? emptyChat() : found, history, true), history)
        if (modeOf(event.model.providerID) === "harness") {
          const result = await compactHarnessNow(id, { focus: idleFocus, midTurn: { by: "user", covers: userCovers, focus: agentFocus("everything so far") },
            messages: event.messages, system: event.system, agent: event.agent, tools: event.tools })
          // Either way the provider then refuses OpenCode's own request with the outcome, so OpenCode's history stays whole.
          if (result === undefined) return
          // agy settled this on the chat's last reply, so it goes when a rewind removes that reply.
          const anchor = history.findLast(entry => entry.type === "assistant")
          await addHarness(id, { ...chat, request: null }, { by: "user", covers: userCovers, at: now(), ...result },
            anchor === undefined ? {} : { anchorID: anchor.id, anchorCreated: Number(anchor.time.created) })
          return
        }

        if (checkpoint === undefined) throw new Error("OpenCode's history has no entry for the compaction under way")

        // Recheck idle cancellation, deadline and suspension immediately before spending tokens on summary generation.
        let idleFinalReply: string | undefined
        if (matchedIdle !== undefined) {
          assertIdleStillValid(matchedIdle)
          idleFinalReply = matchedIdle.finalReply
          if (idleState.intents.get(id) === matchedIdle) idleState.intents.delete(id)
        }

        // A summary written before later work would lose that work.
        const request = matchedIdle === undefined && chat.enabled && chat.request !== null && history.findLast(message => message.type === "assistant")?.id === chat.request.messageID ? chat.request : undefined
        const overdue = request !== undefined && request.summary === null
        const summary = request !== undefined && request.summary !== null ? request.summary : await manualSummary(event.sessionID, tokens => { if (matchedIdle !== undefined) suspendIfCold(matchedIdle.providerID, tokens) }).catch(cause => {
          if (!overdue) throw cause
          // Failing here would end the sub-agent's turn. OpenCode writes the summary instead.
          console.warn(`The overdue compaction of ${id} uses OpenCode's own summary. ${errorText(cause)}`)
          return undefined
        })
        const session = await ctx.session.get({ sessionID: event.sessionID })
        const number = chat.spans.length + 1
        const messages = userMessages(history, number)
        const files = changedFiles(history, session.location.directory)
        const tokens = latestTokens(history)
        const path = await writeTranscript(id, number, history)
        const capture: Capture = { by: matchedIdle !== undefined ? "idle" : request === undefined ? "user" : overdue ? "auto" : "agent", at: now(), tokens: tokens === undefined ? null : tokens,
          covers: matchedIdle !== undefined ? idleCovers : request === undefined ? userCovers : request.covers, userMessages: messages.filter(message => message.from === "user").length,
          transcript: path, messages, files, checkpointID: checkpoint.id, mark: request === undefined ? null : request.messageID,
          ...(idleFinalReply === undefined ? {} : { finalReply: idleFinalReply }) }
        try { await save(id, { ...chat, request: null, capture }) }
        catch (cause) {
          await discard(path)
          // OpenCode would write a summary of its own, which nobody asked for.
          if (matchedIdle !== undefined) throw new ManualCompactionError(`Nothing was compacted. ${errorText(cause)}`)
          throw cause
        }
        // Only now is it safe to replace the history. The summary covers everything, so no recent messages are kept beside
        // it: a null keepID replaces OpenCode's.
        if (summary !== undefined) event.result = { summary, metadata: { keepID: null, ...(request === undefined ? {} : { agentCompaction: request.messageID }) } }
      } catch (cause) {
        if (cause instanceof ManualCompactionError) throw cause
        if (isOurIdle !== false) {
          if (isOurIdle === undefined && pendingAtStart !== undefined) {
            pendingAtStart.cancelled = true
            delete pendingAtStart.finalReply
          }
          console.warn(`Idle compaction of ${id} could not complete: ${errorText(cause)}`)
          throw new ManualCompactionError(`Nothing was compacted. ${errorText(cause)}`)
        }
        throw cause
      } finally {
        if (matchedIdle !== undefined && idleState.intents.get(id) === matchedIdle) {
          idleState.intents.delete(id)
        }
      }
    })
  }

  async function noteText(id: string, chat: Chat, note: Note): Promise<{ text: string; description: string }> {
    if (note.kind === "failed") return {
      description: "Compaction did not complete",
      text: "Compaction note (OpenCode local plugin): the requested compaction did not complete. Nothing was removed from this chat and it was not counted. Try again at the next natural stopping point; if it fails again, "
        + (chat.child === true ? "finish the operation in hand and report." : "tell the user."),
    }
    if (note.kind === "gemini-failed") return {
      description: "Compaction not seen",
      text: "Compaction note (OpenCode local plugin): Antigravity gave no sign of doing the requested compaction, so it was not counted. If your context does not begin with a new checkpoint, try again at the next natural stopping point; if it fails again, "
        + (chat.child === true ? "finish the operation in hand and report." : "tell the user."),
    }
    if (note.kind === "unsaved") return {
      description: "Compaction record missing",
      text: "Compaction note (OpenCode local plugin): this chat was compacted, but the plugin could not save its record first, so OpenCode's own summary was used instead of yours. It was not counted, and there is no transcript or message list for it. The original messages remain in the chat's stored history. Tell the user.",
    }
    if (note.kind === "gemini-record" || note.kind === "gemini-auto") {
      const automatic = note.kind === "gemini-auto"
      const idle = chat.spans.at(-1)?.by === "idle"
      const total = used(chat) + chat.remaining
      const description = automatic
        ? chat.enabled
          ? `Antigravity compacted automatically · ${chat.spans.at(-1)?.over === true ? "over the allowance" : `${used(chat)} of ${total} used`}`
          : "Antigravity compacted automatically"
        : chat.enabled
          ? `${idle ? "Compacted while idle" : "Compaction record"} · ${used(chat)} of ${total} used`
          : idle ? "Compacted while idle" : "Compaction record · Antigravity"
      return {
        description,
        text: geminiRecord({ spans: chat.spans, enabled: chat.enabled, remaining: chat.remaining, automatic, child: chat.child }),
      }
    }
    const stored = await ctx.storage.get(keptKey(id)) as Kept | undefined
    if (stored === undefined) throw new Error("Missing compaction message record")
    const count = stored.messages.filter(message => message.from === "user").length
    const title = chat.spans.at(-1)?.by === "idle" ? "Compacted while idle" : "Compaction record"
    return {
      text: record({ messages: stored.messages, files: [...new Set([...stored.files, ...chat.spans.flatMap(span => span.files === undefined ? [] : span.files)])], spans: chat.spans, enabled: chat.enabled, remaining: chat.remaining, child: chat.child }),
      description: chat.enabled ? `${title} · ${used(chat)} of ${used(chat) + chat.remaining} used · ${count} user messages kept` : `${title} · ${count} user messages kept`,
    }
  }

  /**
   * Before each step: counts a compaction that has just finished, reconciles rewinds, keeps instruction mode aligned
   * with model switches, and hands the agent the plugin's notes. OpenCode saves those after this returns, so a note
   * is offered again until the history holds it.
   */
  async function stepping(event: Pick<SessionStep, "sessionID" | "messages">): Promise<void> {
    const id = event.sessionID
    // Wait for any in-flight Gemini (harness) idle compaction to persist its span and note before checking `known` / `load`.
    for (let inFlight = pendingGeminiIdle.get(id); inFlight !== undefined; inFlight = pendingGeminiIdle.get(id)) {
      await inFlight.catch(() => {})
      if (pendingGeminiIdle.get(id) === inFlight) break
    }
    // A model step means the session is active, so any queued native idle compaction must be cancelled.
    cancelIdleIntent(id, idleState, now())
    const peek = await load(id)
    if (peek === undefined) return
    if (!peek.enabled && peek.capture === null && peek.request === null && peek.notes.length === 0 && peek.spans.length === 0) return
    await locked(id, async () => {
      const found = await load(id)
      if (found === undefined) return
      const history = await ctx.session.context({ sessionID: event.sessionID })
      const settled = await settle(id, found, history)
      const reconciled = await reconcile(id, settled, history)
      const chat = await syncInstructionMode(id, reconciled, history)
      if (chat.notes.length === 0) return
      const ready = await Promise.all(chat.notes.map(async note => ({ ...await noteText(id, chat, note), metadata: { [noteKey]: note.id } })))
      event.messages.push(...ready)
    })
  }

  return { command, overview, statusRecord, state, inherit, forked, request, compactOverdue, compacting, stepping, harnessCompacted, harnessCompactionFailed, idleEnabled, compactIdle }
}

/**
 * Offers this chat setting to the context checkpoint and session handoff at this location. The caller's own `ctx` reads the
 * chat, while the records stay in this plugin's storage. Returns the function that withdraws the offer.
 */
export function provideCompaction(own: Plugin.Context, transcripts: string, includedChildren: ReadonlySet<string> = INCLUDED_CHILDREN): () => void {
  const at = (caller: Plugin.Context) => service({ storage: own.storage, session: caller.session, model: caller.model } as Plugin.Context, transcripts, includedChildren)
  return registerCompactionProvider(own.location.directory, {
    state: (ctx, sessionID) => at(ctx).state(sessionID),
    checkpointAdvice,
    compactOverdue: (ctx, sessionID, messageID) => at(ctx).compactOverdue(sessionID, messageID),
    async inherit(ctx, previousSessionID, sessionID) { await at(ctx).inherit(previousSessionID, sessionID) },
  })
}
