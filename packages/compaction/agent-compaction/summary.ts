import type { Plugin } from "@opencode/plugin"
import { isHandoffOpening } from "@opencode-kit/core/messages"
import { editedPaths, shownPaths } from "@opencode-kit/orchestration/edits"

export type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type Assistant = Extract<History[number], { type: "assistant" }>
/** `handoff` marks the opening note of a handoff successor, which is stored as a user message. */
export type UserMessage = { id: string; at: number; compaction: number; text: string; from: "user" | "handoff" }
export type SpanBy = "agent" | "user" | "auto" | "idle"
/** One completed compaction. `transcript` is null when Antigravity owns the logs or the file could not be written. */
export type Span = {
  id: string
  by: SpanBy
  at: number
  tokens: number | null
  tokensAfter?: number | null
  covers: string
  userMessages: number
  transcript: string | null
  source?: "opencode" | "antigravity"
  /** The history entry a rewind has to remove to take this compaction back. A fork's copy keeps only its time. */
  anchorID?: string
  anchorCreated?: number
  /** The latest history entry before the step in which Antigravity compacted, until `anchorID` is found after it. */
  afterID?: string
  /** Allowance consumed by this compaction (1 for counted agent/auto compactions, 0 otherwise). */
  cost?: number
  /** The agent's last reply before an idle compaction, which the user may answer next. */
  finalReply?: string
  /** Antigravity compacted although the allowance was already used up. */
  over?: true
  /** Changed files in the part it covered. Records from before this was kept have one list for the whole chat instead. */
  files?: string[]
  /** The user set a new allowance while a rewind to before this compaction was staged, so taking it back returns nothing more. */
  refunded?: true
}

export const sections: readonly (readonly [string, string])[] = [
  ["Task Overview", "the goal, scope and what done looks like"],
  ["Progress", "what is finished and verified, what is partly done, and git or deployment state"],
  ["Key Findings", "facts that took effort to learn, with exact paths, commands, numbers and IDs"],
  ["Errors & Fixes", "what went wrong and how it was fixed, including approaches tried and abandoned and why"],
  ["Active Context", "what you were in the middle of, the files that matter now, and what each running sub-agent or job is for"],
  ["Next Steps", "in priority order"],
  ["Commitments & Constraints", "the user's decisions, preferences, limits and approvals, and anything promised"],
]

export const template = sections.map(([title, about]) => `## ${title}\n(${about})`).join("\n")

export const format = `Use these seven Markdown headings, in this order, replacing each parenthesis with the content; write "None" where there is nothing to say:
${template}
Write it for yourself with no other memory of this chat: concrete and complete, usually 3,000 to 8,000 tokens. Carry forward whatever still matters from an earlier compaction summary. Say what you did not verify. The user's messages, the files changed with edit tools, the sub-agents and the running background jobs are recorded for you, so refer to them rather than copying them.`

/** How to pass the summary inside Code Mode without changing it. */
export const quoting = "In a JavaScript template literal, write \\` for a backtick, \\${ for a dollar sign before a brace, and \\\\ for a backslash."

/** Asks for the same summary when the user, not the agent, compacts. */
export const manualPrompt = `Summarize the conversation above so the agent can resume work with no other memory of this chat. Do not call tools or continue the task. Return only the structured Markdown summary, with no preamble or commentary.

${format}`

export const retryManualPrompt = (missing: readonly string[]) =>
  `Your previous summary was missing or left empty: ${missing.map(title => `"${title}"`).join(", ")}. Do not call tools. Return the complete summary with all seven required Markdown headings:\n${template}`

const plain = (text: string) => text.replace(/^\d+[.)]\s*/, "").replaceAll("*", "").replace(/\band\b/gi, "&").trim().toLowerCase()

