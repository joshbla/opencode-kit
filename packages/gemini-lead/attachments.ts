// The files of a user message or tool result as ACP content blocks. ACP v1 defines the block types; agy says in `initialize`
// which it takes, and its documentation gives the size limits below. Text files and folders never get here, because OpenCode
// has already written them into the message text.
import type { MediaPart } from "@opencode/ai/effect"
import type { Params } from "./acp/connection.ts"

export type ContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly mimeType: string; readonly data: string }
  | { readonly type: "audio"; readonly mimeType: string; readonly data: string }
  | { readonly type: "resource"; readonly resource: { readonly uri: string; readonly mimeType: string; readonly blob: string } }
export type MediaBlock = Exclude<ContentBlock, { type: "text" }>

export const MAX_ATTACHMENT = 20 * 1024 * 1024
/** For all attachments of one prompt. */
export const MAX_ATTACHMENTS = 30 * 1024 * 1024
/** Maximum total base64 bytes of attachments across all staged prompts of one turn (~90 MB raw, allowing ~6 full 14 MB segments). */
export const MAX_STAGED_ATTACHMENTS = 120 * 1024 * 1024

/** The prompt capabilities an attachment can need, from agy's answer to `initialize`. */
export interface PromptCapabilities { readonly image: boolean; readonly audio: boolean; readonly embeddedContext: boolean }
export function promptCapabilities(initialized: Params): PromptCapabilities {
  const told = (initialized.agentCapabilities as { promptCapabilities?: Record<string, unknown> } | undefined)?.promptCapabilities
  return { image: told?.image === true, audio: told?.audio === true, embeddedContext: told?.embeddedContext === true }
}

/** Whether agy advertises `_meta.antigravity.systemPrompt.append` on session open (`new`/`resume`/`fork`). */
export function supportsSystemPromptAppend(initialized: Params): boolean {
  const meta = (initialized.agentCapabilities as { _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } } } | undefined)?._meta
  return meta?.antigravity?.systemPrompt?.append === true
}

const attachmentName = (part: MediaPart) => part.filename === undefined ? `unnamed ${part.media.mediaType} file` : `"${part.filename}" (${part.media.mediaType})`

/** What stands in the text for a file that is not sent along. */
export const omitted = (part: MediaPart, reason: string) => `[Attachment ${attachmentName(part)} is not included: ${reason}]`

/** Bytes as sent. agy does not say whether it counts them before or after base64, which adds a third; this is the safe reading. */
export const sizeOf = (block: MediaBlock) => (block.type === "resource" ? block.resource.blob : block.data).length

/** The block for one file, or why there is none. */
export function mediaBlock(part: MediaPart): { readonly block: MediaBlock } | { readonly refused: string } {
  const inline = part.media.inline()
  if (inline === undefined) return { refused: "only files stored in the chat can be passed on, not links" }
  const { mediaType, base64 } = inline
  if (base64 === "") return { refused: "the file is empty" }
  if (base64.length > MAX_ATTACHMENT) return { refused: "it is larger than Antigravity's 20 MiB limit, about 15 MB on disk" }
  if (mediaType.startsWith("image/")) return { block: { type: "image", mimeType: mediaType, data: base64 } }
  if (mediaType.startsWith("audio/")) return { block: { type: "audio", mimeType: mediaType, data: base64 } }
  // ACP has no dedicated block for documents or video; an embedded resource carries them with their MIME type.
  if (mediaType === "application/pdf" || mediaType.startsWith("video/")) {
    const name = part.filename === undefined ? "file" : part.filename
    return { block: { type: "resource", resource: { uri: `attachment:///${encodeURIComponent(name)}`, mimeType: mediaType, blob: base64 } } }
  }
  return { refused: `this chat cannot pass on ${mediaType} files` }
}

export const supports = (block: MediaBlock, capabilities: PromptCapabilities) => capabilities[block.type === "resource" ? "embeddedContext" : block.type]

/** Puts text ahead of everything else in a prompt. */
export function withLead(lead: string, blocks: readonly ContentBlock[]): ContentBlock[] {
  if (lead === "") return [...blocks]
  const [first, ...rest] = blocks
  return first?.type === "text" ? [{ type: "text", text: lead + first.text }, ...rest] : [{ type: "text", text: lead }, ...blocks]
}
