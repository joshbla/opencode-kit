# V2 message timestamps and elapsed-time note

Models do not see message timestamps. V2 gives them the current date in the system prompt, but no time of day and no record of when earlier turns happened. This package adds both:

- a local timestamp on every user message, in the model request only;
- a saved note when the user returns to a conversation after a pause.

## Message timestamps

Each message the user sent reaches the model with this block at its end, in the format Antigravity uses:

```text
<ADDITIONAL_METADATA>
The current local time is: 2026-10-09T09:14:05-06:00.
</ADDITIONAL_METADATA>
```

- The time is the stored creation time of that message, in the V2 service's local time zone with the offset that applied at that moment. It is not the time of the request, so a message carries the same bytes in every later request and the prompt cache stays valid.
- The block is added to outgoing requests by the `context`, `generate` and `compaction` session hooks. Nothing is saved: the transcript and the stored message are unchanged. All three hooks attach it identically, so keep-warm and compaction requests share the conversation's cached prefix.
- Every stored user message qualifies, whatever its delivery: first messages, quick replies, queued prompts, steers sent mid-run and prompts to subagents. Messages sent before the plugin was installed qualify too, so the first request after enabling it in an existing conversation misses the cache once.
- Synthetic messages (the pause note, background results, automations and other plugin notices) and the unsaved prompt of a `generate` request get no timestamp.
- The `gemini-lead` provider is skipped, because Antigravity already adds this block to each turn.
- A message that already ends with its own timestamp block is left alone.
- If the history cannot be read, the request goes out without timestamps and the plugin warns once per session per plugin instance. That request can miss the prompt cache.

## Pause note

After a pause, the package adds one note ahead of the new prompt:

> Elapsed time (OpenCode local plugin): It has been 2 days 17 hours since the last response in this conversation (Tuesday, October 6, 2026 at 4:02 PM MDT). The current local time is Friday, October 9, 2026 at 9:14 AM MDT.

Desktop collapses the note under an "Updates" heading and shows only its label, so the label carries the pause on its own, for example `Elapsed time · 2 days 17 hours since last response`. This lets the user judge at a glance whether the prompt cache likely expired (lifetimes per model are in `@opencode-kit/core/model-policy`). The [cache-miss note](../cache-miss/README.md) reports an actual miss, but only after the reply that missed, because usage is known only once a request finishes.

### Behavior

- The gap is measured from the end of the agent's last run to the new prompt. The threshold depends on the model: 15 or 30 minutes (`elapsedSeconds` in `@opencode-kit/core/model-policy`). It follows the model that gave the last response, because that is the cache that may still be warm; the model selected for the new prompt can be a different one.
- Only a prompt that arrives while the session is idle can receive a note. V2 ends every run with an idle entry in the history, and the history the plugin reads leaves out an unfinished response. If anything follows the latest idle entry, a run is pending or in progress and no note is added. Long tool calls or model steps are therefore never reported as a pause, and a message sent mid-run never gets one.
- A new session (no previous run) gets no note.
- Durations use whole minutes below an hour, hours and minutes below a day, then days and hours. Times use the V2 service's local time zone, read when the plugin loads.
- All sessions qualify, including subagents. A subagent resumed by its parent after a long pause gets the same note; its first prompt never does.

### Delivery

The `session` `prompt` hook runs while V2 prepares a new prompt, before it is admitted. When the gap exceeds the threshold, the package saves the note through native `session.synthetic` (`resume: false`, default steer delivery, description set to the label above). It is promoted together with the prompt and placed just ahead of it, so it adds no model turn. Like the checkpoint note, it is then an ordinary synthetic message in every later request, visible in the transcript and not a user turn, so the conversation keeps a record of each pause.

Prompts delivered as `queue` are skipped: V2 promotes queued input one item at a time, so the note would get a model step of its own. Desktop and the CLI send idle-session prompts with the default steer delivery.

OpenCode's automatic output-token-limit continuation is a synthetic message within the same run, not a new prompt admission or idle boundary, so it gets no elapsed-time note.

The package keeps no state. Each qualifying prompt is evaluated from the history alone. History or save failures leave the prompt unchanged and warn once per session per plugin instance.

## Configuration and verification

Add the package directory to the OpenCode plugin list:

```json
"file:///<repository>/packages/elapsed-time"
```

`index.ts` passes the time zone. An explicit `threshold` in milliseconds replaces the per-model ones; only the probes use it.

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.

## Pinned API evidence

- Installed `@opencode/plugin/dist/promise/session.d.ts`: the `prompt` hook with its delivery mode, the `context`, `generate` and `compaction` hooks with their mutable `messages`, and native `context` and `synthetic` operations.
- Installed `@opencode/schema/dist/session-message.d.ts`: the `idle` history entry and numeric message times on the plugin API.
- [Session prompt](https://github.com/anomalyco/opencode/blob/v2.0.26/packages/core/src/session/session.ts): prompts default to steer delivery and run preparation (including the plugin hook) before admission.
- [Inbox promotion](https://github.com/anomalyco/opencode/blob/v2.0.26/packages/core/src/session/inbox.ts): steers are promoted together at a step boundary; an idle boundary takes one queued input only when no steers wait.
