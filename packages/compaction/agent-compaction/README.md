# Agent-controlled compaction

OpenCode V2 plugin that lets long-running conversations compact cleanly on demand. The active agent decides when to compact, writes a structured seven-section summary itself, and may do so up to a configured number of times before handing off. OpenCode's automatic compaction stays off (`compaction.auto: false`), while the plugin also provides the same structured summary, record, and transcript archive for manual `/compact` calls in every chat.

Requires OpenCode's `session["experimental.step"]` hook and the `experimental.compaction_jobs` flag.

## User controls

Disabled in top-level chats until enabled per chat with the `/compaction` command (which posts a collapsed notice without starting a model turn):

- `/compaction <n>` — allows the agent to compact this chat up to `n` more times before handing off. Running it again updates the remaining allowance while keeping history. Top-level chats only.
- `/compaction` on its own — opens a form in the chat with common allowances, the idle compaction switch, off (while either is on), full status, and a field for any other number. It works in clients that cannot add arguments to a picked command, such as the iOS app, and expires after five minutes. Sub-agent chats get the status instead.
- `/compaction status` — shows compactions used/remaining, the current model's heads-up and compaction-due sizes, and a log of prior compactions (time, size before/after, trigger, and scope).
- `/compaction idle on` and `/compaction idle off` — turn [idle compaction](#idle-compaction) on or off for this chat and its future handoff successors, whatever the plugin's `idle` option says. `/compaction <n>` leaves this setting alone.
- `/compaction off` — disables both agent-controlled and idle compaction for this chat and future handoff successors (running successors keep their own setting).

Pair `/compaction <n>` with [`/handoff <n>`](../../session-handoff/README.md) for a repeating cycle where each handoff successor starts with a fresh compaction allowance. Without `/handoff`, the agent is instructed to stop at a natural point and report to the user once its compactions are exhausted.

- **Manual `/compact`:** Works in every chat regardless of `/compaction` status, produces the same seven-section summary, record, and transcript from the chat's cached model context, and does not consume the agent's allowance. If a section is missing, the model is prompted once more; if still incomplete, nothing is compacted.
- **Rewind and fork:** Rewinding before a compaction restores its allowance once settled (preserving undo until the next prompt). Forking copies the setting and surviving compactions.

## What the agent sees

- **Chat instruction:** Added when enabled, describing the feature, summary format, and initial allowance without mutating earlier prompt prefix content. Updated only on handoff, fork, or harness/native model switches.
- **Size notes:** [Context checkpoint](../context-checkpoint/README.md) adapts its milestone notes (every 25,000 tokens plus stage transitions) to track progress against the model's [compaction point](#when-compaction-is-due): heads-up, due, overdue, and long overdue (at one third and two thirds of the gap to the working window). Once compactions are exhausted, the same stages advise handing off. Notes restart from zero after each compaction.
- **`session_compact` tool:** Exposed in Code Mode as `session_compact({ covers, summary })` (or `{ covers }` only in Gemini/Antigravity lead chats). Passing the summary as a tool argument keeps it out of the visible chat. Calls are refused if compaction is disabled, the allowance is zero, or any of the seven required sections is missing, empty, or still contains template text.

## Idle compaction

Returning to a large chat after its prompt cache has expired means paying for the whole context again. With idle compaction on, a top-level chat left alone with a large context is compacted shortly before that, while the summary can still read the cache. It needs no `/compaction <n>` and never uses the agent's allowance.

A chat qualifies when its turn ends with no background work, at least half of its model's [compaction point](#when-compaction-is-due) in context, and a known cache lifetime of at least 15 minutes. Times count from the end of the last reply:

| Cache lifetime | Compacts after | Latest start |
| --- | --- | --- |
| 60 minutes (Claude) | 50 minutes | 57 minutes |
| 30 minutes (GPT-6.3 Astra) | 20 minutes | 27 minutes |
| 20 minutes (Gemini) | 12 minutes | 17 minutes |

- **Cancelled by:** a new prompt, run or compaction. A later reply, a model switch, archiving, a handoff or turning the setting off also ends it.
- **Postponed by:** a staged rewind, an open form or active work in the chat's branch. These are checked again every minute until the latest start; after that nothing is compacted.
- **Sleep and restarts:** A computer that wakes after the latest start compacts nothing. Schedules survive a plugin reload but not a service restart.
- **Last reply:** The compaction record includes the agent's last reply word for word (shortened beyond 24,000 characters), because the user's next message often answers it.
- **Cold cache:** If a summary request of at least 50,000 tokens finds less than half of its input cached, that summary is still used, but idle compaction stops for the provider until the service restarts, with one warning in the log.
- **If the user returns first:** A compaction still waiting behind their new turn is abandoned and shows as failed in the chat, with nothing removed. The user's own `/compact` is unaffected.
- **Gemini lead chats:** Antigravity compacts its live session directly, so OpenCode shows no compaction. If Antigravity's process has already retired, nothing happens.

## Sub-agents

Qualifying sub-agents (configured via the optional `agents` list, matching `context-checkpoint`) automatically receive a budget of one compaction without needing a slash command. Nested and resumed sub-agents keep their own single-compaction state.

- **Before use:** Size notes guide the sub-agent through the same compaction stages without injecting an upfront chat instruction on short runs.
- **After use:** Later notes instruct the sub-agent to finish its current work and report; `session_compact` refuses further compactions.
- **Last resort:** If a sub-agent reaches `long overdue` without compacting, `context-checkpoint` triggers an automatic compaction at the next tool completion (guaranteeing another step follows so the sub-agent's final report is never displaced). If the structured summary fails, OpenCode's default summary is used as fallback.
- **Direct parent notice:** The parent receives a single non-waking notice that the sub-agent compacted and continues, replacing the one-third context-size advisory in [`context-checkpoint`](../context-checkpoint/README.md#direct-parent-notification).
- `/compaction status` works in sub-agent chats; allowances cannot be modified there, and manual `/compact` does not consume the sub-agent's budget.

## When compaction is due

Compaction points are defined per exact model ID in `@opencode-kit/core/model-policy` (re-exported by `point.ts`). For Claude and GPT models they align with OpenCode's working-window caps (leaving 15% free, or at least 16,000 tokens). The heads-up arrives 50,000 tokens before the compaction point (or a quarter earlier on smaller windows).

| Model | Working window | Heads-up | Due | Reference harness |
| --- | --- | --- | --- | --- |
| Claude Opus 5.5 and 5.6 | 432,000 | 317,200 | 367,200 | Claude Code (~367,000) |
| GPT-6.3 Astra, GPT-6 Luna | 272,000 | 181,200 | 231,200 | Codex (~245,000) |
| DeepSeek Flash, Kimi K3.1 Pro | 432,000 | 317,200 | 367,200 | Configured default (Claude-sized window) |
| Gemini 4 Carbon and Neon | 510,000 | 410,000 | 460,000 | Antigravity (~510,000) |

- **Why caps live in `model-policy`:** Custom provider entries often expose full nominal model windows rather than catalog-family caps. Keeping compaction points in `model-policy` enforces consistent compaction thresholds without shrinking the full window reported for percentage displays.
- **Unlisted or smaller-window models:** Models without a table entry or reported limit display an unknown compaction point and emit no compaction warnings. Listed models reporting a smaller context limit than their table row fall back to the 15% free rule against the reported limit.
- **Whole-task self-compacting harnesses:** Providers marked `mode: "self"` manage their own context, keep ordinary size notes, and refuse `session_compact`.

## Gemini lead chats

When running on [`gemini-lead`](../../gemini-lead/README.md) (Antigravity ACP), the conversation state lives inside Antigravity:

- `session_compact({ covers })` forwards Antigravity's native `/compact` with `covers` as focus so Antigravity writes the summary directly without a duplicate summary pass.
- Manual `/compact` does the same (immediately between turns, or at the next step mid-turn), refusing OpenCode's own summary request so OpenCode's stored history remains intact for rewinds.
- Automatic Antigravity compactions (~510,000 tokens) consume remaining allowance when available and notify the agent if the allowance is exceeded.
- The compaction record appends only allowance/count metadata; OpenCode's history stays whole, so switching away to another provider restores the full uncompacted history.

## What a compaction leaves

Outside harness-managed chats, each compaction leaves:

1. **Seven-section summary:** `Task Overview`, `Progress`, `Key Findings`, `Errors & Fixes`, `Active Context`, `Next Steps`, and `Commitments & Constraints`, with OpenCode's recent-messages copy omitted (`keepID: null`).
2. **Sub-agents and background jobs:** Included by OpenCode when `experimental.compaction_jobs` is enabled.
3. **Compaction record:** Non-model summary listing prior compactions, verbatim user messages (up to a 60,000-character shared text budget, trimming only the longest messages equally past that threshold), files changed via edit tools, and transcript file paths.
4. **Transcript archive:** Plain-text dumps of pre-compaction messages, tool inputs, and tool results (excluding reasoning) written with user-only permissions (`0600`) under the configured `transcripts` directory, one folder per chat. Transcripts are retained until manually deleted (including after rewinds or chat deletion); only files from incomplete compactions are removed automatically.

## How it works

- `ctx.session.compact` schedules compaction at the next step boundary inside the same turn.
- The `session.compaction` hook supplies `event.result` directly so OpenCode skips its default summary request; for manual `/compact`, the hook generates the structured summary via `ctx.session.generate`.
- Pre-compaction captures are persisted before replacement and reconciled on the next `experimental.step`, so restarts neither drop nor double-count compactions.
- [`orchestration`](../../orchestration/subagent-keep/README.md) snapshots outstanding background work before compaction hides history so completion and handoff guards stay accurate.
- State lives in plugin storage under `chat/<sessionID>` and `kept/<sessionID>`. Idle schedules live only in memory, shared by the plugin's instances; the one for the chat's folder acts.
- An idle compaction is queued under a message ID chosen in advance. OpenCode gives the checkpoint the same ID, which tells it apart from the user's own `/compact`.

## Configuration

```json
["file:///path/to/packages/compaction/agent-compaction", {
  "transcripts": "/path/to/share/opencode/compaction-transcripts",
  "agents": ["worker-a", "worker-b", "reviewer"],
  "idle": true
}]
```

- `transcripts` (required, absolute path): directory for archived compaction transcripts.
- `agents` (optional array of non-empty agent names): selects which sub-agent roles receive the automatic single-compaction allowance (defaults to empty `[]`, no sub-agents included until configured).
- `idle` (optional boolean, default `false`): turns on idle compaction in every top-level chat that has no setting of its own.
- Set `"experimental": { "compaction_jobs": true }` in OpenCode configuration so checkpoints retain active sub-agent and background-job lists.

## Limits

- Sub-agents on models without a known compaction point receive no automatic last-resort compaction.
- Last-resort sub-agent compaction requires `context-checkpoint` to be loaded.
- Size notes are computed from the latest completed assistant request and delivered at the next tool completion or prompt, so turns with no tool calls observe a note one turn later.
