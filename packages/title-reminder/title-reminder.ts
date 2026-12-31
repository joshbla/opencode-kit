import type { Plugin } from "@opencode/plugin"
import { registerWrapUpContributor } from "@opencode-kit/core/capabilities"
import { withKitMetadata } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { lastRename, note, renameTool, titleState, type History, type Title } from "@opencode-kit/core/title-state"

export { label, lastRename, note } from "@opencode-kit/core/title-state"

/** `revisit` is the number of user messages after the agent's last rename
 * before the first check-in; later check-ins come at double the previous one. */
export type TitleReminderOptions = { revisit: number }
/** The installed setting. Whoever rebuilds a reminder to verify it needs the same number. */
export const TITLE_REVISIT = 5
/** Whether the n-th user message since the last rename is a check-in:
 * revisit, then twice that, four times, and so on. */
export function due(n: number, revisit: number): boolean {
  if (n < revisit || n % revisit !== 0) return false
  const multiple = n / revisit
  return (multiple & (multiple - 1)) === 0
}

/** The note for the next user message, or undefined when none is due. Until the
 * session has a title, every message gets one. Afterwards the schedule
 * counts user messages since the agent's last rename, or since the start when
 * the agent never renamed it. */
export function reminder(messages: History, sessionID: string, current: string | undefined, revisit: number): string | undefined {
  const title = titleState(messages, sessionID, current)
  if (title.kind === "none") return note(title)
  const rename = lastRename(messages, sessionID)
  const since = messages.slice(rename === undefined ? 0 : rename.index + 1).filter(message => message.type === "user").length + 1
  if (!due(since, revisit)) return undefined
  return note(title)
}

export const requestLabel = "Title request (OpenCode local plugin)"
export const requestDescription = "Title request"

/** The /title request: title the chat now, whatever the schedule. `title` is
 * undefined when the chat couldn't be read; text typed after /title is passed
 * on as the user's note. */
export function request(title: Title | undefined, note: string): string {
  const trimmed = note.trim()
  const rename = `with ${renameTool}: a short, specific title that leaves out the project or repository name.`
  const current = title === undefined || title.kind === "none"
    ? `${title === undefined ? "" : "It has no title yet. "}Title it right away, before anything else, ${rename}`
    : `Its current title is "${title.title}"${title.kind === "user" ? ", which the user set" : ""}. ` +
      `If it still fits${trimmed === "" ? "" : " and suits the user's note below"}, keep it without renaming; otherwise replace it right away, before anything else, ${rename}`
  return `${requestLabel}: The user asked you to title this conversation now. ${current} ` +
    "Then say the title in one short line and carry on with whatever you were doing." +
    (trimmed === "" ? "" : `\n\nThe user added: ${trimmed}`)
}

/** Shown in a sub-agent chat without waking its agent: the rename guard stops
 * sub-agents renaming themselves. */
export const childNote = `${requestLabel}: Sub-agent conversations can't title themselves. The lead conversation that launched this one can rename it.`

/** The chat's title state, read only when it has a title; undefined when the
 * chat couldn't be read. */
async function currentTitle(ctx: Plugin.Context, sessionID: string): Promise<{ child: boolean; title: Title } | undefined> {
  try {
    const session = await ctx.session.get({ sessionID })
    const blank = session.title === undefined || session.title.trim() === ""
    const title = blank ? { kind: "none" as const } : titleState(await ctx.session.context({ sessionID }), sessionID, session.title)
    return { child: session.parentID !== undefined, title }
  } catch {
    console.warn(`Current title unavailable for /title in ${sessionID}; the request goes out without it.`)
    return undefined
  }
}

export function createTitleReminderPlugin(options: TitleReminderOptions): Plugin.Plugin {
  return {
    id: "local.title-reminder",
    async setup(ctx) {
      // Posted as a resuming synthetic update rather than a user prompt, like
      // /done, keeping the command's delivery mode.
      await ctx.command.transform(editor => {
        editor.add({
          name: "title", description: "Title this conversation now; text after it is passed on as a note",
          execute: async input => {
            const state = await currentTitle(ctx, input.sessionID)
            const child = state?.child === true
            const text = child ? childNote : request(state?.title, input.prompt.text)
            await ctx.session.synthetic({ sessionID: input.sessionID, id: recordNotice("command", input.sessionID, createMessageID(), text), text,
              description: requestDescription, metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
              delivery: input.delivery, resume: !child })
          },
        })
      })
      const warned = new Set<string>()
      // The note is saved just ahead of the user prompt and delivered with it.
      // Queued prompts are skipped for the same reason as the elapsed-time note:
      // V2 would give the note a model step of its own. Subagents are excluded
      // because only the primary agent titles sessions.
      await ctx.session.hook("prompt", async event => {
        if (event.delivery !== "steer") return
        try {
          const session = await ctx.session.get({ sessionID: event.sessionID })
          if (session.parentID !== undefined) return
          const messages = await ctx.session.context({ sessionID: event.sessionID })
          const text = reminder(messages, event.sessionID, session.title, options.revisit)
          if (text === undefined) return
          await ctx.session.synthetic({ sessionID: event.sessionID, id: createMessageID(),
            text, description: "Title reminder", resume: false })
        } catch {
          // Never block or fail the user's prompt over a missing reminder.
          if (warned.has(event.sessionID)) return
          warned.add(event.sessionID)
          console.warn(`Title reminder unavailable for ${event.sessionID}; work continues.`)
        }
      })
      return registerWrapUpContributor({
        id: "title-reminder",
        order: 10,
        async contribute({ ctx: targetCtx, sessionID }) {
          const session = await targetCtx.session.get({ sessionID })
          if (session.parentID !== undefined) return undefined
          const messages = await targetCtx.session.context({ sessionID })
          return note(titleState(messages, sessionID, session.title))
        },
      })
    },
  }
}
