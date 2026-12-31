# `@opencode-kit/core`

Shared contracts and helpers for the `@opencode-kit/*` OpenCode V2 plugins. It is a library, not a plugin: there is nothing to register.

Import from a specific path rather than the package root, so a plugin loads only what it uses:

```ts
import { isUserAway } from "@opencode-kit/core/capabilities"
import { formatDuration } from "@opencode-kit/core/runtime"
```

## Modules

| Path | Contents |
| --- | --- |
| `./messages` | Structured metadata for plugin-authored messages, and checks that tell automations, keep-warm turns, wrap-ups and handoff notes from genuine user input. |
| `./capabilities` | Optional registry through which plugins offer each other features such as paging, completion guards, compaction and report details, without importing one another. |
| `./provider-capabilities` | How a provider differs from an ordinary model route: compaction, orchestration, usage reporting and cache behavior. |
| `./model-policy` | Model table with context windows, compaction points and prompt-cache timings, plus provider definition builders. |
| `./runtime` | Message IDs, context-token counting, duration formatting, OpenCode's config, data and state paths, and path comparison, rename and link removal that behave the same on Windows. Also re-exports `./service-http` and `./ffmpeg`. |
| `./command-form` | Inline single-question forms for slash commands run without arguments, for clients that cannot add arguments to a picked command. Handles replies, replacement, expiry and push suppression. |
| `./stock-app` | Locates the stock OpenCode CLI on macOS, Windows and Linux, reads a CLI's version and builds an environment without inherited OpenCode overrides. |
| `./instruction-fragments` | Format for generated instruction files whose fragments apply to all agents, only the primary agent or only sub-agents. |
| `./plugin-paths` | Maps plugin IDs to their workspace directories and `file://` URLs. |
| `./compat` | Reads `opencode-compat.json` and checks the installed OpenCode and package versions against it. |
| `./ffmpeg` | Runs media commands with output limits, timeouts and clean cancellation. |
| `./service-http` | HTTP client for the local OpenCode service, with an explicitly configured connection. |

`package.json` lists some further paths. They are internal to this repository and may change without notice.

## Codex subscription models

`buildCodexProvider` offers Astra by default. Pass `models: [CODEX_ASTRA, CODEX_LUNA]` to offer both or `[CODEX_LUNA]` for Luna alone. The list accepts `CodexModelID` values. Luna (`gpt-6-luna`) uses the account's Codex integration, cache policy and default reasoning effort, with no speed variants. Its 272,000-token working window gives a heads-up at 181,200 and compaction at 231,200. The separate OpenRouter ID is invalid on Codex.

## Conventions

- **Peers are optional.** With nothing registered, a `./capabilities` lookup returns nothing or a neutral result. The exception is `sendUserPage`, which rejects because a page that was not sent must not look sent.
- **State is shared per process.** OpenCode can load a separate copy of a plugin for each folder, so the registries live on `globalThis` under versioned `Symbol.for` keys.
- **Registrations are disposable.** Each `register*` or `provide*` function returns one that withdraws only that registration. Call it when the plugin unloads.

```ts
import { registerCompletionGuard } from "@opencode-kit/core/capabilities"

const dispose = registerCompletionGuard({
  async check({ tool }) {
    return tool === "session_handoff" ? "Finish the open review first." : undefined
  },
})
```

## Verification

```sh
node --test packages/core/*.test.ts
npm run typecheck
```
