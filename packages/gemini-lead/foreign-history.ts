// Antigravity's own tool calls as other providers can read them. OpenCode 2.6.7 keeps a provider's own calls and results
// inside the assistant message when the chat switches provider, and most protocol adapters refuse them there
// (anomalyco/opencode#57044, #53633).
import type { Message, ToolCallPart, ToolResultPart } from "@opencode/ai/effect"
import { BUILTIN_ID_PREFIX, BUILTIN_NAME_PREFIX } from "./step-writer.ts"
import { canonical } from "./sync/fingerprint.ts"

type Part = Message["content"][number]
type ToolPart = ToolCallPart | ToolResultPart
type Result = ToolResultPart["result"]

const isBuiltin = (part: Part): part is ToolPart => (part.type === "tool-call" || part.type === "tool-result")
  && part.providerExecuted === true && part.id.startsWith(BUILTIN_ID_PREFIX) && part.name.startsWith(BUILTIN_NAME_PREFIX)

const plain = (value: unknown) => typeof value === "string" ? value : canonical(value)

function contentText(content: Extract<Result, { type: "content" }>["value"]): string {
  return content.map(item => item.type === "text" ? item.text
    : `[File ${item.name === undefined ? "" : `"${item.name}" `}(${item.mime}) is not included]`).join("\n")
}

/** OpenCode stores a failed call as `{ error: { type, message }, content }`. */
function errorText(value: unknown): string {
  if (value === null || typeof value !== "object" || !("error" in value)) return plain(value)
  const { error, content } = value as { error: unknown; content?: Extract<Result, { type: "content" }>["value"] }
  const message = error !== null && typeof error === "object" && "message" in error ? plain(error.message) : plain(error)
  return content === undefined || content.length === 0 ? message : `${message}\n${contentText(content)}`
}

function resultText(result: Result): string {
  if (result.type === "content") return `Result:\n${contentText(result.value)}`
  if (result.type === "error") return `Failed:\n${errorText(result.value)}`
  return `Result:\n${plain(result.value)}`
}

function recordText(name: string, call: ToolCallPart | undefined, result: ToolResultPart | undefined): string {
  return [
    `[Record of Antigravity's own tool "${name.slice(BUILTIN_NAME_PREFIX.length)}", which ran outside OpenCode]`,
    ...(call === undefined ? [] : [`Input: ${plain(call.input)}`]),
    result === undefined ? "No result was recorded." : resultText(result.result),
    "[End of record]",
  ].join("\n")
}

function withRecords(content: readonly Part[]): Part[] {
  const results = new Map(content.flatMap(part => part.type === "tool-result" && isBuiltin(part) ? [[part.id, part] as const] : []))
  const called = new Set(content.flatMap(part => part.type === "tool-call" && isBuiltin(part) ? [part.id] : []))
  const parts: Part[] = []
  const records = new Set<Part>()
  for (const part of content) {
    if (!isBuiltin(part)) {
      parts.push(part)
      continue
    }
    if (part.type === "tool-result" && called.has(part.id)) continue
    const text = part.type === "tool-call" ? recordText(part.name, part, results.get(part.id)) : recordText(part.name, undefined, part)
    const record: Part = { type: "text", text }
    records.add(record)
    // Anthropic does not accept text between a tool call and the message with its result.
    const firstCall = parts.findIndex(item => item.type === "tool-call" && item.providerExecuted !== true)
    parts.splice(firstCall === -1 ? parts.length : firstCall, 0, record)
  }
  // Some adapters join neighbouring texts without a separator.
  return parts.map((part, index) => {
    const before = parts[index - 1]
    return part.type === "text" && before?.type === "text" && (records.has(part) || records.has(before)) ? { ...part, text: `\n\n${part.text}` } : part
  })
}

/** Replaces Antigravity's own calls and results by text. The same history always gives the same text, for the prompt
 * cache, and messages without such calls are returned as they are. */
export function readableElsewhere<T extends Message>(messages: readonly T[]): T[] {
  return messages.map(message => message.role === "assistant" && message.content.some(isBuiltin)
    ? { ...message, content: withRecords(message.content) } : message)
}
