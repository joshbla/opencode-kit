# Session handoff

Transfers a user-enabled orchestration chain between fresh top-level chats. The [context checkpoint](../compaction/context-checkpoint/README.md) plugin can advise when to hand off; this plugin adds no context-size trigger.

The Desktop half targets OpenCode's experimental Psychoscript GUI contract (introduced in 2.6) and may need rework as upstream finalizes it.

## User controls

- `/handoff <n>` allows that many further handoffs from the current chat. Repeating it replaces the remaining allowance; it does not erase lineage or telemetry. The latest active chat can renew an allowance; a failed latest chat with no successor can also be explicitly reactivated.
- `/handoff` on its own opens a form in the chat with common allowances, off (while enabled), full status and a field for any other number. It works in clients that cannot add arguments to a picked command, such as the iOS app, and expires after five minutes. Sub-agent chats and chats that have already handed off get the status instead.
- `/handoff status` shows the remaining allowance and numbered chain history, including each chat’s state, subagent count, peak concurrency and any saved failure note. The `session-handoff.record` RPC provides the complete audit record.
- `/handoff off` stops the entire chain, including when used from an earlier chat.

The native server command posts a collapsed notice across clients without starting a model turn. Enabling and disabling also update an instruction entry. The Desktop plugin only opens successor tabs and needs no server-write capability. RPC is user-facing control, not a security boundary against an agent using the server API through its shell.

## Agent tool and transition

The always-registered Code Mode tool is `session_handoff({ note })`. Its schema and description do not change when enabled. The note must be nonempty and no longer than 4,000 characters. The successor's opening message contains exactly a `Handoff note from the previous session, not the user:` line, a blank line, the supplied note, a blank line and `Previous session ID: <id>`. Agents tend to end their note with that same footer, copied from their own opening message, so a trailing `Previous session ID: <id>` or `Previous session: <id>.` naming the outgoing session is removed from the note first; the successor sees the ID once. The successor's chat instructions likewise say that opening message came from the previous session, not the user, who may not be present. The plugin adds no role, scope, scale or documentation reference; documentation belongs in the outgoing note.

The tool refuses when disabled, exhausted, called by a subagent or called again from a completed predecessor. Exhaustion tells the agent to end normally and page the user. Enabling grants no other permissions.

Completion goes through the orchestration plugin's handoff-only RPC endpoint. That endpoint registers an otherwise undelegated root and invokes the existing branch completion guard. Running descendants at any depth, outstanding background work owned by the root or descendants, and pending reports block completion. Missing orchestration support fails closed. Completing the root sweeps/releases idle descendants through that same guard.

A chat led by an external harness (the Gemini lead) has a turn and process of its own that the stop gate below does not reach. For such a chat the tool also refuses, before completion, while the harness runs work that would be cut off. It then holds off new work there, and after completion looks again and waits until the harness is confirmed to have stopped. If settling fails after completion, the hold ends, the refusal states plainly that the completion guard already completed this chat's task record and no new chat was created, the allowance is untouched and the handoff can be retried. Other chats skip both steps. See [Background work and handoff](../gemini-lead/README.md#background-work-and-handoff).

After completion, the plugin persists the outgoing state and note, creates a session with no `parentID`, copies the outgoing agent/model selections and location, records the successor and consumes one allowance, then submits the opening prompt. Its title adds ` (continued)` without stacking the suffix. Before the first prompt, a neutral instruction entry records that the chat started by handoff, that its opening message is not from the user, and that handoff is enabled. The opening message itself remains only its attribution line, the note and previous session ID.

If the outgoing chat has [agent-controlled compaction](../compaction/agent-compaction/README.md) on, the successor gets the same setting with a fresh allowance before its first prompt. The setting is read before anything irreversible: if it cannot be read, the handoff is refused with nothing changed and can be retried. A failure while writing it to the successor stops the transfer like a failed prompt. Chats that never turned compaction on carry no compaction instruction entry, so their handoffs never call that plugin.

