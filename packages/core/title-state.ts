// Reads a chat's title and who set it, and words the note about it. Shared by the title reminder and /done.
import type { Plugin } from "@opencode/plugin"

export const label = "Title reminder (OpenCode local plugin)"
export type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
// Code Mode records the call as `opencode.session.rename`.
const RENAME = /session[._]rename$/

export type Title = { kind: "none" } | { kind: "agent" | "user"; title: string }

// The rename tool sits in the Code Mode catalog, not among the top-level or
// deferred tools, and the catalog may not list it, so name the exact call.
export const renameTool = "the session rename tool (inside `execute`: `await tools.opencode.session.rename({ title: \"…\" })`; `search(\"session rename\")` there finds it)"

export function note(title: Title): string {
  if (title.kind === "none") return `${label}: This conversation has no title yet. ` +
    `Set a short, specific title with ${renameTool} as part of your normal work, without mentioning it. Leave out the project or repository name. A rough title is fine; you can refine it later.`
  if (title.kind === "agent") return `${label}: This conversation's title is "${title.title}". ` +
    `If its subject has changed or a clearly better title has emerged, rename it with ${renameTool}, without mentioning it. Leave out the project or repository name. If the title still fits, do nothing.`
  return `${label}: This conversation's title is "${title.title}", which the user set. ` +
    `Keep it unless the subject has changed or you have a clearly better title. If you do replace it with ${renameTool}, do so without mentioning it. Leave out the project or repository name.`
}

function targets(input: unknown, sessionID: string): boolean {
  if (input === null || typeof input !== "object") return true
  const target = (input as { sessionID?: unknown }).sessionID
  return target === undefined || target === sessionID
}

function titleOf(input: unknown): string | undefined {
  if (input === null || typeof input !== "object") return undefined
  const title = (input as { title?: unknown }).title
  return typeof title === "string" ? title : undefined
}

/** The latest completed rename of this session in the history, either as a
 * direct tool call or as a Code Mode call recorded in `execute` metadata, with
 * the index of the message that made it. A rename aimed at another session does
 * not count. */
export function lastRename(messages: History, sessionID: string): { index: number; title: string | undefined } | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.type !== "assistant") continue
    for (const part of [...message.content].reverse()) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (RENAME.test(part.name)) {
        if (targets(part.state.input, sessionID)) return { index, title: titleOf(part.state.input) }
        continue
      }
      const calls = part.state.metadata?.toolCalls
      if (!Array.isArray(calls)) continue
      for (const call of [...calls].reverse()) {
        if (call !== null && typeof call === "object" && !Array.isArray(call) && typeof call.tool === "string" &&
          RENAME.test(call.tool) && call.status === "completed" && targets(call.input, sessionID)) return { index, title: titleOf(call.input) }
      }
    }
  }
  return undefined
}

/** The session's title and who set it. V2 creates sessions without one, and
 * automatic titling is disabled. A title that differs from the agent's last
 * rename was set by the user. */
export function titleState(messages: History, sessionID: string, current: string | undefined): Title {
  if (current === undefined || current.trim() === "") return { kind: "none" }
  const rename = lastRename(messages, sessionID)
  return { kind: rename?.title?.trim() === current.trim() ? "agent" : "user", title: current }
}
