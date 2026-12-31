// Label upgrades for synthetic messages that reach Gemini. Unverified synthetic messages are still delivered
// as ordinary `"notice"` entries (matching native OpenCode); this module only upgrades messages whose verified
// sender carries a distinct role: `"command"` (user-invoked commands), `"parent"` (ancestor steer/resume),
// `"channel"` (another chat), or `"subagent"` (verified sub-lead or resumed-run report).
import type { Plugin } from "@opencode/plugin"
import { resolveNoticeOrigin, type NoticeOrigin } from "@opencode-kit/core/messages"
import { leadReportText, leadReportTool, NO_RUN_REPORT, resumedReport, runReportText } from "@opencode-kit/core/orchestration-reports"

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

export type NoticeSource = NoticeOrigin | "subagent"
export interface SessionFacts { readonly parentID: string | undefined; readonly agent: string | undefined; readonly history: History }

/** Native state used to upgrade a synthetic notice's sender label. */
export interface NoticeFacts {
  readonly sessionID: string
  /** Whether this entry was copied, through forks, from the session `ownerID` itself, whose children may then have written
   * it. Looked up only when a notice names a child that is not this session's. */
  readonly copiedFrom?: (ownerID: string, id: string, history: History) => Promise<boolean>
  /** Another session's ancestry and history, or undefined if it is gone. */
  readonly readSession: (sessionID: string) => Promise<SessionFacts | undefined>
}

/** Exact text written by OpenCode's built-in `opencode.fork-notice` plugin into every forked chat. */
const FORK_NOTICE_TEXT = [
  "<fork-notice>",
  "This conversation is a fork of another conversation, copied up to the previous message. The original conversation keeps going on its own and may be active right now, as may other forks of it.",
  "- Work started before the fork belongs to the original: background subagents, background shells, schedules, and follow-ups promised there. Their results and notifications go to the original, never here, and you can't continue those subagents. Don't wait for them, redo them, or report their results as yours; if it matters, check what already happened (files, git, PRs, CI).",
  "- Files, repositories, branches and external services are shared with the original. Before changing something the original was working on (its uncommitted changes, branches, worktrees, PRs, deploys, messages), check its current state, and put work that diverges from it on a new branch or worktree.",
  "- Otherwise work normally: new tasks need no extra checks, branches or questions.",
  "- If it's unclear whether this fork or the original should do something, ask.",
  "</fork-notice>",
].join("\n")

const MAX_DEPTH = 16
const RUN_STATES = ["returned", "paused", "idle", "interrupted", "failed"]

type ReadSession = NoticeFacts["readSession"]
/** Whether a session's children may have written the notice in question. */
type IsOwner = (sessionID: string) => Promise<boolean>

export function isForkNoticeEntry(entry: History[number], sessionID: string): boolean {
  return entry.type === "synthetic" && entry.id === `msg_fork_notice_${sessionID}` && entry.description === "Fork notice" && entry.text === FORK_NOTICE_TEXT
}

/** A sub-lead's `subagent_report`: the same words must stand in a call the sub-lead made. A call that failed counts, because
 * the report is saved first and can be delivered after a restart. */
async function isLeadReport(text: string, childID: string, isOwner: IsOwner, read: ReadSession): Promise<boolean> {
  const child = await read(childID)
  return child !== undefined && child.parentID !== undefined && await isOwner(child.parentID) && child.history.some(entry => entry.type === "assistant" && entry.content.some(part =>
    part.type === "tool" && part.name === leadReportTool && part.state.status !== "streaming" &&
    leadReportText(childID, String(part.state.input.kind), String(part.state.input.text)) === text))
}

/** The report of a run this chat resumed further down its own team. The plugin froze the reply that was last when the run
 * ended, and the session may have gone on since, so every earlier end of its history counts. */
async function isRunReport(text: string, childID: string, inputID: string, isOwner: IsOwner, read: ReadSession): Promise<boolean> {
  const child = await read(childID)
  if (child === undefined) return false
  let parent = child.parentID
  for (let depth = 0; parent === undefined || !await isOwner(parent); depth++) {
    if (parent === undefined || depth === MAX_DEPTH) return false
    parent = (await read(parent))?.parentID
  }
  const { history } = child
  const start = history.findIndex(entry => entry.id === inputID)
  if (start === -1) return false
  const replies = new Set([NO_RUN_REPORT])
  for (let end = start + 1; end <= history.length; end++) {
    for (const automatic of [true, false]) {
      const reply = resumedReport(history.slice(0, end), inputID, automatic)
      if (reply !== undefined && reply !== "") replies.add(reply)
    }
  }
  return [...replies].some(reply => RUN_STATES.some(state => [true, false].some(automatic => runReportText(childID, automatic, state, reply) === text)))
}

export async function verifyNotice(id: string, text: string, history: History, facts: NoticeFacts): Promise<NoticeSource | undefined> {
  const entry = history.find(item => item.id === id)
  if (entry?.type !== "synthetic") return undefined
  const { sessionID, readSession } = facts
  const origin = await resolveNoticeOrigin(sessionID, id, text)
  if (origin !== undefined) return origin
  if (entry.metadata === undefined) return undefined
  const { source, childID, inputID } = entry.metadata
  if (typeof childID !== "string") return undefined
  const isOwner: IsOwner = async ownerID => ownerID === sessionID || (facts.copiedFrom !== undefined && await facts.copiedFrom(ownerID, id, history))
  if (source === "orchestration-report") return await isLeadReport(text, childID, isOwner, readSession) ? "subagent" : undefined
  return source === "orchestration" && typeof inputID === "string" && await isRunReport(text, childID, inputID, isOwner, readSession) ? "subagent" : undefined
}
