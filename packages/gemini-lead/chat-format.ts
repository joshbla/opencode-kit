// Stateless formatting, compaction-detection, MCP resolution, and slash-command helpers for `LeadChat`.
import { Media } from "@opencode/ai/effect"
import type { Params } from "./acp/connection.ts"
import type { PromptCapabilities } from "./attachments.ts"
import type { CompactWatch, Parked, ToolOutcome } from "./chat-types.ts"
import type { LeadInput, NativeResult, ToolMedia } from "./inputs.ts"
import type { UsageSample } from "./step-writer.ts"
import type { LeadTool, Resolution } from "./tool-server.ts"

/** agy compacts by itself only near the end of its window. A drop from further below is something else. */
export const AUTO_COMPACT_SHARE = 0.8

/** A request can shrink a little without a compaction, for example when agy leaves out earlier thinking. */
export const shrank = (before: UsageSample, after: UsageSample) => after.used <= before.used * 0.9

/** After a requested compaction agy's next request reads nothing from the cache, because its history is new. In a small chat this
 * is the only sign, as most of it is fixed and it hardly shrinks. Any request can miss the cache, so it counts only straight
 * after a summarizing request that did read from it. */
export const compactedOnRequest = ({ before, first }: CompactWatch, after: UsageSample) => before !== undefined && (shrank(before, after)
  || first === true && before.cached !== undefined && before.cached >= before.used * 0.5
    && after.cached !== undefined && after.cached <= after.used * 0.1)

export const watchRequest = (watch: CompactWatch, sample: UsageSample) => {
  watch.first = watch.before === undefined
  watch.before = sample
}

export const lastSeen = (sample: UsageSample | undefined) => sample === undefined ? "no request was seen"
  : `last request ${sample.used} tokens, ${sample.cached === undefined ? "unknown" : sample.cached} of them cached`

export const RESENT_NOTE = "[Antigravity compacted this chat midway. All parts follow again from the first; disregard earlier copies.]\n\n"

export const compactCommand = (focus: string) => `/compact ${focus.replace(/\s+/g, " ").trim()}`

export const CANCELLED: Resolution = { text: "Cancelled: the user stopped this turn.", isError: true }
export const NOT_RUN: Resolution = { text: "OpenCode did not run this call: your turn ended for a slower one first. Make it again in a later turn if you still need it.", isError: true }
export const HELD: Resolution = { text: "OpenCode did not run this call: this chat is handing off to a new one. If the handoff fails, make the call again then.", isError: true }

export const receipt = ({ id, name }: Parked): Resolution => ({
  isError: false,
  text: `${name} is still running in OpenCode or waiting for the user's approval. Receipt ${id}. This is not its result, and the call has not failed: ` +
    "do not repeat it. Your turn ends here, and calls to OpenCode tools that you made after this one do not run unless they get a receipt too. The result arrives later as a new message with this receipt.",
})

/** agy 1.6.4 makes the calls of one model step one after another, so those after a receipted one never reach OpenCode, and agy
 * may not have kept the receipt that says so. */
export const NEVER_SENT = "Your turn ended with this call's receipt. Calls to OpenCode tools that you made after it in that turn and that have neither a result nor a receipt did not run. Make them again if you still need them."

/** The outcome of a call that ended its turn with a receipt. */
export const lateInput = (id: string, name: string, result: ToolOutcome): LeadInput => ({ ...resultInput(id, name, result), note: NEVER_SENT })

export const mediaSupported = (item: ToolMedia, caps: PromptCapabilities): boolean =>
  caps[item.type === "resource" ? "embeddedContext" : item.type]

export function mediaTerms(media: readonly ToolMedia[]): { readonly singular: string; readonly plural: string; readonly lower: string; readonly omittedLabel: string } {
  const kinds = new Set(media.map(item =>
    item.mimeType.startsWith("image/") ? "image"
      : item.mimeType.startsWith("audio/") ? "audio"
        : item.mimeType.startsWith("video/") ? "video"
          : "other"))
  if (kinds.size === 1) {
    const [only] = kinds
    if (only === "image") return { singular: "Image", plural: "images", lower: "image", omittedLabel: "Image attachment" }
    if (only === "audio") return { singular: "Audio clip", plural: "audio clips", lower: "audio clip", omittedLabel: "Audio clip" }
    if (only === "video") return { singular: "Video clip", plural: "video clips", lower: "video clip", omittedLabel: "Video clip" }
  }
  return { singular: "Media attachment", plural: "media attachments", lower: "media attachment", omittedLabel: "Media attachment" }
}

export function mediaParts(media: readonly ToolMedia[]) {
  return media.map(item => ({
    type: "media" as const,
    media: Media.base64(item.data, item.mimeType),
    ...(item.name === undefined ? {} : { filename: item.name }),
  }))
}

export function resultInput(id: string, name: string, { text, isError, media }: ToolOutcome): LeadInput {
  if (media === undefined || media.length === 0) return { id, source: "tool", from: name, receipt: id, isError, text }
  return {
    id, source: "tool", from: name, receipt: id, isError, text,
    content: [{ type: "text", text }, ...mediaParts(media)],
  }
}

export function mediaInput(id: string, name: string, media: readonly ToolMedia[]): LeadInput {
  const { singular, plural, lower } = mediaTerms(media)
  const names = media.map((item, index) => item.name === undefined ? `${lower} ${index + 1} (${item.mimeType})` : `"${item.name}" (${item.mimeType})`).join(", ")
  const heading = media.length === 1 ? singular : `${plural[0].toUpperCase()}${plural.slice(1)}`
  const text = `${heading} from ${name} tool result (${id}): ${names}.`
  return {
    id: `${id}:media`,
    source: "tool",
    from: name,
    text,
    content: [{ type: "text", text }, ...mediaParts(media)],
  }
}

