import { createCommandForms } from "@opencode-kit/core/command-form"
import { withKitMetadata } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { setTimeout as delay } from "node:timers/promises"
import { Plugin } from "@opencode/plugin"
import { registerHarnessCompactionObserver } from "@opencode-kit/core/harness-runtime"
import { includedChildrenOf } from "../context-checkpoint.ts"
import { errorText, ManualCompactionError, provideCompaction, service, transcriptDirectory } from "./compaction.ts"
import { createIdleScheduler, idleOption, idlePolicy } from "./idle.ts"
import { AgentCompaction } from "./rpc.ts"
import { sections } from "./summary.ts"

export default Plugin.define({
  id: "agent-compaction",
  async setup(ctx) {
    const includedChildren = includedChildrenOf(ctx.options)
    const api = service(ctx, transcriptDirectory(ctx.options), includedChildren, idleOption(ctx.options))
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
    const forms = await createCommandForms(ctx, { prefix: "frm_cmd_compaction_" })
    const notice = async (sessionID: string, text: string) => {
      await ctx.session.synthetic({
        sessionID, id: recordNotice("command", sessionID, createMessageID(), text), text,
        description: text.split("\n")[0]!, resume: false,
        metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
      })
    }
    const run = async (sessionID: string, argument: string) => {
      let text: string
      try { text = await api.command(sessionID, argument) }
      catch (cause) { text = errorText(cause) }
      await notice(sessionID, text)
    }
    await ctx.command.transform(editor => editor.add({
      name: "compaction", description: "/compaction to choose, /compaction <n> to allow n more, /compaction status for history, /compaction idle on or off, or /compaction off",
      async execute({ sessionID, prompt }) {
        if (prompt.text.trim() !== "") return run(sessionID, prompt.text)
        try {
          if ((await ctx.session.get({ sessionID })).parentID !== undefined) return await run(sessionID, prompt.text)
          const { enabled, idle, text } = await api.overview(sessionID)
          await forms.open({
            sessionID, title: "Compaction",
            field: {
              key: "action", title: "Compaction allowance", custom: true,
              description: `${text} Choose how many compactions to allow before handoff, or type any positive number.`,
              options: [
                { value: "2", label: "Allow 2 compactions" },
                { value: "1", label: "Allow 1 compaction" },
                { value: "3", label: "Allow 3 compactions" },
                { value: "5", label: "Allow 5 compactions" },
                idle ? { value: "idle off", label: "Turn idle compaction off" } : { value: "idle on", label: "Turn idle compaction on" },
                ...(enabled || idle ? [{ value: "off", label: "Turn all compaction off" }] : []),
                { value: "status", label: "Show full status" },
                { value: "cancel", label: "Cancel" },
              ],
            },
            onAnswer: value => run(sessionID, value),
          })
        } catch (cause) { await notice(sessionID, errorText(cause)) }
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
    // `/compact` or an idle compaction without a summary is stopped, because OpenCode would otherwise compact with its default one.
    let scheduler: ReturnType<typeof createIdleScheduler> | undefined
    await ctx.session.hook("compaction", async event => {
      scheduler?.onCompacting(event.sessionID)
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
    await ctx.session.hook("experimental.idle", event => { scheduler?.onIdle(event) })
    await ctx.session.hook("prompt", event => { scheduler?.onPrompt(event.sessionID) })
    // These outlive this location's hooks, so they come last: a setup that fails earlier leaves none behind.
    const withdraw = provideCompaction(ctx, transcriptDirectory(ctx.options), includedChildren)
    const unobserve = registerHarnessCompactionObserver({ onCompacted: api.harnessCompacted, onFailed: api.harnessCompactionFailed })
    const idle = createIdleScheduler({ directory: ctx.location.directory, ...idlePolicy(ctx, api.idleEnabled), compact: api.compactIdle })
    scheduler = idle
    const lifetime = new AbortController()
    void (async () => {
      while (!lifetime.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ signal: lifetime.signal, types: ["session.execution.started", "session.execution.succeeded", "session.inbox.enqueued", "session.inbox.delivered"] })) {
            if (event.type === "session.execution.started") idle.onExecutionStarted(event.data.sessionID)
            else if (event.type === "session.execution.succeeded") void idle.onExecutionSucceeded(event.data.sessionID)
            else if (event.type === "session.inbox.enqueued") idle.onInboxEvent(event.data.sessionID, event.data.inboxID, "enqueued")
            else if (event.type === "session.inbox.delivered") idle.onInboxEvent(event.data.sessionID, event.data.inboxID, "delivered")
          }
        } catch (error) { if (!lifetime.signal.aborted) console.warn(`Idle compaction's events stopped: ${String(error)}`) }
        await delay(1000, undefined, { signal: lifetime.signal }).catch(() => {})
      }
    })()
    return async () => { lifetime.abort(); idle.dispose(); withdraw(); unobserve(); await forms.dispose() }
  },
})
