import type { Plugin } from "@opencode/plugin"
import { collectWrapUpContributions } from "@opencode-kit/core/capabilities"
import { withKitMetadata, WRAP_UP_LABEL } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { label as titleLabel, note as titleReminder, titleState } from "@opencode-kit/core/title-state"

export const label = WRAP_UP_LABEL
export const description = "Session wrap-up"

const body = `The user is done with this session and closing it now, probably for good, though they may come back to it later. Wrap it up so nothing is lost or left running, and so the user or another agent could pick the work up from the repository alone, without this chat.

Don't start new work or expand scope. Bring whatever is in progress to a safe stopping point; if something can't be finished quickly, stop it cleanly and record where it stands instead.

Go through the loose ends, as far as they apply to this session:

- Running work: settle, cancel or drop your sub-agents and complete your own orchestration assignment. Stop background shells, dev servers, browsers, Review-pane tabs and other processes you started. Leave anything you didn't start alone.
- Git: check every repository and worktree this session touched for uncommitted, unpushed or unpublished changes.
- Worktrees: clean up your own task's worktrees and branches under the Finishing rules once they qualify. If they don't, leave them and say what's holding them.
- Records: reconcile TODO.md and any effort plan (remaining work, the next useful step, blockers, decisions needed; remove what's done), and update the documentation for anything that changed or was learned. Anything that matters later but lives only in this chat should be written down.
- Scratch: remove temporary files you created that aren't worth keeping.
- Inefficiencies: log any process or resource inefficiency you noticed in this session and haven't logged yet with the efficiency tool.
- Anything else a careful engineer would tie off before walking away.

Then finish with a short closing report:

- What's done and verified.
- What's left in place and why, with paths.
- What the user needs to do themselves, such as restarts, sign-ins, confirmations in the app or approvals.
- Open questions, all together.

Skip any part with nothing in it. If nothing needs the user, say so plainly so they know they can close the session.`

/** The wrap-up request, with what is still running from the chat and the title
 * reminder's note for a main chat; text typed after /done is passed on as the
 * user's note. */
export function wrapUp(note: string, title: string | undefined, running?: string, contributions: readonly string[] = []): string {
  const trimmed = note.trim()
  const sections = [
    ...(running === undefined ? [] : [running]),
    ...(title === undefined ? [] : [title]),
    ...contributions,
  ]
  return `${label}: ${body}${sections.map(section => `\n\n${section}`).join("")}${trimmed === "" ? "" : `\n\nThe user added: ${trimmed}`}`
}

/** Lists long-lived processes still running from the chat's tree; undefined leaves the line out. */
export type RunningNote = (ctx: Plugin.Context, sessionID: string) => Promise<string | undefined>

/** The title note for a main chat; sub-agents don't title sessions. A failure
 * leaves the note out rather than blocking the wrap-up. */
async function titleNote(ctx: Plugin.Context, sessionID: string): Promise<string | undefined> {
  try {
    const session = await ctx.session.get({ sessionID })
    if (session.parentID !== undefined) return undefined
    const messages = await ctx.session.context({ sessionID })
    return titleReminder(titleState(messages, sessionID, session.title))
  } catch {
    console.warn(`Title note unavailable for /done in ${sessionID}; the wrap-up continues without it.`)
    return undefined
  }
}

export function createDonePlugin(running?: RunningNote): Plugin.Plugin {
  return {
    id: "local.done",
    async setup(ctx) {
      await ctx.command.transform(editor => {
        editor.add({
          name: "done", description: "Wrap up this session: settle work, clean up, record what's left; text after it is passed on as a note",
          execute: async input => {
            const [contributions, injectedRunning] = await Promise.all([
              collectWrapUpContributions({ ctx, sessionID: input.sessionID }),
              running?.(ctx, input.sessionID),
            ])
            const hasTitle = contributions.some(item => item.startsWith(`${titleLabel}:`))
            const title = hasTitle ? undefined : await titleNote(ctx, input.sessionID)
            const processes = injectedRunning !== undefined && !contributions.includes(injectedRunning) ? injectedRunning : undefined
            const text = wrapUp(input.prompt.text, title, processes, contributions)
            await ctx.session.synthetic({
              sessionID: input.sessionID,
              id: recordNotice("command", input.sessionID, createMessageID(), text),
              text,
              description,
              metadata: withKitMetadata(undefined, { kind: "wrap-up", origin: "command" }),
              delivery: input.delivery,
              resume: true,
            })
          },
        })
      })
    },
  }
}
