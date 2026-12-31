# `@opencode-kit/orchestration`

OpenCode V2 plugins for multi-agent lifecycle management, cancellation, and change reporting.

## Plugins

- **[`subagent-keep`](./subagent-keep/README.md)** — Task lifecycle orchestration (`orchestration` tool with `status`, `pause`, `resume`, `steer`, `cancel`, `complete`, `release`), explicit branch completion guards, prompt-cache warming (`subagent_keep`), inactivity cutoffs, and optional explicit intermediate-lead reporting (`subagent_report`).
- **[`subagent-cancel`](./subagent-cancel/README.md)** — Direct `subagent_cancel` tool allowing an orchestrator to interrupt a running direct child session while preserving its history and retention state.
- **[`subagent-edits`](./subagent-edits/README.md)** — Appends a system-recorded list of files modified via edit tools to configured sub-agent reports in the parent's model context without mutating stored history.

## Package exports

- `@opencode-kit/orchestration` — combined exports for orchestration, cancellation, and edit summaries.
- `@opencode-kit/orchestration/subagent-keep`, `./orchestration`, `./store`, `./work`, `./pause`, `./reporting`, `./handoff-rpc` — orchestration state machine, completion guards, pause/quiet gates, and handoff RPC bridge.
- `@opencode-kit/orchestration/subagent-cancel` — `subagent_cancel` plugin and tool helpers.
- `@opencode-kit/orchestration/edits` — `subagent-edits` plugin and report enrichment helpers.
