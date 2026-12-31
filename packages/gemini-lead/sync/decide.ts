// Decides how OpenCode's current request history reconciles with a saved ACP session record,
// and finds the deepest safe turn-level `session/fork` boundary.
// Modeled on OpenCode 2.6.7's `claude-agent` `sync/decide.ts`.
import type { Message } from "@opencode/ai/effect"
import { groups, isInputRole } from "./fingerprint.ts"
import type { Checkpoint, SessionRecord } from "./record.ts"

export type SyncAction =
  | { readonly kind: "fresh"; readonly start: 0 }
  | { readonly kind: "continue"; readonly start: number }
  | { readonly kind: "catch-up"; readonly start: number }
  | { readonly kind: "changed"; readonly start: 0 }

export interface ForkBoundary {
  readonly messageId: string
  readonly start: number
  readonly checkpoints: readonly Checkpoint[]
}

export interface DecideOptions {
  /** True when this service process still holds the live `LeadChat` for `record.acpSessionID`. */
  readonly hasLiveChat: boolean
}

function allDueTools(messages: readonly Message[], start: number, end: number, due: ReadonlySet<string>): boolean {
  let sawResult = false
  for (const message of messages.slice(start, end)) {
    if (message.role !== "tool") continue
    for (const part of message.content) {
      if (part.type !== "tool-result") continue
      sawResult = true
      if (!due.has(part.id)) return false
    }
  }
  return sawResult
}

/**
 * Compares the current OpenCode request against the last saved `SessionRecord`:
 * - `fresh`: no record, or history diverged from index 0 (e.g. full rewind or OpenCode compaction on another model).
 * - `changed`: history shrank/changed after index 0, or a mid-turn restart left `acpSessionID` unsettled (`running`/`parked`).
 * - `catch-up`: `acpSessionID` matches the full saved prefix, and unseen assistant/tool turns follow (e.g. model switch-back).
 * - `continue`: `acpSessionID` matches the full saved prefix, and only new inputs (or live, receipted or unheard tool results) follow.
 */
export function decide(messages: readonly Message[], record: SessionRecord | undefined, { hasLiveChat }: DecideOptions): SyncAction {
  const saved = record === undefined ? [] : record.checkpoints
  if (record === undefined || saved.length === 0) return { kind: "fresh", start: 0 }

  // A service restart mid-turn (`running`) or while parked on an OpenCode tool (`parked`) killed the old agy
  // process; fork back to the last settled `messageId` rather than risking partial state or a dead MCP call.
  if (!hasLiveChat && (record.status === "running" || record.status === "parked")) {
    return { kind: "changed", start: 0 }
  }

  const current = groups(messages, saved)
  let matched = 0
  while (matched < saved.length && matched < current.length) {
    if (saved[matched].hash !== current[matched].hash) break
    matched++
  }
  if (matched === 0) return { kind: "fresh", start: 0 }
  if (matched < saved.length) return { kind: "changed", start: 0 }

  // Input that matches but was never handled is an identical prompt sent again after an undo, also when more follows it.
  const handled = new Set(record.handled)
  const unhandled = (from: number) => messages.slice(from, current[matched - 1].end)
    .some(message => isInputRole(message.role) && message.id !== undefined && !handled.has(message.id))
  const reply = current.slice(0, matched).findLast((group, i) =>
    !isInputRole(group.role) && !(record.status === "parked" && saved[i].messageId === undefined))
  if (unhandled(reply === undefined ? 0 : reply.end)) return { kind: "changed", start: 0 }

  // After a clean Stop (`interrupted`), agy already owns any cancelled partial output, not OpenCode's partial copy.
  while (record.status === "interrupted" && current[matched]?.role === "assistant") {
    const reply = messages[current[matched].start]
    if (reply.role !== "assistant" || reply.content.some(part => part.type === "tool-call" && part.providerExecuted !== true)) break
    matched++
  }
  const start = current[matched] === undefined ? messages.length : current[matched].start
  // Without a prompt sent again, nothing is new since the Stop, for example when a hidden report woke the chat.
  if (record.status === "interrupted" && start === messages.length) {
    return unhandled(0) ? { kind: "changed", start: 0 } : { kind: "continue", start }
  }

  const missed = current.slice(matched)
  const due = new Set([record.receipted, record.unheard].flatMap(calls => calls === undefined ? [] : calls.map(item => item.id)))
  const needsCatchUp = missed.some(group => {
    if (isInputRole(group.role)) return false
    if (group.role === "tool") {
      if (hasLiveChat) return false
      if (allDueTools(messages, group.start, group.end, due)) return false
    }
    return true
  })
  return { kind: needsCatchUp ? "catch-up" : "continue", start }
}

/**
 * Finds the deepest surviving checkpoint with an ACP `messageId` where no native tool call is left unanswered.
 * Never consumes the input after the last reply, because rewind/undo can resubmit identical input.
 */
export function boundary(messages: readonly Message[], record: SessionRecord | undefined): ForkBoundary | undefined {
  if (record === undefined || record.checkpoints.length === 0) return undefined
  const history = record.checkpoints
  const current = groups(messages, history)
  const lastReply = current.findLastIndex(group => !isInputRole(group.role))
  const pending = new Set<string>()
  let found: ForkBoundary | undefined
  let foundIndex = -1

  for (let i = 0; i <= lastReply; i++) {
    const group = current[i]
    const checkpoint = history[i]
    if (checkpoint === undefined || checkpoint.hash !== group.hash) break
    for (const message of messages.slice(group.start, group.end)) {
      if (message.role === "system" || message.role === "user") continue
      for (const part of message.content) {
        if (part.type === "tool-call") pending.add(part.id)
        if (part.type === "tool-result") pending.delete(part.id)
      }
    }
    if (checkpoint.messageId !== undefined && pending.size === 0) {
      // A local checkpoint or repeated earlier `messageId` can advance the boundary only when nothing
      // unsettled came between that `messageId` and this group; otherwise `session/fork` would land
      // before the intervening content and skip it.
      const inherited = checkpoint.local === true || (found !== undefined && checkpoint.messageId === found.messageId)
      if (!inherited || (found !== undefined && checkpoint.messageId === found.messageId && i === foundIndex + 1)) {
        found = { messageId: checkpoint.messageId, start: group.end, checkpoints: history.slice(0, i + 1) }
        foundIndex = i
      }
    }
  }
  return found
}
