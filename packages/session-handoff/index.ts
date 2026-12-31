import { withKitMetadata } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { Plugin } from "@opencode/plugin"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import type { Plugin as NativePlugin } from "@opencode/plugin/effect"
import { Effect } from "effect"
import { isAutomation } from "@opencode-kit/core/automation-prompt"
import { errorText, service } from "./handoff.ts"
import { Handoff } from "./rpc.ts"

const plugin: NativePlugin.Plugin = {
  id: "session-handoff",
  effect: native => Effect.gen(function* () {
    let api: ReturnType<typeof service>
    yield* fromPromise(Plugin.define({ id: "session-handoff", async setup(ctx) {
      const rpc = await ctx.rpc.register(Handoff, { record: async input => {
        const found = await api.find((input as { sessionID: string }).sessionID)
        return found === undefined ? "Handoff is off." : JSON.stringify(found.chain)
      }, command: async (input, { error }) => {
        const { sessionID, argument } = input as { sessionID: string; argument: string }
        try { return await api.command(sessionID, argument) }
        catch (cause) { return error("refused", errorText(cause), {}) }
      } })
      api = service(ctx, async event => { await rpc.events.emit("opened", event) })
      await ctx.command.transform(editor => editor.add({
        name: "handoff", description: "/handoff [status] for history, /handoff <n> to allow n more, or /handoff off",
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
        name: "session_handoff",
        description: "Continue long work proactively in a fresh top-level chat only when the user enabled handoffs, the plan is current, all descendants have finished and no background work remains. Supply a short pointer to existing documentation, never the successor's role, scope or orchestration scale. On completion, a documented stop, a decision needing the user or any refusal, stop and page the user.",
        input: { type: "object", properties: { note: { type: "string", minLength: 1, maxLength: 4000 } }, required: ["note"], additionalProperties: false },
        options: { codemode: true },
        execute: async (input, context) => {
          try { return { content: await api.transfer(context.sessionID, (input as { note: string }).note, context) } }
          catch (cause) { return { content: errorText(cause) } }
        },
      }))
      const lifetime = new AbortController()
      await ctx.session.hook("prompt", async event => { if (!isAutomation(event.metadata)) await api.prompted(event.sessionID) })
      void (async () => {
        for await (const event of ctx.event.subscribe({ signal: lifetime.signal, types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] })) {
          try { await api.observe(event.data.sessionID, event.type === "session.execution.started") }
          catch { console.warn("Handoff telemetry could not observe an execution event.") }
        }
      })().catch(() => { if (!lifetime.signal.aborted) console.warn("Handoff telemetry subscription stopped.") })
      return () => lifetime.abort()
    } })).effect(native)
    // Stop only the handed-off run's continuation. A bare interrupt counts as a
    // shutdown, which leaves OpenCode's execution claim in place, so the next
    // service restart would resume the chat. session.interrupt first makes it a
    // user interruption that settles the turn. The stop gate is persisted so a
    // restart before that boundary (or an unsettled older predecessor) stays
    // stopped too; a genuine prompt or a later /done clears the gate, while the
    // durable chain record still rejects duplicate predecessor handoff.
    yield* native.session.hook("context", event => Effect.gen(function* () {
      const stop = yield* Effect.promise(() => api.shouldStop(event.sessionID, event.messages))
      if (!stop) return
      yield* native.session.interrupt({ sessionID: event.sessionID, resume: false }).pipe(Effect.orDie)
      return yield* Effect.interrupt
    }))
  }),
}
export default plugin
