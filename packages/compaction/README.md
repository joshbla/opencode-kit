# `@opencode-kit/compaction`

OpenCode V2 compaction and context-budget plugins.

## Plugins

- **[`agent-compaction`](./agent-compaction/README.md)** — Agent-controlled context compaction via `/compaction` and `session_compact`, optional idle compaction before the prompt cache expires, with structured seven-section summaries, full transcripts, verbatim user-message records, sub-agent single-compaction budgets, and Antigravity/Gemini lead integration.
- **[`context-checkpoint`](./context-checkpoint/README.md)** — Context-size milestone notes every 25,000 tokens, handoff or compaction-stage advisories, and optional direct-parent notifications when a qualifying sub-agent grows large or compacts.

## Package exports

- `@opencode-kit/compaction` — combined module exports (`checkpoint`, `checkpointCore`, `checkpointParent`, `compaction`, `advice`, `idle`, `point`, `rpc`, `summary`).
- `@opencode-kit/compaction/checkpoint`, `./checkpoint-core`, `./checkpoint-parent` — context checkpoint plugin, formatting helpers, and direct-parent notifier.
- `@opencode-kit/compaction/compaction`, `./advice`, `./idle`, `./point`, `./rpc`, `./summary` — agent-controlled compaction service, advice stages, idle scheduling, model compaction points, RPC contract, and summary/transcript builders.