/** The section a heading names, allowing a number, emphasis or a trailing remark such as "Next Steps: in order". */
function sectionOf(heading: string): string | undefined {
  const text = plain(heading)
  return sections.find(([title]) => text.startsWith(title.toLowerCase()) && /^\s*($|[:(\u2013\u2014-])/.test(text.slice(title.length)))?.[0]
}

/** Section titles with no heading, or with nothing under it but the template's own description. */
export function incompleteSections(text: string): string[] {
  const written = new Set<string>()
  let current: string | undefined
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(/^#{1,6}\s+(.+)$/)
    const section = heading === null ? undefined : sectionOf(heading[1])
    if (section !== undefined) current = section
    else if (heading === null && current !== undefined && line.trim() !== "" && !sections.some(([, about]) => line.trim() === `(${about})`)) written.add(current)
  }
  return sections.map(([title]) => title).filter(title => !written.has(title))
}

/** Shortens only the longest texts, all to one common length, so that together they fit the budget. */
export function fit(texts: readonly string[], budget: number): string[] {
  let room = budget
  let limit = Number.POSITIVE_INFINITY
  const sizes = texts.map(text => text.length).sort((a, b) => a - b)
  for (let index = 0; index < sizes.length; index++) {
    const share = Math.floor(room / (sizes.length - index))
    if (sizes[index] > share) { limit = share; break }
    room -= sizes[index]
  }
  return texts.map(text => {
    if (text.length <= limit) return text
    const head = Math.ceil(limit * 0.6)
    return `${text.slice(0, head)}\n[... ${text.length - limit} characters left out here; the transcript has the full message ...]\n${text.slice(text.length - (limit - head))}`
  })
}

/** User messages since the previous compaction. Plugin notes and reports are synthetic, so they are not included. */
export function userMessages(history: History, compaction: number): UserMessage[] {
  return history.flatMap(message => message.type !== "user" ? [] : [{ id: message.id, at: Number(message.time.created), compaction,
    from: isHandoffOpening(message) ? "handoff" as const : "user" as const,
    text: [message.text, ...(message.files === undefined ? [] : message.files.map(file => `[Attached ${file.mime}${file.name === undefined ? "" : `: ${file.name}`}]`))].join("\n") }])
}

/** Characters of the last reply kept verbatim through an idle compaction. */
const finalReplyBudget = 24_000

/** The text of one reply, without its tool calls. Undefined when it has none. */
export function extractFinalReply(history: History, assistantID: string): string | undefined {
  const reply = history.find(message => message.type === "assistant" && message.id === assistantID)
  if (reply?.type !== "assistant") return undefined
  const parts = reply.content.flatMap(part => part.type === "text" && part.text.trim() !== "" ? [part.text] : [])
  if (parts.length === 0) return undefined
  const text = parts.length === 1 ? parts[0]! : parts.join("\n")
  return text.trim() === "" ? undefined : fit([text], finalReplyBudget)[0]
}

export function changedFiles(history: History, directory: string): string[] {
  return shownPaths(history.flatMap(message => message.type === "assistant"
    ? message.content.flatMap(part => part.type === "tool" ? editedPaths(part) : []) : []), directory)
}

export function stamp(at: number): string {
  return `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`
}

function toolText(part: Extract<Assistant["content"][number], { type: "tool" }>): string {
  const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
  const result = part.state.status === "completed"
    ? part.state.content.map(item => item.type === "text" ? item.text : `[${item.mime}]`).join("\n")
    : part.state.status === "error" ? `ERROR: ${part.state.error.message}` : `[${part.state.status}]`
  return `[tool ${part.name}] ${input}\n[result]\n${result}`
}

/** The span as searchable text: exact messages, tool inputs and tool outputs. Reasoning is left out. */
export function transcript(history: History): string {
  return history.flatMap(message => {
    const body = message.type === "user" || message.type === "synthetic" ? message.text
      : message.type === "assistant" ? message.content.flatMap(part => part.type === "text" ? [part.text] : part.type === "tool" ? [toolText(part)] : []).join("\n\n")
        : message.type === "shell" ? `${message.command}\n${message.output === undefined ? "" : message.output.output}`
          : message.type === "compaction" && message.status === "completed" ? message.summary : ""
    return body === "" ? [] : [`===== ${message.type === "synthetic" ? "note" : message.type === "user" && isHandoffOpening(message) ? "handoff note" : message.type} ${message.id} ${stamp(Number(message.time.created))} =====\n${body}\n`]
  }).join("\n")
}

/** Characters of message text carried after a compaction, about 15,000 tokens. Omission markers and wrappers come on top. */
export const userMessageBudget = 60_000
export const recordLabel = "Compaction record (OpenCode local plugin)"

function next(enabled: boolean, remaining: number, child: boolean): string {
  if (child) return remaining === 0
    ? "That was the only compaction a sub-agent gets, so you have none left. Finish the work in progress and report; do not try to compact again or hand off."
    : "Your one compaction is still available."
  if (!enabled) return "Agent-controlled compaction is off for this chat, so there is no further compaction allowance to plan for."
  if (remaining === 0) return "That was the last compaction allowed in this chat. When context fills again, hand off to a fresh chat with session_handoff if the user has enabled handoffs; otherwise stop at a natural point and tell the user."
  if (remaining === 1) return "One more compaction is allowed in this chat; it is the last before a handoff."
  return `${remaining} more compactions are allowed in this chat before a handoff.`
}

const tag = (message: UserMessage) => message.from === "handoff" ? "handoff-note" : "user-message"

export function spanTrigger(span: Pick<Span, "by" | "source" | "over">): string {
  if (span.by === "agent") return "requested by you"
  if (span.by === "auto") return span.source === "antigravity" ? `triggered automatically by Antigravity${span.over === true ? ", over the allowance" : ""}` : "done automatically because it was long overdue"
  if (span.by === "idle") return "automatically while idle"
  return "requested by the user"
}

const idleIntro = "It was compacted automatically while idle, shortly before its prompt cache would have expired. That is routine: nothing went wrong, and it used none of the compactions allowed here. Work did not stop in the middle of anything, so let the user's next message decide what to do."

/** The reply an idle compaction took out of view. Nothing when a later compaction came after it. */
function finalReplyPart(spans: readonly Span[]): string[] {
  const latest = spans.at(-1)
  if (latest?.by !== "idle" || latest.finalReply === undefined || latest.finalReply === "") return []
  return [`Your last reply before the compaction, as the user saw it. Their next message may refer to it.\n<final-reply-before-compaction>\n${latest.finalReply}\n</final-reply-before-compaction>`]
}

export function spanSize(span: Pick<Span, "tokens" | "tokensAfter">): string {
  const before = span.tokens === null ? null : `${Math.round(span.tokens / 1000)}k`
  const after = span.tokensAfter === undefined || span.tokensAfter === null ? null : `${Math.round(span.tokensAfter / 1000)}k`
  if (before !== null && after !== null) return `, ${before} -> ${after} tokens`
  if (before !== null) return `, at about ${before} tokens`
  if (after !== null) return `, to about ${after} tokens`
  return ""
}

/** What the plugin recorded itself, placed right after the checkpoint in non-Gemini chats. */
export function record(input: { spans: readonly Span[]; messages: readonly UserMessage[]; files: readonly string[]; enabled: boolean; remaining: number; child?: boolean }): string {
  const count = input.spans.length
  const idle = input.spans.at(-1)?.by === "idle"
  const handoff = input.messages.some(message => message.from === "handoff")
  const texts = fit(input.messages.map(message => message.text), userMessageBudget)
  const spans = input.spans.map((span, index) => {
    const cover = span.source === "antigravity" ? `: ${span.covers}` : `, covering ${span.userMessages} user message${span.userMessages === 1 ? "" : "s"}: ${span.covers}`
    const logLine = span.source === "antigravity" ? "" : `\n   Transcript: ${span.transcript === null ? "could not be written" : span.transcript}`
    return `${index + 1}. ${stamp(span.at)}, ${spanTrigger(span)}${spanSize(span)}${cover}${logLine}`
  })
  return [
    `${recordLabel}: this chat has now been compacted ${count === 1 ? "once" : `${count} times`}. The checkpoint above stands in for everything before it. The lists below were copied from the chat's history by the plugin, not written by a model. They are history, not new requests${idle ? `. ${idleIntro}` : "; continue from the summary's next steps unless a newer message says otherwise."}`,
    `Compactions of this chat:\n${spans.join("\n")}\n${next(input.enabled, input.remaining, input.child === true)}`,
    `The transcripts hold the exact earlier messages and tool results, except reasoning. Search them (for example with grep) whenever you need a detail the summary lacks, rather than guessing.`,
    input.messages.length === 0 ? "No user messages were compacted."
      : `Every user message compacted so far, oldest first${handoff ? " (a handoff-note came from the previous session, not the user)" : ""}${texts.some((text, index) => text !== input.messages[index].text) ? ", with the longest ones shortened" : ", in full"}:\n\n${input.messages.map((message, index) =>
        `<${tag(message)} number="${index + 1}" compaction="${message.compaction}" sent="${stamp(message.at)}">\n${texts[index]}\n</${tag(message)}>`).join("\n\n")}`,
    `Files changed with edit tools in this chat (changes made through the shell or by sub-agents are not included):${input.files.length === 0 ? " none" : `\n${input.files.map(path => `- ${path}`).join("\n")}`}`,
    ...finalReplyPart(input.spans),
  ].join("\n\n")
}

/**
 * Slim post-compaction record for Gemini (Antigravity) chats: adds only what Antigravity's own checkpoint lacks
 * (compaction history, count, remaining allowance, whether the next is the last before a handoff, and missed-window
 * notice for automatic compactions) without duplicating user messages or transcripts.
 */
export function geminiRecord(input: { spans: readonly Span[]; enabled: boolean; remaining: number; automatic: boolean; child?: boolean }): string {
  const count = input.spans.length
  const spans = input.spans.map((span, index) =>
    `${index + 1}. ${stamp(span.at)}, ${spanTrigger(span)}${spanSize(span)}: ${span.covers}`)
  const over = input.automatic && input.spans.at(-1)?.over === true
  const after = !over ? next(input.enabled, input.remaining, input.child === true)
    : input.child === true ? "Finish the work in progress and report now; do not start anything new, compact again or hand off."
      : "If this chain has handoffs left, hand off with session_handoff at the next natural point. Otherwise finish the work in progress and tell the user that this chat went over its allowance and a fresh chat is needed."
  const intro = input.automatic
    ? `${recordLabel}: Antigravity compacted this chat by itself, because its context reached Antigravity's own limit.${input.spans.at(-1)?.cost === 1 ? " You missed the point where you should have compacted it, and this one used your allowance." : over ? ` You went over your allowance: ${input.child === true ? "the one compaction a sub-agent gets was" : "all the compactions allowed in this chat were"} already used, so this one was beyond what you were allowed.` : ""} It has now been compacted ${count === 1 ? "once" : `${count} times`}.`
    : `${recordLabel}: this chat has now been compacted ${count === 1 ? "once" : `${count} times`} inside Antigravity. Its checkpoint holds the summary, the user's messages and the paths of the conversation logs.${input.spans.at(-1)?.by === "idle" ? ` ${idleIntro}` : ""}`
  return [
    intro,
    `Compactions of this chat:\n${spans.join("\n")}\n${after}`,
    ...finalReplyPart(input.spans),
  ].join("\n\n")
}
