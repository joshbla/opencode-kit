import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { createMessageID, type MessageID } from "@opencode-kit/core/runtime"

type SessionID = SessionContext["sessionID"]
export const PARENT_PREFIX = "checkpoint-parent/"
export const PARENT_LABEL = "Subagent context checkpoint (OpenCode local plugin)"
type Notice = { version: 1; id: string; parentID: string; text: string; attempted: boolean }

export function parentReminder(childID: string, agent: string, tokens: number, nested: boolean): string {
  const head = `${PARENT_LABEL}: Your ${agent} subagent (sessionID: ${childID}) has reached approximately ${tokens.toLocaleString("en-US")} tokens of context, around where sessions typically end. This is a strong suggestion, not a limit; running somewhat past it to finish the current work is normal. `
  // Nested advisories are parked until a genuine parent wake.
  if (nested) return head + "If it is still running, decide whether to let it continue or cancel it with subagent_cancel and hand off to a fresh session. If it has finished, prefer a fresh session over resuming it for further work. Do not duplicate unfinished work."
  return head + "Decide whether to let it continue or cancel it with subagent_cancel and hand off to a fresh session. Native subagents always run in the background and report when idle. A report can be interim while background work continues. Do not duplicate unfinished work."
}

/** Tells the parent that a child has used its one compaction. Nothing needs deciding, so it wakes nobody. */
export function compactedReminder(childID: string, agent: string): string {
  return `${PARENT_LABEL}: Your ${agent} subagent (sessionID: ${childID}) has compacted its context and carries on. It has no compaction left and has been told to finish the work in progress and report. Nothing needs doing now; for substantial further work, prefer a fresh session over resuming it.`
}

/** One durable notice per child and kind: its size, or that it `compacted`. Native owns all delegation scheduling. */
export function parentNotifier(ctx: Plugin.Context) {
  const warned = new Set<string>()
  return async (childID: SessionID, parentID: SessionID, agent: string, about: number | "compacted") => {
    try {
      const key = `${PARENT_PREFIX}${childID}${about === "compacted" ? "/compacted" : ""}`
      const stored = await ctx.storage.get(key)
      const parent = await ctx.session.get({ sessionID: parentID })
      const nested = parent.parentID !== undefined
      let note: Notice
      if (stored === undefined) {
        note = { version: 1, id: createMessageID(), parentID, text: about === "compacted" ? compactedReminder(childID, agent) : parentReminder(childID, agent, about, nested), attempted: false }
        await ctx.storage.set(key, note)
      } else {
        const value = stored as Notice
        if (value.version !== 1 || typeof value.id !== "string" || value.parentID !== parentID || typeof value.text !== "string" || typeof value.attempted !== "boolean")
          throw new Error("Invalid parent checkpoint state")
        note = value
      }
      if (note.attempted) return
      // Native delegation never blocks in 2.3. Root advisories wake promptly;
      // nested advisories are parked until the parent's next genuine wake.
      await ctx.session.synthetic({ sessionID: parentID, id: note.id as MessageID,
        text: note.text, description: about === "compacted" ? "Subagent compacted its context" : "Subagent context checkpoint", resume: about !== "compacted" && !nested })
      await ctx.storage.set(key, { ...note, attempted: true })
    } catch {
      if (warned.has(childID)) return
      warned.add(childID)
      console.warn(`Parent context checkpoint unavailable for ${childID}; work continues.`)
    }
  }
}
