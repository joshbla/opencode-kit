# V2 /done command

`/done` tells the agent in the current conversation that the user is closing the session, probably for good, and asks it to wrap up: stop at a safe point without starting new work, settle its sub-agents and stop processes it started, check for uncommitted or unpublished changes, clean up its own worktrees, reconcile the project's `TODO.md` and documentation, remove scratch files, and end with a short report of what is done, what is left in place, what the user must do and any open questions. In a main chat the request also carries the [title reminder](../title-reminder/README.md)'s note for the chat's current title (untitled, set by the agent, or set by the user), regardless of that plugin's schedule, so a closing chat ends with a title that fits. Sub-agent chats get no title note, and if the chat can't be read the request goes out without it. Before the title note, the request lists long-lived processes still running from the chat and its sub-agents, from a fresh scan by the [process-ownership](../machine-guard/process-ownership/README.md) collector; the line is left out when nothing is running, the platform is unsupported, ownership verification is unavailable, or the scan fails. Any text after the command is passed on as a note: `/done and push it`. It also works in a chat that has already handed off to a successor: the [session handoff](../session-handoff/README.md) gate lets a later wrap-up request through. The request's exact wording is in `packages/done/done.ts`.

## Why a plugin

A Markdown or JSON command always submits its text as a user prompt, so the wrap-up request would appear as the user's own message. This plugin instead posts it as a synthetic update attributed to the plugin, collapsed under Desktop's Updates heading as `Session wrap-up`, with `resume: true` so it starts the agent's turn. The command's own delivery mode is kept: sent while the agent is working, it is steered in at the next step boundary or queued, like a typed message. The model receives it as a user-role message, as with every synthetic note; its text names the plugin as its source.

## Configuration

No options. Add the package directory to the OpenCode plugin list:

```json
"file:///<checkout>/packages/done"
```

## Verification

- `npm test` and `npm run typecheck`: run the public repository test suite and TypeScript checks.

These checks do not establish how Desktop displays the update.