export function toolTextInput(id: string, name: string, { text, isError, media }: ToolOutcome, includeMedia: boolean): LeadInput {
  const note = "Full output delivered ahead of the MCP pointer because Antigravity truncates large MCP tool results."
  if (!includeMedia || media === undefined || media.length === 0) {
    return { id: `${id}:text`, source: "tool", from: name, receipt: id, isError, note, text }
  }
  return {
    id: `${id}:text`,
    source: "tool",
    from: name,
    receipt: id,
    isError,
    note,
    text,
    content: [{ type: "text", text }, ...mediaParts(media)],
  }
}

/** Formats the MCP answer for a direct tool call. Oversized text and images travel over ACP ahead of this pointer. */
export function formatMcpResult(
  id: string,
  name: string,
  result: NativeResult,
  deliveredMedia: ReadonlySet<number> | undefined,
  routedText: boolean,
  caps: PromptCapabilities,
): Resolution {
  const parts: string[] = []
  if (routedText) {
    parts.push(`[Full output of ${name} (${id}) delivered in the accompanying prompt message.]`)
  } else if (result.text !== "") {
    parts.push(result.text)
  }
  if (result.media !== undefined && result.media.length > 0) {
    const count = deliveredMedia?.size ?? 0
    const { singular, plural, omittedLabel } = mediaTerms(result.media)
    const anySupported = result.media.some(item => mediaSupported(item, caps))
    const note = count > 0
      ? count === result.media.length
        ? `[${count === 1 ? singular : `${count} ${plural}`} attached in the accompanying prompt message (${id}).]`
        : `[${count} of ${result.media.length} ${plural} attached in the accompanying prompt message (${id}).]`
      : anySupported
        ? undefined
        : `[${omittedLabel} omitted: this version of Antigravity does not accept ${plural}]`
    if (note !== undefined) parts.push(note)
  }
  return { text: parts.join("\n"), isError: result.isError }
}

export const isObject = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value)

/** agy has the model add a `toolSummary` to the arguments of tools it loads eagerly. Unless the tool itself takes one, it is
 * not OpenCode's to run, record or pass on. */
export function ownArguments({ inputSchema }: LeadTool, input: Params): Params {
  if (input.toolSummary === undefined || (isObject(inputSchema.properties) && inputSchema.properties.toolSummary !== undefined)) return input
  const { toolSummary: _, ...rest } = input
  return rest
}

/** Parses one entry from ACP `available_commands_update`. Rejects blank, whitespace-containing or double-slashed names. */
export function slashCommandName(item: unknown): string | undefined {
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined
  const raw = (item as Params).name
  if (typeof raw !== "string") return undefined
  const name = raw.startsWith("/") ? raw.slice(1) : raw
  if (name === "" || name.startsWith("/") || /\s/.test(name)) return undefined
  return name
}

/** Formats the set difference between an advertised slash-command list and an expected set (sorted, leading `/`).
 * Returns `undefined` when both sets are equal. Note: slash commands are NOT the built-in tool inventory; exact-set
 * matching catches silent `--agent` fallback, unfamiliar `agy` versions, and mid-session surface drift without claiming
 * to prove tools. */
export function slashCommandDiff(actual: ReadonlySet<string>, expected: ReadonlySet<string>): string | undefined {
  const extra = [...actual].filter(name => !expected.has(name)).sort()
  const missing = [...expected].filter(name => !actual.has(name)).sort()
  if (extra.length === 0 && missing.length === 0) return undefined
  const parts: string[] = []
  if (extra.length > 0) parts.push(`unexpected /${extra.join(", /")}`)
  if (missing.length > 0) parts.push(`missing /${missing.join(", /")}`)
  return parts.join("; ")
}

/** agy loads the session's tools eagerly, as `mcp_<server>_<tool>`. The server part is this chat's whole random name, so all
 * that follows is the tool's. Only `name` counts, because the model can write titles. `rawInput` holds the tool's own arguments
 * and need not name a server or tool, but must not name another. */
export function isOwnEagerCall({ name, title, rawInput, args }: Params, endpoint: string, offers: (tool: string) => boolean): boolean {
  const prefix = `mcp_${endpoint}_`
  if (typeof name !== "string" || !name.startsWith(prefix)) return false
  const tool = name.slice(prefix.length)
  if (typeof title === "string" && title.startsWith("mcp_") && title !== name) return false
  const agrees = (input: unknown) => input === undefined || input === null || isObject(input)
    && (input.ServerName === undefined || input.ServerName === endpoint) && (input.ToolName === undefined || input.ToolName === tool)
  return agrees(rawInput) && agrees(args) && offers(tool)
}

/** Whether this frame alone names this chat's endpoint and an offered tool. Foreign evidence from the call's other frames
 * is `recordMcp`'s to find. */
export function isOwnMcpCall(call: Params, endpoint: string | undefined, offers: (tool: string) => boolean): boolean {
  if (endpoint === undefined) return false
  if (call.name !== "call_mcp_tool") return isOwnEagerCall(call, endpoint, offers)
  const input = call.rawInput
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false
  if (input.ServerName !== endpoint || typeof input.ToolName !== "string") return false
  if (call.args !== undefined) {
    if (typeof call.args !== "object" || call.args === null || Array.isArray(call.args)) return false
    if (call.args.ServerName !== endpoint || call.args.ToolName !== input.ToolName) return false
  }
  return offers(input.ToolName)
}
