import { withKitMetadata } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { Plugin } from "@opencode/plugin"
import { registerHarnessCompactionObserver } from "@opencode-kit/core/harness-runtime"
import { includedChildrenOf } from "../context-checkpoint.ts"
import { errorText, ManualCompactionError, provideCompaction, service, transcriptDirectory } from "./compaction.ts"
import { AgentCompaction } from "./rpc.ts"
import { sections } from "./summary.ts"

export default Plugin.define({
  id: "agent-compaction",
  async setup(ctx) {
    const includedChildren = includedChildrenOf(ctx.options)
    const api = service(ctx, transcriptDirectory(ctx.options), includedChildren)
    await ctx.rpc.register(AgentCompaction, {
      command: async (input, { error }) => {
        const { sessionID, argument } = input as { sessionID: string; argument: string }
        try { return await api.command(sessionID, argument) }
        catch (cause) { return error("refused", errorText(cause), {}) }
      },
      record: async input => await api.statusRecord((input as { sessionID: string }).sessionID),
      state: async input => await api.state((input as { sessionID: string }).sessionID),
      compactOverdue: async input => {
        const { sessionID, messageID } = input as { sessionID: string; messageID: string }
        return await api.compactOverdue(sessionID, messageID)
      },
      inherit: async input => {
        const { previousSessionID, sessionID } = input as { previousSessionID: string; sessionID: string }
        return await api.inherit(previousSessionID, sessionID)
      },
    })
    await ctx.command.transform(editor => editor.add({
      name: "compaction", description: "/compaction [status] for history, /compaction <n> to allow n more, or /compaction off",
      async execute({ sessionID, prompt }) {
        let text: string
        try { text = await api.command(sessionID, prompt.text) }
        catch (cause) { text = errorText(cause) }
        await ctx.session.synthetic({
          sessionID, id: recordNotice("command", sessionID, createMessageID(), text), text,
          description: text.split("\n")[0]!, resume: false,
          metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
        })
      },
    }))
    await ctx.tool.transform(editor => editor.add({
      name: "session_compact",
      description: `Compact this chat and carry on in it, if the user has enabled compaction. covers is one line naming the work being compacted. In Gemini (Antigravity) chats give only covers: Antigravity writes the summary. In all others summary is required: the full Markdown summary that replaces the conversation, with exactly these seven headings, none left empty: ${sections.map(([title]) => `"## ${title}"`).join(", ")}.`,
      input: {
        type: "object",
        properties: {
          covers: { type: "string", minLength: 1, maxLength: 300 },
          summary: { type: "string", minLength: 1 },
        },
        required: ["covers"],
        additionalProperties: false,
      },
      options: { codemode: true },
      execute: async (input, context) => {
        try { return { content: await api.request(input as { covers: string; summary?: string }, context) } }
        catch (cause) { return { content: errorText(cause) } }
      },
    }))
    // A rejected session hook ends the agent's turn, so failures are logged and the work goes on. Only the user's own
    // `/compact` without a summary is stopped, because OpenCode would otherwise compact with its default one.
    await ctx.session.hook("compaction", async event => {
      try { await api.compacting(event) }
      catch (cause) {
        if (cause instanceof ManualCompactionError) throw cause
        console.warn(`Compaction history could not be recorded for ${event.sessionID}.`)
      }
    })
    await ctx.session.hook("experimental.step", async event => {
      try { await api.stepping(event) }
      catch { console.warn(`Compaction record could not be delivered to ${event.sessionID}; it is retried before the next step.`) }
    })
    await ctx.session.hook("fork", async event => {
      try { await api.forked(event.sessionID) }
      catch { console.warn(`Compaction history could not be copied to forked session ${event.sessionID}.`) }
    })
    // These outlive this location's hooks, so they come last: a setup that fails earlier leaves none behind.
    const withdraw = provideCompaction(ctx, transcriptDirectory(ctx.options), includedChildren)
    const unobserve = registerHarnessCompactionObserver({ onCompacted: api.harnessCompacted, onFailed: api.harnessCompactionFailed })
    return () => { withdraw(); unobserve() }
  },
})
