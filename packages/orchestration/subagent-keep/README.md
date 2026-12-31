# Orchestration system (`subagent-keep`)

OpenCode V2 plugin providing multi-agent task lifecycle control, prompt-cache warming, explicit completion guards, and optional explicit intermediate-lead reporting.

When `orchestration: true` is enabled, the plugin registers the `orchestration` tool and tracks explicit task, control, and retention state for roots, intermediate leads, and workers from their first delegation. When `orchestration` is omitted or `false`, the plugin runs in legacy finished-child keep/drop mode.

## Orchestration mode

- **Early registration:** Native sub-agent calls always run in the background. Children are registered via launch progress before their first model request, so retention and status tracking cover roots, intermediate leads, lightweight workers, and cancelled first runs alike.
- **Separate task, control, and retention state:** A returned report does not complete an assignment automatically.
- **`orchestration` tool:** Exposes `status`, `pause`, `resume`, `steer`, `cancel`, `complete`, and `release` with explicit `scope: "session"` or `scope: "branch"`, scoped to the caller and its native descendants. `pause` and `cancel` reject self-targeting so an orchestrator cannot lock itself out.
- **Background work visibility:** `status` distinguishes model execution (`execution`) from owned background shells and sub-agents (`background` and `branchBackground`), using the same evidence as the completion guard. Compact output is one line per participant (shrinking idle completed descendants to `sessionID`, `task`, and `retained`, and truncating shell commands over 160 characters); `verbose: true` includes full commands, `warmth`, `cache`, `refresh`, and `leadReports`.
- **Resume and steering:** `resume` requires genuine task input and schedules a follow-up run report; `steer` stores instructions for the next step without waking an idle or paused participant. Whole-harness children (such as Antigravity) refuse `steer` and `resume` up front—directing the caller to wait for the report and send a native `subagent` follow-up or start a fresh session—while keeping `status`, `pause`, `cancel`, `complete`, and `release` available.
- **Explicit completion and branch sweeps:** Completing the root sweeps and releases all idle descendants even with `scope: "session"`. Non-root completion targets one assignment with `scope: "session"` or a subtree with `scope: "branch"`. Explicit `subagent_keep` drop validates and completes the selected direct child's idle subtree deepest-first. Running sessions, pending background shells, or undelivered worker results block completion/drop atomically and name the blockers.
- **Cache warming:** Idle retained participants refresh on their configured model/provider schedule (`rescue` for remind/rescue policies, or `ping` for ping-only policies). Providers configured with `method: "generate"` use transient generation (no history mutation, tool execution, or parent wake); routes using `method: "turn"` use a bounded maintenance turn. Consecutive refresh failures back off exponentially from one `tick` up to the normal interval and reset on a confirmed reply. Running sessions are skipped.
- **Handoff integration:** Exposes the internal `orchestration-handoff.complete` RPC endpoint so [`session-handoff`](../../session-handoff/README.md) applies the same branch completion and background-work guards before creating a successor chat.

### Inactivity cutoff

Retained participants stop refreshing after the root orchestrator has been without genuine task activity for `rootIdleSeconds` (default `10800`, 3 hours). Genuine model/tool work, reviewing results, issuing instructions, and user prompts renew the window; keepalive pings do not. The cutoff never expires while the root is actively running.

- Expiry only suspends warming; it does not cancel work or delete sessions. New genuine root activity restores warming for still-retained participants.
- Activity recovery from stored state and root history prevents service restarts from silently resetting abandoned trees.
- Use `complete` with `retain: true` only when a completed participant is needed for a concrete follow-up; omitting it releases warming by default.

### Automatic run reports and explicit lead reporting

- OpenCode delivers native direct-parent idle reports wrapped in `<background-result kind="subagent" ...>` (with legacy `<subagent>` envelopes also recognized). Reports indicating outstanding background work are labelled running and never create finished-child keep/drop prompts.
- Setting `leadReports: "explicit"` adds a model-context boundary for **newly created** intermediate leads: routine waiting reports remain in native history without waking the parent's model, while leaf results, errors, and quiescent finals remain native and `subagent_report` escalates actionable updates (`decision`, `blocked`, `checkpoint`, `deliverable`) while workers continue.
- Ancestor-initiated resumes still create one durable receipt to the initiating ancestor when it differs from the direct parent.

