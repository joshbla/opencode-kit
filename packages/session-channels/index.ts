import { randomUUID } from "node:crypto"
import { withKitMetadata } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { setTimeout as delay } from "node:timers/promises"
import { Plugin } from "@opencode/plugin"
import { isAutomation } from "@opencode-kit/core/automation-prompt"
import {
  candidates,
  topLevel,
  ChannelError,
  closeChannel,
  openChannel,
  openPeers,
  sendMessage,
  userPrompted,
} from "./channels.ts"
import { Channels } from "./rpc.ts"
import { remoteChannels } from "./remote.ts"
import { channelRequests, type RequestHost, type RequestInput } from "./requests.ts"

// The RPC schemas validate inputs before a handler runs.
type Pair = { sessionID: string; peerID: string }
type Refuse = (type: "refused", message: string, data: Record<string, never>) => unknown

// Expected refusals reach the Desktop picker as the declared error, with a readable message.
async function refusing<T>(work: () => Promise<T>, refuse: Refuse): Promise<T> {
  try {
    return await work()
  } catch (cause) {
    if (cause instanceof ChannelError) return refuse("refused", cause.message, {}) as never
    throw cause
  }
}

export default Plugin.define({
  id: "session-channels",
  async setup(ctx) {
    const host: RequestHost = ctx
    const lifetime = new AbortController()

    const remote = remoteChannels(host, event => registration.events.emit("outbound", event))
    const requests = channelRequests(host, { directory: ctx.location.directory, signal: lifetime.signal, remotePeers: remote.list })
    // The channel is already open, so a failure to finish the request behind it must not fail the RPC.
    const report = (work: Promise<unknown>) => work.catch(error => {
      if (!lifetime.signal.aborted) console.warn(`Channel request update failed: ${String(error)}`)
    })
    const open = async (sessionID: string, peerID: string) => {
      const peer = await openChannel(host, sessionID, peerID)
      await report(requests.opened(sessionID, peerID))
      return peer
    }
    const handler = <I, O>(run: (input: I) => Promise<O>) =>
      (input: unknown, { error }: { error: Refuse }) => refusing(() => run(input as I), error)
    const registration = await ctx.rpc.register(Channels, {
      candidates: (input, { error }) => refusing(() => remote.candidates((input as { sessionID: string }).sessionID), error),
      catalog: handler(remote.catalog),
      attach: handler(remote.attach),
      confirm: handler(async (input: { sessionID: string; link: string }) => {
        await report(requests.confirmed(input.sessionID, input.link))
        return {}
      }),
      detach: handler(remote.detach),
      check: handler(remote.check),
      claim: handler(remote.claim),
      receive: handler(remote.receive),
      ack: handler(remote.ack),
      open: (input, { error }) => {
        const { sessionID, peerID } = input as Pair
        return refusing(() => open(sessionID, peerID), error)
      },
      close: (input, { error }) => {
        const { sessionID, peerID } = input as Pair
        return refusing(() => closeChannel(host, sessionID, peerID), error)
      },
    })

    // Only the issuing location can consume a choice, and only once. Picker
    // cancellation is independent of an agent's outstanding channel request.
    const pickers = new Map<string, { sessionID: string; timer: ReturnType<typeof setTimeout>; choose: (value: unknown) => Promise<void>; reconcile: (cancelIfPending: boolean) => Promise<void> }>()
    function take(id: string, sessionID: string) {
      const picker = pickers.get(id)
      if (picker === undefined || picker.sessionID !== sessionID) return
      clearTimeout(picker.timer)
      pickers.delete(id)
      return picker
    }
    const notice = async (sessionID: string, text: string) => {
      await ctx.session.synthetic({
        sessionID, id: recordNotice("command", sessionID, createMessageID(), text), text,
        description: text, resume: false,
        metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
      })
    }
    await ctx.command.transform(editor => editor.add({
      name: "channel", description: "Open or close a channel to another chat on this server",
      async execute({ sessionID }) {
        try {
          await topLevel(host, sessionID)
          const found = await candidates(host, sessionID)
          const choices = [
            ...found.open.map(chat => ({ chat, action: "Close" })),
            ...found.others.map(chat => ({ chat, action: "Open" })),
          ]
          if (!choices.length) return notice(sessionID, "There are no other chats to connect on this server.")
          const id = `frm_picker${randomUUID().replaceAll("-", "")}`
          const choose = async (value: unknown) => {
            const choice = choices.find(({ action, chat }) => `${action}:${chat.id}` === value)
            if (!choice) return
            try {
              if (choice.action === "Open") await open(sessionID, choice.chat.id)
              else await closeChannel(host, sessionID, choice.chat.id)
            } catch (error) {
              if (error instanceof ChannelError) return notice(sessionID, error.message)
              throw error
            }
            await notice(sessionID, choice.action === "Open" ? "Channel opened." : "Channel closed.")
          }
          const reconcilePicker = async (pickerID: string, pickerSessionID: string, cancelIfPending: boolean) => {
            if (!pickers.has(pickerID)) return
            let state: { readonly status: string; readonly answer?: Record<string, unknown> } | undefined
            try {
              state = (await ctx.session.form.get({ sessionID: pickerSessionID, formID: pickerID })).state
            } catch {
              if (!cancelIfPending) return
            }
            if (state?.status === "answered") {
              const picker = take(pickerID, pickerSessionID)
              if (picker) await picker.choose(state.answer?.chat)
              return
            }
            if (state?.status === "cancelled") {
              take(pickerID, pickerSessionID)
              return
            }
            if (!cancelIfPending) return
            try {
              await ctx.session.form.cancel({ sessionID: pickerSessionID, formID: pickerID })
              take(pickerID, pickerSessionID)
            } catch {
              // If the user answered right before cancel ran, check form state once before dropping the picker.
              try {
                const after = (await ctx.session.form.get({ sessionID: pickerSessionID, formID: pickerID })).state
                if (after.status === "answered") {
                  const picker = take(pickerID, pickerSessionID)
                  if (picker) await picker.choose(after.answer.chat)
                  return
                }
              } catch {}
              take(pickerID, pickerSessionID)
            }
          }
          const timer = setTimeout(() => {
            void report(reconcilePicker(id, sessionID, true))
          }, 5 * 60_000)
          pickers.set(id, { sessionID, timer, choose, reconcile: (cancelIfPending: boolean) => reconcilePicker(id, sessionID, cancelIfPending) })
          try {
            await ctx.session.form.create({
              sessionID, id, title: "Channels on this server", metadata: { kind: "question" },
              fields: [{
                key: "chat", type: "string", title: "Open or close a channel", required: true,
                description: "Choose a chat within five minutes. Open channels let both agents exchange messages.",
                options: [
                  ...choices.map(({ action, chat }) => ({ value: `${action}:${chat.id}`, label: `${action}: ${chat.title}`, description: chat.directory })),
                  { value: "cancel", label: "Cancel" },
                ],
              }],
            })
          } catch (error) {
            take(id, sessionID)
            throw error
          }
        } catch (error) {
          if (error instanceof ChannelError) return notice(sessionID, error.message)
          throw error
        }
      },
    }))

    // The tools stay registered in every chat so the tool list never changes;
    // a chat without open channels simply has no one to list or message.
    await ctx.tool.transform(editor => {
      editor.namespace({
        name: "channels",
        description: "Messages between chats the user has connected with a channel. Request a channel when another chat would help; the user picks which.",
      })
      editor.add({
        name: "list",
        description: "List the chats this chat has an open channel with. Only the user can open or close channels; ask for one with channels.request.",
        input: { type: "object", properties: {}, additionalProperties: false },
        options: { namespace: "channels", codemode: true },
        execute: async (_input, context) => {
          const peers = (await Promise.all([openPeers(host, context.sessionID), remote.list(context.sessionID)])).flat()
          if (peers.length === 0) return { content: "This chat has no open channels." }
          return {
            content: peers.map(peer => `- "${peer.title}" (chat ID ${peer.id}, folder ${peer.directory})`).join("\n"),
          }
        },
      })
      editor.add({
        name: "request",
        description:
          "Ask the user to connect this chat to another chat. They choose the chat in a question shown here. Returns without waiting for their answer; their answer arrives later as a message, which names the chat only if they connect one. " +
          "The user is paged automatically while AFK, so don't also use the page tool. Main chats only, one request at a time; after a refusal, wait until the user writes here.",
        input: {
          type: "object",
          properties: {
            reason: { type: "string", description: "One line, under 200 characters, shown to the user: what you need from the other chat." },
            hint: { type: "string", description: "Words likely in the other chat's title or folder, used to order the user's choices." },
            to: { type: "string", description: "Chat ID to offer first, if you already know it." },
            page: {
              type: "string",
              enum: ["soon", "issue"],
              description: "Page the user even if they aren't marked AFK, for example when they left you working on your own. issue = a real problem needing prompt attention.",
            },
          },
          required: ["reason"],
          additionalProperties: false,
        },
        options: { namespace: "channels", codemode: true },
        execute: async (input, context) => {
          try {
            return { content: await requests.request(context.sessionID, input as RequestInput) }
          } catch (error) {
            if (error instanceof ChannelError) return { content: error.message }
            throw error
          }
        },
      })
      editor.add({
        name: "send",
        description:
          "Send a message to a chat this chat has an open channel with. Delivery doesn't wait for a reply; any reply arrives later as a channel message.",
        input: {
          type: "object",
          properties: {
            to: { type: "string", description: "Chat ID of the receiving chat, from channels.list." },
            text: { type: "string", description: "The message." },
          },
          required: ["to", "text"],
          additionalProperties: false,
        },
        options: { namespace: "channels", codemode: true },
        execute: async (input, context) => {
          const { to, text } = input as { to: string; text: string }
          try {
            return { content: to.startsWith("remote:")
              ? await remote.send(context.sessionID, to, text)
              : await sendMessage(host, context.sessionID, to, text) }
          } catch (error) {
            if (error instanceof ChannelError) return { content: error.message }
            throw error
          }
        },
      })
    })

    await ctx.session.hook("prompt", async event => {
      if (isAutomation(event.metadata)) return
      await Promise.all([
        userPrompted(host, event.sessionID),
        remote.prompted(event.sessionID),
        requests.prompted(event.sessionID),
      ])
    })
    await ctx.experimental.push.hook("send", async event => {
      // A user-initiated picker doesn't need a push containing other chat titles.
      if (event.type === "form" && event.id.startsWith("frm_picker")) event.skip = true
      else await requests.push(event)
    })

    // Setup must finish before the folder can serve the session calls that resuming makes, so this runs behind it.
    void (async () => {
      while (!lifetime.signal.aborted) {
        const events = ctx.event.subscribe({
          signal: lifetime.signal, types: ["form.replied", "form.cancelled", "location.shutdown", "session.moved", "session.deleted"],
        })
        void report(requests.resume())
        for (const picker of [...pickers.values()]) void report(picker.reconcile(false))
        try {
          for await (const event of events) {
            if (event.type === "form.replied" || event.type === "form.cancelled") {
              const picker = take(event.data.id, event.data.sessionID)
              if (picker && event.type === "form.replied") void report(picker.choose(event.data.answer.chat))
            }
            void report(requests.handle(event))
          }
        } catch (error) {
          if (!lifetime.signal.aborted) console.warn(`Channel request events stopped: ${String(error)}`)
        }
        await delay(1000, undefined, { signal: lifetime.signal }).catch(() => {})
      }
    })()
    return () => {
      lifetime.abort()
      for (const picker of pickers.values()) clearTimeout(picker.timer)
      pickers.clear()
    }
  },
})
