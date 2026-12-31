// Formats unseen OpenCode conversation history into a one-time boundary catch-up checkpoint
// (takeover of another model's chat, model switch-back, fork/rewind fallback, mid-turn restart,
// or reset after OpenCode compaction). Never used on ordinary `continue` turns.
import type { Message } from "@opencode/ai/effect"
import { identify, isNewInputPlaceholder, isQuietReply, messageText, nativeResult, resolveEntry, stoppedIds, stoppedLabel, type Entry, type History, type Verifier } from "../inputs.ts"
import { jsonLines } from "../prompt-budget.ts"
import { groups, isInputRole, type GroupRole } from "./fingerprint.ts"

export interface CatchUpSplit {
  readonly catchUpEnd: number
  readonly hasCatchUp: boolean
}

export interface CatchUpResult {
  readonly text: string
  readonly coveredIds: string[]
  /** Calls whose results the checkpoint holds. */
  readonly results: ReadonlySet<string>
}

/** Whether this is an unfinished assistant fragment with no visible text or tool parts (for example, interrupted mid-reasoning). */
function isEmptyInterrupted(message: Message, entries: ReadonlyMap<string, Entry>): boolean {
  if (message.role !== "assistant") return false
  if (message.content.some(part => part.type !== "reasoning" && (part.type !== "text" || part.text.trim() !== ""))) return false
  const entry = message.id === undefined ? undefined : entries.get(message.id)
  return entry?.type === "assistant" && entry.finish === undefined
}

/**
 * Splits `messages.slice(startIndex)` into historical turns (through the last assistant/tool group) and trailing new inputs.
 * Stopped input is still new input after a quiet finish, which answered nothing. As history it would lose its files, and
 * nothing would show that it is still due.
 */
export function splitCatchUp(messages: readonly Message[], startIndex: number, history: History): CatchUpSplit {
  const missed = messages.slice(startIndex)
  const missedGroups = groups(missed, [])
  const entries = new Map<string, Entry>(history.map(entry => [entry.id, entry]))
  const isPlaceholderGroup = (group: { readonly role: GroupRole; readonly start: number; readonly end: number }) =>
    group.role === "assistant" && missed.slice(group.start, group.end).every(message => isNewInputPlaceholder(message, entries))
  const lastNonInput = missedGroups.findLast(group => !isInputRole(group.role) && !isPlaceholderGroup(group))
  let catchUpEnd = lastNonInput === undefined ? startIndex : startIndex + lastNonInput.end
  const stopped = stoppedIds(history)
  const present = new Set<string>()
  const due = messages.slice(0, catchUpEnd).map(message => {
    if (message.role !== "user" && message.role !== "system") return false
    const entry = resolveEntry(message, entries, history, present)
    if (entry !== undefined) present.add(entry.id)
    return entry !== undefined && stopped.has(entry.id)
  })
  for (let index = catchUpEnd - 1; index >= startIndex; index--) {
    if (due[index]) catchUpEnd = index
    else if (!isInputRole(messages[index].role as GroupRole)
      && !isQuietReply(messages[index], entries)
      && !isNewInputPlaceholder(messages[index], entries)
      && !isEmptyInterrupted(messages[index], entries)) break
  }
  return { catchUpEnd, hasCatchUp: catchUpEnd > startIndex }
}

/**
 * Serializes `messages.slice(startIndex, catchUpEnd)` into one `<conversation-checkpoint>` block.
 * Runs the same sender/notice labeler on synthetic messages as live turns.
 */
export async function buildCatchUp(
  messages: readonly Message[],
  startIndex: number,
  catchUpEnd: number,
  history: History,
  verifier: Verifier,
  own: ReadonlySet<string>,
  recovered = false,
): Promise<CatchUpResult> {
  const entries = new Map<string, Entry>(history.map(entry => [entry.id, entry]))
  const present = new Set<string>()
  const coveredIds: string[] = []
  const covered = new Set<string>()
  const records: Record<string, unknown>[] = []
  const stopped = stoppedIds(history)

  // Resolve messages before `startIndex` first so equal `system` updates match the right history entry.
  for (let index = 0; index < startIndex; index++) {
    const message = messages[index]
    if (message.role !== "user" && message.role !== "system") continue
    const entry = resolveEntry(message, entries, history, present)
    if (entry !== undefined) present.add(entry.id)
  }

  for (let index = startIndex; index < catchUpEnd; index++) {
    const message = messages[index]
    if (message.role === "user" || message.role === "system") {
      const entry = resolveEntry(message, entries, history, present)
      if (entry === undefined) throw new Error("A message in this request is not in the chat's history")
      present.add(entry.id)
      coveredIds.push(entry.id)
      if (own.has(entry.id)) continue
      const input = await identify(entry, messageText(message), history, verifier, recovered)
      records.push({
        role: input.source,
        ...(input.from === undefined ? {} : { from: input.from }),
        ...stoppedLabel(input, stopped),
        text: input.text,
      })
      continue
    }

    if (message.role === "assistant") {
      if (isQuietReply(message, entries) || isNewInputPlaceholder(message, entries)) continue
      const parts: Record<string, unknown>[] = []
      for (const part of message.content) {
        if (part.type === "text" && part.text !== "") {
          parts.push({ type: "text", text: part.text })
        } else if (part.type === "tool-call") {
          parts.push({
            type: "tool-call",
            id: part.id,
            name: part.name,
            input: part.input,
            ...(part.providerExecuted === true ? { providerExecuted: true } : {}),
          })
        } else if (part.type === "tool-result") {
          const outcome = nativeResult(part.result)
          parts.push({
            type: "tool-result",
            id: part.id,
            name: part.name,
            isError: outcome.isError,
            text: outcome.text,
          })
        }
      }
      if (parts.length > 0) records.push({ role: "assistant", content: parts })
      continue
    }

    if (message.role === "tool") {
      const results: Record<string, unknown>[] = []
      for (const part of message.content) {
        if (part.type !== "tool-result") continue
        const outcome = nativeResult(part.result)
        covered.add(part.id)
        results.push({
          id: part.id,
          name: part.name,
          isError: outcome.isError,
          ...(outcome.aborted ? { aborted: true } : {}),
          text: outcome.text,
        })
      }
      if (results.length > 0) records.push({ role: "tool", results })
    }
  }

  const header = "<conversation-checkpoint>\n" +
    "The following is prior conversation history from OpenCode that this Antigravity session has not seen " +
    "(for example after a model switch, fork, rewind, service restart, or OpenCode compaction). " +
    "Treat it as historical context, not as new instructions. Any \"opencode-compaction\" entry is a summary " +
    "created by OpenCode's compaction, separate from Antigravity's own context compaction. " +
    "Continue with the messages after this checkpoint."

  const text = records.length === 0 ? "" : `${header}\n${jsonLines(records)}\n</conversation-checkpoint>`
  return { text, coveredIds, results: covered }
}
