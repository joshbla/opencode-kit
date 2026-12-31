import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { Schema } from "effect"

type SessionID = SessionContext["sessionID"]

export const description = "Cancel a running subagent by the sessionID the subagent tool returned. Only subagents launched from the current session can be cancelled. " +
  "Interrupts the current run immediately; this is not a graceful pause. The session and recorded history remain available for a follow-up through subagent with the same sessionID. " +
  "A background run returns a cancelled notice. Cancellation preserves existing retention and keep-warm decisions."

export function createSubagentCancelPlugin(): Plugin.Plugin {
  return {
    id: "local.subagent-cancel",
    async setup(ctx) {
      await ctx.tool.transform(tools => {
        tools.add({
          name: "subagent_cancel",
          description,
          input: Schema.Struct({ sessionID: Schema.String.annotate({ description: "The subagent's session ID (ses_...)" }) }),
          options: { codemode: false },
          async execute({ sessionID }, context) {
            const id = sessionID as SessionID
            const child = await ctx.session.get({ sessionID: id })
            if (child.parentID !== context.sessionID)
              return { content: `Session ${sessionID} is not a subagent of this session; nothing was cancelled.` }
            const result = await ctx.session.interrupt({ sessionID: id })
            return { content: result.interrupted ? `Subagent ${sessionID} was cancelled.` : `Subagent ${sessionID} was not running; nothing was cancelled.` }
          },
        })
      })
    },
  }
}
