// Deterministic fingerprinting of OpenCode request messages for history sync.
// Modeled on OpenCode 2.6.7's `claude-agent` `sync/fingerprint.ts`, adapted for `@opencode/ai/effect` `Message`s.
import type { Message, ToolResultValue } from "@opencode/ai/effect"
import { createHash } from "node:crypto"

export type GroupRole = "user" | "system" | "assistant" | "tool"

export interface Group {
  readonly hash: string
  readonly role: GroupRole
  readonly start: number
  readonly end: number
}

/** Parts an assistant step emitted, used to compute the matching checkpoint hash before the next request arrives. */
export type EmittedPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "tool-call"; readonly id: string; readonly name: string; readonly input: unknown; readonly providerExecuted: boolean }
  | { readonly type: "tool-result"; readonly id: string; readonly name: string; readonly result: ToolResultValue; readonly providerExecuted: boolean }

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>
    const fields: string[] = []
    for (const key of Object.keys(object).sort()) {
      if (object[key] !== undefined) fields.push(`${JSON.stringify(key)}:${canonical(object[key])}`)
    }
    return `{${fields.join(",")}}`
  }
  const encoded = JSON.stringify(value)
  return encoded === undefined ? "null" : encoded
}

export function hashValue(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex")
}

/**
 * Normalizes a tool result so what `StepWriter` emits for a provider-executed call matches what OpenCode's
 * `to-llm-message.ts` lowers on later steps (where a string error becomes `{ error: { message }, content: [] }`
 * and single-text content becomes `{ type: "text", value }`).
 */
function normalizeResult(result: ToolResultValue, providerExecuted: boolean): unknown {
  if (result.type === "content") {
    if (result.value.length === 1 && result.value[0].type === "text") {
      return { type: "text", value: result.value[0].text }
    }
    return {
      type: "content",
      value: result.value.map(item => {
        if (item.type === "text") return { type: "text", text: item.text }
        const copy: Record<string, unknown> = { ...(item as Record<string, unknown>) }
        delete copy.native
        delete copy.providerMetadata
        return copy
      }),
    }
  }
  if (result.type === "error" && providerExecuted) {
    if (typeof result.value === "string") return { type: "error", message: result.value }
    if (result.value !== null && typeof result.value === "object") {
      const record = result.value as { error?: { message?: unknown }; content?: unknown }
      if (record.error !== undefined && typeof record.error.message === "string") {
        const extra = Array.isArray(record.content) && record.content.length > 0 ? record.content : undefined
        return extra === undefined
          ? { type: "error", message: record.error.message }
          : { type: "error", message: record.error.message, content: extra }
      }
    }
  }
  return { type: result.type, value: result.value }
}

/** Puts each result of a provider-executed call right after the call, where OpenCode keeps it. A step reports it later, after
 * any text in between, when the call outlives its turn or runs beside another. */
function besideCalls(parts: readonly unknown[]): unknown[] {
  const own = parts.filter((part): part is { type: string; id: unknown } => part !== null && typeof part === "object" && (part as { providerExecuted?: unknown }).providerExecuted === true)
  const calls = new Set(own.filter(part => part.type === "tool-call").map(part => part.id))
  const moved = own.filter(part => part.type === "tool-result" && calls.has(part.id))
  return parts.filter(part => !moved.includes(part as { type: string; id: unknown }))
    .flatMap(part => own.includes(part as { type: string; id: unknown }) ? [part, ...moved.filter(result => result.id === (part as { id: unknown }).id)] : [part])
}

/** Visible parts of a message. Reasoning, cache hints and provider-native metadata are excluded. */
export function visibleParts(parts: readonly unknown[]): unknown[] {
  const result: unknown[] = []
  let text = ""
  const flushText = () => {
    if (text !== "") result.push({ type: "text", text })
    text = ""
  }
  for (const raw of besideCalls(parts)) {
    if (raw === null || typeof raw !== "object" || !("type" in raw)) continue
    const part = raw as Record<string, unknown>
    if (part.type === "reasoning" || part.type === "effort" || part.type === "compaction") continue
    if (part.type === "text" && typeof part.text === "string") {
      text += part.text
      continue
    }
    flushText()
    if (part.type === "media") {
      const media = part.media as { source?: Record<string, unknown> } | undefined
      const source = media?.source
      let normalized: unknown = null
      if (source !== undefined) {
        if (source.type === "bytes" && source.data instanceof Uint8Array) {
          normalized = { type: "base64", mediaType: source.mediaType, data: Buffer.from(source.data).toString("base64") }
        } else {
          normalized = source
        }
      }
      result.push({ type: "media", filename: part.filename, source: normalized })
      continue
    }
    if (part.type === "tool-call") {
      result.push({
        type: "tool-call",
        id: part.id,
        name: part.name,
        input: part.input,
        providerExecuted: part.providerExecuted === true,
      })
      continue
    }
    if (part.type === "tool-result") {
      const providerExecuted = part.providerExecuted === true
      result.push({
        type: "tool-result",
        id: part.id,
        name: part.name,
        providerExecuted,
        result: normalizeResult(part.result as ToolResultValue, providerExecuted),
      })
    }
  }
  flushText()
  return result
}

export function assistantHash(emitted: readonly EmittedPart[]): string | undefined {
  const parts = visibleParts(emitted)
  if (parts.length === 0) return undefined
  return hashValue({ role: "assistant", members: [hashValue(parts)] })
}

/** OpenCode lowers tool attachments into this separate user message. */
export function isToolMedia(message: Message): boolean {
  return message.role === "user"
    && message.content.length > 1
    && message.content[0].type === "text"
    && message.content[0].text === "Attached media from tool result:"
    && message.content.slice(1).every(part => part.type === "media")
}

export const isInputRole = (role: GroupRole): boolean => role === "user" || role === "system"

/**
 * Groups consecutive messages the same way OpenCode's `claude-agent` provider does, keeping `system` instruction
 * updates as their own input groups so move/instruction changes are tracked cleanly.
 *
 * User messages in a row are one group, unless `saved` has a boundary between them: a step can end before agy shows
 * anything, and OpenCode's next message then follows with no reply in between. Whoever compares with saved checkpoints
 * must pass them, or that boundary disappears and the history looks edited.
 */
export function groups(messages: readonly Message[], saved: readonly { readonly hash: string }[]): Group[] {
  const result: Group[] = []
  let i = 0
  while (i < messages.length) {
    const message = messages[i]
    const start = i
    i++
    const parts = visibleParts(message.content)
    if (parts.length === 0) continue
    const members = [hashValue(parts)]
    if (message.role === "user") {
      while (i < messages.length) {
        const checkpoint = saved[result.length]
        if (checkpoint !== undefined && hashValue({ role: "user", members: members.toSorted() }) === checkpoint.hash) break
        const next = messages[i]
        if (next.role !== "user") break
        const nextParts = visibleParts(next.content)
        if (nextParts.length > 0) members.push(hashValue(nextParts))
        i++
      }
      members.sort()
    } else if (message.role === "tool") {
      const next = messages[i]
      if (next !== undefined && isToolMedia(next)) {
        const nextParts = visibleParts(next.content)
        if (nextParts.length > 0) members.push(hashValue(nextParts))
        i++
      }
    }
    result.push({ hash: hashValue({ role: message.role, members }), role: message.role, start, end: i })
  }
  return result
}