### Ending a gated run

Three context gates stop a run before it reaches the model: the pause/completed-task gate, the keep-warm step limit, and the quiet-report gate:

- **Main conversations** end through `session.interrupt` to release OpenCode's execution claim so service restarts do not replay them. Active uncompleted tasks (`keep-warm` limit, quiet-report gate) pass `resume: true` so concurrent steers or blockers still run; paused or completed tasks pass `resume: false` to keep parked input parked.
- **Sub-agents** interrupt inside the hook rather than via API interruption (which OpenCode reports as a cancellation to the parent). If a service restart resumes a gated sub-agent with a restart notice, the gates ignore that notice without sending a model request until genuine work arrives.

### Completing and dropping idle branches

- The completion guard combines native execution state, `experimental.idle` background inventories, persisted shell/sub-agent tool metadata, and terminal synthetic notices. Before a compaction hides history, outstanding background work is snapshotted into the inventory so completion and handoff guards stay accurate.
- After a service restart or observation gap, an unconfirmed execution boundary is conservatively refused until a report or pause acknowledgement confirms idle state.
- Automatic end-of-turn clearing of undecided keep prompts never completes assignments or overrides explicit retention.

## Legacy mode

When `orchestration` is omitted or `false`, the plugin runs finished-child keep/drop tracking:

- **Non-blocking reminders:** Completed background reports from configured `agents` carry a frozen completion note with child context size (omitting whole-harness totals), and subsequent non-control tool results append a pending keep/drop reminder without rejecting tools. Resuming an undecided child counts as keeping it. Forked chats ignore inherited completions from another parent.
- **Undecided turn end:** A top-level chat ending undecided is woken once; ending undecided again drops the children. A sub-agent ending undecided drops immediately.
- **Reminders and rescue:** Kept sub-agents trigger manager reminders at `remind` seconds and direct rescue pings at `rescue` seconds (or direct `ping` intervals for short-TTL caches). Dropping a sub-agent cascades through its kept descendants.

## Coverage and cancellation

Cancellation interrupts an active run without deleting the session or clearing existing keep decisions. In legacy mode, a child cancelled before its first successful completion becomes eligible for `subagent_keep` once recalled and completed. Orchestration mode registers and retains participants from launch, covering cancelled first runs immediately.

Cache reuse always depends on the upstream provider; a successful refresh cannot guarantee against provider-side eviction.

## Configuration

```json
["file:///path/to/packages/orchestration/subagent-keep", {
  "agents": ["worker-a", "worker-b", "reviewer"],
  "tick": 60,
  "orchestration": true,
  "leadReports": "explicit",
  "rootIdleSeconds": 10800,
  "providers": {
    "anthropic": { "remind": 3000, "rescue": 3360, "method": "generate" }
  },
  "models": {
    "openai": {
      "gpt-6.3-astra": { "ping": 240, "method": "generate" }
    }
  }
}]
```

- `agents` (required): array of sub-agent role names subject to keep/drop decisions.
- `tick` (required): polling interval in seconds for timing checks.
- `orchestration` (optional boolean, default `false`): enables orchestration mode and the `orchestration` tool.
- `leadReports` (optional `"native" | "explicit"`): enables explicit intermediate-lead reporting (`subagent_report`) when set to `"explicit"`.
- `rootIdleSeconds` (optional positive number, default `10800`): root inactivity cutoff in seconds before warming suspends.
- `providers` / `models` (optional): per-provider and per-model warming schedule overrides (`{ remind, rescue, method? }` or `{ ping, method? }`). Model entries take precedence over provider entries; default schedules come from `@opencode-kit/core/model-policy`. An override without `method` defaults to `"turn"`. Whole-harness and `gemini-lead` routes are never warmed even if listed in overrides.

## Storage and runtime notes

- Persistent plugin storage keys: `subagent-keep/<managerID>`, `subagent-keep-installed`, `subagent-keep-note/<managerID>/<messageID>`, `orchestration/report/`, `orchestration/background/`, plus legacy `orchestration/automatic-report/` and `orchestration/automatic-receipt/`.
- Multiple loaded location instances in one OpenCode service share a single timer owner and per-session serialization.