The successor starts independently and inherits the chain. At the outgoing chat's next model boundary, the plugin stops its continuation through OpenCode's `session.interrupt` (with `resume: false`) before aborting the request, so OpenCode releases its execution claim, writes an `interrupted` idle boundary and does not treat the chat as cut off mid-turn on a later service restart. A later genuine user prompt clears the stop gate and runs normally in the old chat, and so does a later [`/done`](../done/README.md), whose wrap-up request is a plugin note rather than a prompt; a `/done` that was already in the handed-off run, because the agent handed off while wrapping up, does not reopen it. A prompt that arrives in the instant between the gate's decision and the stop is kept in the chat but not answered until the next prompt; `resume: true` is not used because it could re-wake held work into the same gate. Other wakes stay held and settle cleanly without a model call, while the durable chain record still prevents another handoff from that predecessor. Completion here refers to the orchestration task record, not deletion or archival of native history.

Every Desktop window receives `rpc.session-handoff.opened` through `Server.OnEvent`. The event identifies the outgoing chat (`previousSessionID`) and successor (`sessionID`). Each window checks `Tabs.List()` when the event arrives. It opens the successor in the background only if that window contains the outgoing chat on the same server and the successor is absent there. This follows moved and inactive tabs. If the same outgoing chat is open in multiple windows, each matching window qualifies. The status dialog's Open buttons still work in any window.

Closing the outgoing tab, disconnecting Desktop or missing the event leaves the successor running in history. Update the service and Desktop plugin together: an older window opens every event and an older service omits `previousSessionID`, which updated windows ignore. The host owns the subscription; its GUI contract does not guarantee that the subscription survives a service restart.

## Storage, recovery and limits

Records live in plugin-owned durable storage under
`chain/<initial-session-id>`, not in repository files. A durable
`member/<session-id>` index supports direct chain lookup without scans. The
stop gate persists under `stop/<session-id>` and is cached in memory so normal
turns on unrelated chats perform no repeated storage reads. Execution
observation caches ancestry and skips roots and unrelated trees before
acquiring the mutation lock. Mutations are serialized across plugin instances
in one server. The chain record is retained for the user's audit.

The first chat's telemetry begins when handoffs are enabled; earlier delegation is not retrospectively reconstructed. Successor telemetry begins at creation. Counts cover unique observed descendants at every depth; concurrency counts overlapping observed native executions, excluding the root. It is observational telemetry, not a replacement for the completion guard. Interrupted service/event subscriptions can miss events, and persisted running-ID lists can be stale after a service crash. Peak concurrency is an observed lower bound, not a claim of complete historical measurement.

Session creation, prompting and plugin storage are separate native operations, not one transaction. The outgoing chat and its note are saved before creation, preventing automatic duplicate retries. If creation or prompting fails, the chain is disabled and its predecessor marked failed; the tool directs the agent to user recovery through `/handoff status`. If creation failed and the latest session has no successor, `/handoff <n>` there explicitly reactivates it. If prompting failed after creation, the successor remains recorded and the predecessor's saved note is available in status and the audit record. Inspect that successor's history before manually sending the saved note and renewing its allowance; the predecessor cannot create a duplicate successor. A crash between native creation and persistence can leave an unprompted orphan in history. No automatic restart/replay sends a second opening message.

This plugin does not migrate old subagents, channels, transient permissions or
history to the successor. The successor uses the ordinary configuration and
permissions for its copied agent/model/location. The run-stop gate persists
under `stop/<session-id>`: even if the service crashes or reloads between the
handoff and the stop boundary (or if an older completed predecessor still holds
an unsettled execution claim), a restart stops it via `session.interrupt` with
no model request and clears its claim permanently. A genuine user prompt or a
later `/done` records the chat as reopened and runs normally, including across
later restarts.

## Verification

- `npm test` and `npm run typecheck`: run the public repository test suite and TypeScript checks.

Automated repository checks do not launch Desktop, so they do not confirm how the
command and background tabs look there or verify provider cache-hit billing.
