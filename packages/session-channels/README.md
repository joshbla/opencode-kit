# Session channels

Agents can exchange messages after the user connects two top-level chats. Run `/channel` on Desktop, Phone, Web or TUI to open the server’s inline picker. Select **Open** beside an available chat or **Close** beside a connected one. Cancel, dismiss or let the picker expire after five minutes to leave channels unchanged. Opening a channel also completes any pending [agent request](#agent-requests) on either side.

The Desktop half supplies **Cross-server channels** in the command palette and relays messages between servers. Desktop loads it through `./gui-experimental` and may ask for `server-write` permission. It targets OpenCode's experimental Psychoscript GUI contract (introduced in 2.6) and may need rework as upstream finalizes it.

## Connecting two machines

1. Enable this version of the session-channels plugin on both OpenCode services. In Desktop, add the other machine through **Settings > Servers** and give it a recognizable name. The plugin uses Desktop's existing authenticated connections. It needs no extra port, password or server-to-server network route.
2. Start a chat on the second server in the project where it should work. Back in the first chat, run **Cross-server channels** from the Desktop palette, choose the other server and pick that chat. The same command works from a remote chat. The picker fetches the other server's chats only when selected, so a disconnected machine doesn't slow local channels.
3. Ask either agent to send a message. Each agent sees the other chat's name, server label, folder and a `remote:` ID to use for replies. These details are a snapshot from when the channel opened. Each agent works with its own machine's files and permissions. Messages carry text; the channel grants no access to the other machine's filesystem or shell.

Keep a window of the Desktop installation that opened the channel running and connected to both servers. The chats can be in the background. Desktop saves which two chats to connect and relays each message between them. Channel records survive restarts, but messages are never queued for a later connection. The sender waits up to 20 seconds for a delivery receipt. If delivery is unconfirmed, check the receiving chat before retrying. Same-server channels work without Desktop once opened.

Closing either end stops delivery. If the other server is offline or a chat was deleted, a stale entry can remain on the other side. Close that entry from its own chat before reconnecting. If a server is removed and added under a new address, close both entries and reconnect from `/channel`.

## Agent requests

An agent in a main chat can ask for a channel with the Code Mode tool `channels.request({ reason, hint?, to?, page? })`. It returns without waiting for the user's answer (after creating the question and attempting any page), and the answer arrives later as a message that wakes the chat.

**What the user sees.** A question in the requesting chat, using OpenCode's own form, so Desktop, the web UI and the TUI can all show it. It quotes the agent's reason as the agent's words and offers up to eight unarchived, unconnected chats on the same server: the chat named by `to`, then chats whose title or folder contains words from `hint`, then chats in the same folder, then the most recent. Below them are "Choose in Desktop with /channel" and "Don't connect".

- Picking a chat connects it immediately, after checking that it still exists and is unarchived.
- Typing searches titles and folders of every eligible chat; every word must match. One match connects immediately. Several, or none, ask again with the matches or an explanation.
- "Choose separately" closes the question and keeps the request open. The next channel opened for that chat completes it—for a cross-server channel, once Desktop confirms both servers attached it (a failed second attach leaves the request open). Writing in the chat instead abandons it.
- "Don't connect" or dismissing the question tells the agent, which cannot ask again until the user next writes in that chat.

**What the agent learns.** The tool's reply is the same whether or not `to` or `hint` matched anything. The other chat's title, ID and folder reach the agent only once the user connects it. Each chat can have one open request, and sub-agents cannot ask.

**Paging.** If [AFK](../afk/README.md) covers the chat, the user is paged at `soon`, or at `issue` if the agent passed that. Otherwise the user is paged only if the agent passed `page`, which suits a chat left working by itself. The page goes through the [page plugin](../page/README.md) with fixed text and the requesting chat's title, never the reason, hint or offered chats. The tool's reply says whether the user was paged, was not paged, or paging failed; the request stays open either way. OpenCode's own phone notification for the question would list the offered chats, so the plugin removes them and skips the notification if the user was paged.

**Reloads and restarts.** Requests are kept in plugin storage. OpenCode keeps the question itself in memory and cancels it when the folder unloads (by default after an hour without activity), when the chat moves or when the service stops. That is not treated as a dismissal: the question returns, without another notification, when the folder next loads. A client that lists pending questions does not load the folder by itself, so the question can appear a moment after the chat is opened.

## Behavior

- **Two-way and persistent.** A channel connects exactly two chats, whichever side opened it, and stays open until the user closes it. Channels are stored in the plugin's storage and survive service restarts.
- **Separation.** An agent sees only the chats it has an open channel with: their title, chat ID and folder. It never reads another chat's history. Only the user, through the picker or a request's question, sees other chats. Sub-agent sessions are never on a channel, so a sub-agent of a connected chat cannot use it.
- **Tools.** Every chat has the same three Code Mode tools, `channels.list`, `channels.request` and `channels.send`. Each acts only for the chat that calls it, which OpenCode supplies; a chat with no open channels has no one to list or message.
- **Delivery.** A sent message is added to the receiving chat as a synthetic message, steered in at its next step boundary and waking it if idle, the same way a message typed by the user is delivered. The text is wrapped in `<channel-message from-chat="…" chat-id="…">` and states that it comes from another agent, not from the user; the model cannot see message metadata, so the wording carries that distinction. The sender does not wait for a reply.
- **Notices.** Opening a channel adds a keyed instruction entry to both chats saying which chat they are connected to and how to treat its messages. Closing replaces it with a notice naming the chat whose channel closed. OpenCode announces both as appended updates at the next step, without starting a turn.
- **Loop limit.** A channel carries at most 10 agent messages since the user last wrote in either chat; further sends are refused until the user writes again. For remote channels the opening server counts sends in both directions. An interrupted delivery can consume a slot.
- **Deleted chats.** A same-server channel whose other chat was deleted closes itself the next time it is used or listed. Remote delivery requires both chats to exist and be unarchived.

## Prompt cache

Opening, using and closing a channel never rewrites earlier parts of either conversation's request:

- The tools stay registered at all times and are reached through Code Mode, so the provider-facing tool list never changes.
- Notices use instruction entries, which OpenCode appends as chronological system updates instead of editing the system prompt.
- Messages arrive as appended synthetic messages.

This preserves the cached prefix; it cannot prevent misses from other causes such as cache expiry, a model change or compaction.

## Limits

- Closing a channel stops future messages; messages already delivered stay in both conversations.
- The plugin is not a security boundary against an agent with unrestricted shell access, which could query the OpenCode API directly.
- Channels connect individual chats. Connecting every chat in a folder at once is not implemented.

## Files

- `index.ts` — server part: RPC methods for the picker, the three tools, the prompt hook that resets the loop limit and request cooldown, the phone notification hook, and the events behind agent requests.
- `channels.ts` — channel records, notices and delivery, behind a narrow host interface for tests.
- `remote.ts` — remote endpoints, loop limit and delivery receipts. The outbound event contains just the link and message IDs. One Desktop window claims the pending text after checking the receiving endpoint, forwards it and acknowledges delivery. A closed endpoint rejects further claims and deliveries.
- `requests.ts` — agent requests: the question, its answers, the saved state of each chat's request, and paging.
- `rpc.ts` — RPC contract used by the server part and smoke test, and checked against the Desktop half by tests.
- `gui/plugin.toml`, `gui/init.js`, `gui/tsconfig.json` — Desktop GUI half: the cross-server palette command, picker, confirmation dialog and toasts.

## Verification

- `npm test` and `npm run typecheck`: run the public repository test suite and TypeScript checks.

Automated repository checks do not launch Desktop, so they do not confirm how the
picker and dialogs look there.
