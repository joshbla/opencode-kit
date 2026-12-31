import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"

type SessionID = SessionContext["sessionID"]

export const refusal = "Subagents may rename only the subagents they launched (and theirs). " +
  "This session's title belongs to its parent; nothing was renamed."

// Hooks retain this registry ID in 2.4.1; Code Mode calls the tool at
// `tools.opencode.session.rename`. The display path is not the hook ID.
export const RENAME_TOOL = "opencode_session_rename"

export function createRenameGuardPlugin(): Plugin.Plugin {
  return {
    id: "local.rename-guard",
    async setup(ctx) {
      // A primary conversation is unrestricted. A subagent may rename only sessions
      // below it: never itself, its ancestors or another branch.
      await ctx.tool.hook("execute.before", async event => {
        if (event.tool !== RENAME_TOOL) return
        const caller = await ctx.session.get({ sessionID: event.sessionID })
        if (caller.parentID === undefined) return
        const input = event.input
        const requested = input !== null && typeof input === "object" ? (input as { sessionID?: unknown }).sessionID : undefined
        if (requested === undefined || requested === event.sessionID) throw new Error(refusal)
        if (typeof requested !== "string") throw new Error("Invalid session_rename sessionID.")
        const seen = new Set<string>()
        let parentID = (await ctx.session.get({ sessionID: requested as SessionID })).parentID
        while (parentID !== undefined && !seen.has(parentID)) {
          if (parentID === event.sessionID) return
          seen.add(parentID)
          parentID = (await ctx.session.get({ sessionID: parentID })).parentID
        }
        throw new Error(refusal)
      })
    },
  }
}
