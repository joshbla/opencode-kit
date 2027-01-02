# Context checkpoint

OpenCode V2 plugin that saves periodic context-size notes into a session's chat history and optionally notifies a sub-agent's direct parent when context grows large or compacts.

## Behavior

- **Milestone notes:** Each time context reaches a new multiple of 25,000 tokens, the plugin saves a short synthetic note stating the approximate size as a percentage of a target conversation length (one third of the model's context window) and of the full window.
- **Handoff advisory:** The target length is a soft guideline, not a hard limit. The first milestone at or above one third of the context window (or 333,333 tokens when capacity is unavailable) is worded as a handoff advisory, prompting the agent to finish work in progress and suggest a handoff at a natural point.
- **Token counting:** Uses the latest completed assistant request's normalized `input + cache.read + cache.write` (never accumulated usage, output, or reasoning). Jumping past multiple milestones produces a single note for the highest milestone. Model context capacity is read from the exact resolved model; missing or inconsistent capacity omits percentages.
- **Eligible sessions:** All root conversations qualify. Child sessions qualify when their agent is in the configured `agents` list (empty by default, so sub-agents are opted in explicitly via `agents`). Nested and resumed children maintain independent session-level state.

## Delivery

The `session.context` hook detects crossings and stores a pending note without mutating outgoing requests. The note is admitted through `session.synthetic` (`resume: false`, steer delivery) only when OpenCode is already certain to run another step:

- after a tool call in the same session completes (`tool` `execute.after`), or
- when a new steering prompt arrives (`session` `prompt`, `delivery: "steer"`).

Deferring final-step crossings avoids triggering an extra model step that could overwrite a sub-agent's final report. Once saved, the note is an ordinary synthetic message visible in transcripts and summarized normally on compaction. Desktop displays a compact label such as `Context checkpoint · 103k tokens · 31% of typical · 10% of window`.

Output-token-limit continuations can detect crossings from truncated response usage, while delivery still waits for the next tool completion or steering prompt.

## Integration with agent-controlled compaction

When [agent-controlled compaction](../agent-compaction/README.md) is enabled for a chat, size notes switch from the one-third handoff advisory to compaction-stage guidance (`heads-up`, `due`, `overdue`, `long overdue`) anchored to that plugin's [compaction point](../agent-compaction/README.md#when-compaction-is-due). In every root chat, and in sub-agents with their own compaction, notes restart from zero after each compaction (and after rewinds that undo one), whether the agent, the user or idle compaction started it.

For qualifying sub-agents with one built-in compaction, reaching the `long overdue` stage triggers an automatic last-resort compaction request at the next tool completion; the note is saved only if compaction is declined.

## Direct-parent notification

Enable direct-parent notifications with `"notifyParent": true`:

- **When compaction is active for a sub-agent:** Once the sub-agent compacts, its direct parent receives one non-waking note (`checkpoint-parent/<childID>/compacted`) at the sub-agent's next request or on `experimental.idle`.
- **When compaction is not active:** The first context hook observing at least the advisory size in a qualifying child saves a separate advisory to that child's direct parent. Root parents receive a resuming synthetic advisory (`resume: true`); nested parents receive a parked advisory (`resume: false`) delivered on their next genuine wake.
- Maintenance/keepalive requests never trigger parent notifications.

## Durability

- State is stored in OpenCode plugin KV storage under `checkpoint/<sessionID>` (v4 schema, auto-migrating v1–v3 records) and `checkpoint-parent/<childID>`.
- Pre-allocated message IDs make native `session.synthetic` admission idempotent across retries and restarts.
- Compaction drops any unsaved pending note when it starts. Once it has completed, the chat's next request also resets the saved milestones for a new cycle of notes; a failed compaction leaves them as they were.
- Storage or catalog lookup failures fail open and warn once per session without logging transcripts or secrets.

## Configuration

```json
["file:///path/to/packages/compaction/context-checkpoint", {
  "notifyParent": true,
  "agents": ["worker-a", "worker-b", "reviewer"]
}]
```

- `notifyParent` (optional boolean, default `false`): enables direct-parent advisories and compaction notices. Pair with [`subagent-cancel`](../../orchestration/subagent-cancel/README.md) when parents may cancel oversized children.
- `agents` (optional array of non-empty agent names): selects which sub-agent roles receive checkpoint notes and parent notifications. When omitted, defaults to empty (`[]`, no sub-agents included).
- Legacy `server: { registrationFile }` configurations remain accepted as an opt-in equivalent to `notifyParent: true`; an explicit `notifyParent: false` takes precedence.

## Pinned API evidence

Relies on OpenCode V2 plugin hooks (`session.context`, `session.prompt`, `session.compaction`, `session.experimental.idle`, `tool.execute.after`), session operations (`session.get`, `session.context`, `session.synthetic`), model catalog lookup (`model.list`), and persistent plugin storage (`storage.get`/`set`/`remove`), with release-matched `@opencode/schema` for message ID generation.
