import type { Plugin } from "@opencode/plugin"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import type { CommandForms } from "@opencode-kit/core/command-form"
import { withKitMetadata } from "@opencode-kit/core/messages"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { createMessageID } from "@opencode-kit/core/runtime"
import { errorText, type service } from "./handoff.ts"

type Service = Pick<ReturnType<typeof service>, "command" | "overview">

/** `/handoff`: runs its argument, or asks with a form when there is none and the chat can set handoffs. */
export function handoffCommand(ctx: Pick<Plugin.Context, "session">, api: Service, forms: Pick<CommandForms, "open">) {
  async function notice(sessionID: CommandInvocation["sessionID"], text: string) {
    await ctx.session.synthetic({
      sessionID, id: recordNotice("command", sessionID, createMessageID(), text), text,
      description: text.split("\n")[0]!, resume: false,
      metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
    })
  }
  async function run(sessionID: CommandInvocation["sessionID"], argument: string) {
    let text: string
    try { text = await api.command(sessionID, argument) }
    catch (cause) { text = errorText(cause) }
    await notice(sessionID, text)
  }
  return async ({ sessionID, prompt }: Pick<CommandInvocation, "sessionID" | "prompt">) => {
    if (prompt.text.trim() !== "") return run(sessionID, prompt.text)
    try {
      const { configurable, enabled, text } = await api.overview(sessionID)
      if (!configurable) return await run(sessionID, prompt.text)
      await forms.open({
        sessionID, title: "Session handoff",
        field: {
          key: "action", title: "Handoff allowance", custom: true,
          description: `${text} Choose how many handoffs to allow, or type any positive number.`,
          options: [
            { value: "3", label: "Allow 3 handoffs" },
            { value: "5", label: "Allow 5 handoffs" },
            { value: "1", label: "Allow 1 handoff" },
            { value: "10", label: "Allow 10 handoffs" },
            ...(enabled ? [{ value: "off", label: "Turn handoffs off" }] : []),
            { value: "status", label: "Show full status" },
            { value: "cancel", label: "Cancel" },
          ],
        },
        onAnswer: value => run(sessionID, value),
      })
    } catch (cause) { await notice(sessionID, errorText(cause)) }
  }
}
