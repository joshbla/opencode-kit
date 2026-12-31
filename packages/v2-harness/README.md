# `@opencode-kit/v2-harness` (`packages/v2-harness/`)

Shared disposable OpenCode V2 testing harness used by Tier 3 plugin smoke scripts.

## Modules

- **`packages/v2-harness/client.ts`** — Direct loopback HTTP + SSE client (`HarnessClient`, `SseParser`, `HarnessHttpError`). Eliminates spawning `opencode-cli api` subprocesses and replaces 100 ms `session.get` polling loops with event-driven `waitForEvent` / `waitForIdle` / `promptAndWait` / `commandAndWait` backed by `/api/event` (with pre-settled reconciliation).
- **`packages/v2-harness/server.ts`** — Disposable V2 server lifecycle manager (`startV2Server`, `resolveV2Binary`, `readBinaryVersion`, `filterFailureLogs`, `persistFailureLog`, `formatFailureReport`, `waitUntil`). Supports cross-platform binary resolution (`V2_TEST_BINARY_PATH`, `V2_TEST_APP_PATH`, installed desktop app, `PATH`), Windows `.cmd` shims, isolated temp/XDG directories, ephemeral loopback ports (`--port 0`), process-group cleanup, restarts, watchdogs, and failure-first `WARN`/`ERROR` reporting with full redacted log persistence under `.local/harness-failure-logs/`.
- **`packages/v2-harness/mock-provider.ts`** — Loopback OpenAI-compatible HTTP + SSE streaming mock LLM provider (`startMockProvider`, `writeChatCompletionSse`, `openRouterProviderConfig`) with automatic OpenRouter `/models/user` 404 decline, request recording, budget guards, and custom request hooks.
- **`packages/v2-harness/isolation.ts`** — Environment isolation and mock model-list handling.
- **`packages/v2-harness/index.ts`** — Public barrel re-exporting all modules.

## Fixture Matrix

| Fixture / Helper | Plugins loaded | Persistent / Temp State | Network traffic |
| --- | --- | --- | --- |
| `startMockProvider` | None (pure HTTP server) | In-memory request/failure arrays only | Loopback `127.0.0.1:<ephemeral>` only |
| `createHarnessClient` | None (HTTP + SSE client) | In-memory SSE event ring buffer | Loopback HTTP + `/api/event` SSE only |
| `startV2Server` (unmanaged) | Caller-specified `config.plugin` / `config.plugins` + optional inline `modules` | Isolated `mkdtemp` XDG/SQLite root (deleted on `close()`); full redacted server log persisted to `.local/harness-failure-logs/` only on failure | Loopback `127.0.0.1:<ephemeral>` only (`OPENCODE_DISABLE_MODELS_FETCH=1`) |
| `startV2Server` (`managed: true`) | Caller-specified plugins under `serve --service` | Isolated `mkdtemp` root including `XDG_STATE_HOME/opencode/service*.json` registration (deleted on `close()`) | Loopback `127.0.0.1:<ephemeral>` only (`OPENCODE_DISABLE_MODELS_FETCH=1`) |
| `packages/v2-harness/index.test.ts` (Tier 1) | None | Single temporary dir for log persistence test (cleaned up in `finally`) | Synthetic loopback Node HTTP servers only; zero external binaries |
