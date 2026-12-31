# V2 AFK commands

`/afk` tells main conversations that the user is away, so agents page the user instead of writing questions into a chat nobody is reading. It covers either the conversation it is run in or, with `all`, every main conversation on the computer, including ones started later. The user can still send messages while AFK, for example to check in from the phone or while passing the computer, without turning it off; only `/afk back` or `/afk back all` does. Agents are told this explicitly, so they neither take a message as a return nor keep paging about something the message already answered.

## Commands

- `/afk` on its own opens a form in the conversation showing the current state, with the likeliest change first and a field for a custom note. It works in clients that cannot add arguments to a picked command, such as the iOS app, and expires after five minutes. In a sub-agent conversation it turns AFK on there directly.
- `/afk <note>` turns AFK on for this conversation only.
- `/afk back` turns it off for this conversation only. While `/afk all` is on, this exempts the conversation and leaves the others away.
- `/afk all` turns AFK on for every main conversation, current and future. It replaces any per-conversation choice, including earlier exemptions.
- `/afk back all` turns AFK off everywhere, including conversations set individually. `/afk all back` does the same.

Text after `/afk` or `/afk all`, or typed into the form, is treated the same way. It is passed on as a note, collapsed to one line: `/afk all lunch, back around 3`. Only the exact texts `back`, `back all` and `all back` turn AFK off; anything else is a note, so `/afk all back all` sets the note "back all" everywhere and `/afk back around 3` sets the note "back around 3". Running a command again replaces the note; `/afk all` with no text removes it everywhere. A conversation's own `/afk` note wins over the `all` note. `all` and `back` are case-insensitive.

No command or form answer starts a model turn. Each change leaves a confirmation in the conversation it was run in, collapsed under Desktop's Updates heading as `AFK on`, `AFK off`, `AFK on everywhere` or `AFK off everywhere`. The model in that conversation also sees it.

## What agents are told

> AFK (OpenCode local plugin): The user is away from the computer and left this note: "back around 3". Only the user's /afk command changes this: a message from the user does not mean they are back. While away they may check in from their phone, or pass by the computer, and send a message. Answer it in this conversation, do not page them about anything that message already answered, and keep treating them as away afterwards: anything else written here may go unseen until they return. When the user must act or decide before the work can go well, page them with the page tool, putting every open question in one page, and keep going with all the work that does not depend on their answer. This applies until a notice from this plugin says the user is back; a message saying so does not count.

> AFK (OpenCode local plugin): The user is back and reading this conversation again. The earlier away notice no longer applies.

The note clause is left out when there was no note. The [page tool](../page/README.md) is the outlet; this plugin does not send pages itself. Other plugins in the same service can ask whether AFK covers a conversation through `isAway` in `packages/core/user-attention.ts`, as [agent channel requests](../session-channels/README.md#agent-requests) do. It reads the state file on each call and fails if the file is malformed.

## Behavior

- Only main conversations are told. Sub-agents report to their lead, not to the user.
- A conversation is told when it next takes a step: a model request, a completed tool call, or a prompt. Idle conversations are never woken, so a chat that had already stopped to wait on the user before `/afk` does not page. Sending such a chat a message while AFK delivers the notice on that same request, ahead of the model's reply.
- Each conversation is told once, and again only when the note changes. When AFK turns off for a conversation, those that were told the user is away get the back notice at their next step; conversations never told get nothing.

## Delivery and state

The notice is the session's instruction entry under key `afk`. V2 appends a change to it as a system update at the next step, leaving earlier messages and the tool list unchanged, as with the [machine-load notices](../machine-guard/machine-load/README.md). The `prompt` hook is awaited, so a prompt carries the current notice on its own request. The `context` hook starts reconciliation without awaiting it, and the awaited tool `execute.after` hook covers the next boundary. A plugin instance caches what each session was told; after a restart, the entry already in the session says so.

AFK is off everywhere while the state file is absent. Otherwise it holds `{"all": {"note": "..."}, "sessions": {"<sessionID>": {"note": "..."} or "back"}}`, written atomically; `all` and each `note` are optional. Turning AFK off everywhere, or removing the last per-conversation entry while `all` is off, deletes the file. Per-conversation entries for deleted conversations stay until `/afk all` or `/afk back all` clears them. The file is read fresh at every step, so every project's copy of the plugin and every service process agree, and the setting survives a restart. A malformed file, including the earlier single-scope format, is an error rather than a guess at the state: affected sessions are not updated, the plugin warns once per session, and per-conversation commands fail. The `/afk` form still opens and offers the two choices that recover. `/afk all` and `/afk back all` replace the file without reading it, so either one recovers. Commands in one service process are applied one at a time so simultaneous commands from two chats keep both entries; commands from separate service processes are not coordinated.

Instruction entries persist in sessions. Removing the plugin while AFK leaves the away notice in conversations that saw it; run `/afk back all` and let them take a step before removing it.

## Configuration

Every option is required.

```json
["file:///<checkout>/packages/afk", { "stateFile": "<home>/.local/state/opencode/afk.json" }]
```

## Verification

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.
