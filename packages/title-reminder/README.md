# V2 title reminder

With OpenCode's automatic titling disabled, V2 creates chats with no title. This package reminds the primary agent until the chat has a title (and to rename it if the focus materially changes), then checks in now and then on whether the title still fits. Subjects tend to settle early, so the check-ins spread out over time. The user can also type `/title` to have the chat titled right away.

```text
NO TITLE YET       every message
AGENT'S TITLE      5, 10, 20, 40... messages after the agent's last rename
USER'S TITLE       same schedule; the note says the user set it
```

The three notes:

> Title reminder (OpenCode local plugin): This conversation has no title yet. Set a short, specific title with the session rename tool (inside `execute`: `await tools.opencode.session.rename({ title: "…" })`; `search("session rename")` there finds it) as part of your normal work, without mentioning it. Leave out the project or repository name. A rough title is fine; you can refine it later.

> Title reminder (OpenCode local plugin): This conversation's title is "Fix login redirect". If its subject has changed or a clearly better title has emerged, rename it with the session rename tool (inside `execute`: `await tools.opencode.session.rename({ title: "…" })`; `search("session rename")` there finds it), without mentioning it. Leave out the project or repository name. If the title still fits, do nothing.

> Title reminder (OpenCode local plugin): This conversation's title is "Fix login redirect", which the user set. Keep it unless the subject has changed or you have a clearly better title. If you do replace it with the session rename tool (inside `execute`: `await tools.opencode.session.rename({ title: "…" })`; `search("session rename")` there finds it), do so without mentioning it. Leave out the project or repository name.

The notes spell out the Code Mode call because the rename tool is neither a top-level nor a deferred tool: it sits in the Code Mode catalog, which may list only some of the `opencode` tools. An agent told only to use "the session rename tool" may look for it among its direct or deferred tools, find nothing and leave the chat untitled.

## /title

`/title` asks the agent to title the conversation now, whatever the schedule. Like [`/done`](../done/README.md), it posts a synthetic update attributed to the plugin rather than a user message, collapsed under Desktop's Updates heading as `Title request`, with `resume: true` so it starts a turn on an idle chat and keeps the command's delivery mode when the agent is working. The request names the current title, if any, and asks the agent to keep it without renaming if it still fits (and suits the user's note), so an unchanged title keeps its attribution and schedule; otherwise to rename it at once. Either way the agent then says the title in one short line and carries on. Any text after the command is passed on as a note, for example `/title mention the login bug`. If the chat can't be read, the request goes out without the current title. In a sub-agent chat, which the [rename guard](../rename-guard/README.md) stops from renaming itself, `/title` posts a note saying the lead conversation can rename it, without waking the agent.

## Behavior

- A chat is untitled while its title is missing or blank. Every message in an untitled chat gets the first note.
- The agent's last rename is the latest completed session rename aimed at this chat, whether called directly (recorded as `opencode_session_rename`) or through Code Mode, where `execute` records the inner call in its metadata as `opencode.session.rename`. A failed rename or one aimed at another session does not count.
- Once the chat has a title, check-ins count user messages since the agent's last rename, plus the new one, and come at 5, 10, 20, 40 and so on. Any agent rename restarts the count. Synthetic notes, including earlier reminders, are not user messages.
- A title that differs from the agent's last rename, or one the agent never set, is the user's: renames in Desktop record no tool call. Its check-ins follow the same schedule, counted from the agent's last rename or from the start of the chat if there is none. The plugin cannot tell when the user renamed, so the count does not restart then. A user title identical to the agent's is treated as the agent's.
- Only primary conversations qualify. Subagents never rename sessions, so their prompts are skipped.
- The plugin reads only the history since the last compaction. After a compaction, an earlier agent rename drops out of view and the schedule starts over, treating the title as the user's.

## Delivery

Like the elapsed-time note, the `session` `prompt` hook saves the note through native `session.synthetic` (`resume: false`, default steer delivery, description `Title reminder`) while V2 prepares the prompt. It is promoted with the prompt and placed just ahead of it, adds no model turn, and stays in later requests as an ordinary synthetic message that is not a user turn. A prompt sent as `queue` is skipped, for the same reason as in the elapsed-time note; a check-in that falls on it is lost for that cycle.

The package keeps no state; each prompt is evaluated from the session and its history. Failures leave the prompt unchanged and warn once per session per plugin instance.

## Configuration and verification

Add the package directory to the OpenCode plugin list, after the elapsed-time note if both are used:

```json
"file:///<checkout>/packages/title-reminder"
```

The first check-in count (5) is passed explicitly by `index.ts`.

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.
