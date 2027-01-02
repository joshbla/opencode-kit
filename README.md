# opencode-kit

**Modular plugins, command-line tools, skills and declarative machine sync for OpenCode V2.**

Pick the pieces you want. Each plugin is a separate package, and each command works on its own.

- **Plugins** for sub-agent orchestration, context compaction, session handoff, media inspection, process tracking and everyday guardrails.
- **Shared contracts** in `@opencode-kit/core`, which let plugins cooperate without importing one another.
- **Command-line tools** for PDF text, machine load, remote execution and isolated browser sessions.
- **`oc-sync`**, which sets up OpenCode from one declaration per machine, detects drift and deploys to several machines.
- **Skills and core rules** you can use as they are or adapt.

## Quick start

You need Node.js 24 or later. The plugins target OpenCode V2; [`opencode-compat.json`](opencode-compat.json) lists the supported versions.

### 1. Use plugins from a clone

Every package works immediately from a local clone. Node runs the TypeScript sources directly, so there is no build step:

```sh
git clone https://github.com/joshbla/opencode-kit.git
cd opencode-kit
npm ci --ignore-scripts
```

Add the plugins you want to your OpenCode configuration as `file://` URLs:

```jsonc
{
  "plugins": [
    "file:///path/to/opencode-kit/packages/elapsed-time",
    "file:///path/to/opencode-kit/packages/compaction/context-checkpoint"
  ]
}
```

OpenCode loads them when the configuration changes. Some packages hold several plugins in subfolders, and some need options. Each package README gives the exact path and settings.

### 2. Use compiled packages

Build plain JavaScript with type declarations for every package:

```sh
npm run build
```

The output goes to `.local/public-stage/packages/`.

The `@opencode-kit/*` packages will be published to npm with the first tagged release, once the Changesets release workflow runs. Until then, use a clone. After that release, npm has the same compiled contents:

```sh
npm install @opencode-kit/elapsed-time
```

Then point OpenCode at the installed folder, for example `file:///path/to/project/node_modules/@opencode-kit/elapsed-time`.

### 3. Run the command-line tools

From a clone, after `npm ci --ignore-scripts`:

```sh
npx pdf-text --help
npx machine-status
npx remote-run --help
npx oc-sync --help
npx opencode-playwright-cli --help
```

`opencode-playwright-cli` runs inside an OpenCode agent's shell, where `OPENCODE_SESSION_ID` is set. Once published, the npm packages install the same commands.

## Packages

### Core and sync

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/core`](packages/core/README.md) | Shared contracts and runtime helpers for the @opencode-kit OpenCode plugins. |
| [`@opencode-kit/rules`](packages/rules/README.md) | Compiler that assembles layered instruction files into one AGENTS.md, with unified diffs. |
| [`@opencode-kit/sync`](packages/sync/README.md) | Declarative setup, drift checking and fleet deployment for OpenCode machine configurations. |

### Orchestration and compaction

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/orchestration`](packages/orchestration/README.md) | OpenCode plugins for sub-agent lifecycle management, cancellation and change reporting. |
| [`@opencode-kit/compaction`](packages/compaction/README.md) | OpenCode plugins for agent-controlled context compaction and context-size checkpoints. |
| [`@opencode-kit/session-handoff`](packages/session-handoff/README.md) | OpenCode plugin that hands long-running work from one top-level chat to a fresh one. |
| [`@opencode-kit/session-channels`](packages/session-channels/README.md) | OpenCode plugin that lets agents in user-connected chats exchange messages. |
| [`@opencode-kit/move-session`](packages/move-session/README.md) | OpenCode plugin that adds /move to move a conversation to another project folder. |

### Providers and routing

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/gemini-lead`](packages/gemini-lead/README.md) | OpenCode provider plugin that runs Gemini through the official Antigravity CLI as a chat's agent. |
| [`@opencode-kit/openrouter-reroute`](packages/openrouter-reroute/README.md) | OpenCode plugin that adds /reroute to give an OpenRouter conversation a fresh upstream provider choice. |

### Media and capture

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/media`](packages/media/README.md) | OpenCode plugins for local media preparation, visual diffing and window capture. |

### Guardrails and utilities

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/afk`](packages/afk/README.md) | OpenCode plugin that adds /afk so agents page the user instead of asking questions in an unattended chat. |
| [`@opencode-kit/cache-expiry-alarm`](packages/cache-expiry-alarm/README.md) | OpenCode plugin that alerts agents before a long-running shell command outlasts the prompt cache. |
| [`@opencode-kit/cache-miss`](packages/cache-miss/README.md) | OpenCode plugin that notes in the chat when a model request loses its prompt cache, with the likely cause. |
| [`@opencode-kit/done`](packages/done/README.md) | OpenCode plugin that adds /done to wrap up a session's work, processes and records before it is closed. |
| [`@opencode-kit/efficiency`](packages/efficiency/README.md) | OpenCode plugin that lets agents log inefficiencies and reviews them once enough build up. |
| [`@opencode-kit/elapsed-time`](packages/elapsed-time/README.md) | OpenCode plugin that adds a local timestamp to each user message in model requests and notes long pauses between turns. |
| [`@opencode-kit/instruction-dedup`](packages/instruction-dedup/README.md) | OpenCode plugin that removes duplicate instruction files and MCP guidance from model requests. |
| [`@opencode-kit/machine-guard`](packages/machine-guard/README.md) | OpenCode plugins that watch machine load and track which agent owns each running process. |
| [`@opencode-kit/mcp-plugins`](packages/mcp-plugins/README.md) | OpenCode plugins that improve how agents work with MCP servers. |
| [`@opencode-kit/page`](packages/page/README.md) | OpenCode plugin that lets agents alert the user through Pushover and macOS notifications. |
| [`@opencode-kit/rename-guard`](packages/rename-guard/README.md) | OpenCode plugin that stops sub-agents from renaming sessions they do not own. |
| [`@opencode-kit/title-reminder`](packages/title-reminder/README.md) | OpenCode plugin that reminds agents to title chats and keep the titles accurate. |

### Command-line tools

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/machine-status`](packages/machine-status/README.md) | Command that prints a snapshot of machine load and process memory. |
| [`@opencode-kit/pdf-text`](packages/pdf-text/README.md) | Command that prints PDF metadata and the text of selected pages. |
| [`@opencode-kit/playwright-cli`](packages/playwright-cli/README.md) | Playwright CLI launcher that gives each OpenCode agent its own isolated browser session. |
| [`@opencode-kit/remote-run`](packages/remote-run/README.md) | Command that runs programs in a synced copy of a Git repository on another machine over SSH. |

### Desktop override

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/context-gauge`](packages/context-gauge/README.md) | OpenCode Desktop context view override that ignores empty token records when showing context usage. |

### Test harness

| Package | Purpose |
| --- | --- |
| [`@opencode-kit/v2-harness`](packages/v2-harness/README.md) | Disposable, isolated OpenCode server harness for testing plugins. |

## Skills

Copy a folder from `skills/` into the `skills/` folder of your OpenCode configuration directory.

The `task-worktree` skill is an opinionated engineering default. Adapt its branch, review and release steps to your own agent roster and branch/release policy.

| Skill | Covers |
| --- | --- |
| [`browser-automation`](skills/browser-automation/SKILL.md) | Choosing between direct fetching and a real browser, headless Playwright defaults, recording and cleanup. |
| [`caveman`](skills/caveman/SKILL.md) | A terse reply style that drops filler and keeps every technical fact. |
| [`desktop-automation`](skills/desktop-automation/SKILL.md) | Working safely with native desktop apps, with compact observation and batched steps. |
| [`railway`](skills/railway/SKILL.md) | Reading logs, changing variables and redeploying Railway services with explicit targets. |
| [`task-worktree`](skills/task-worktree/SKILL.md) | Isolated Git worktrees for concurrent tasks, from creation through integration and cleanup. |
| [`vercel`](skills/vercel/SKILL.md) | Managing Vercel environment variables and redeployments, with checks for silent CLI failures. |

## Core rules

The files in `rules/core/` are reusable agent instructions. Each one states whether it applies to all agents, the primary agent or sub-agents. [`@opencode-kit/rules`](packages/rules/README.md) compiles them, together with rules of your own, into one `AGENTS.md`.

These rules are opinionated engineering defaults, not requirements of the packages. Adapt them to your own agent roster and branch/release policy.

| File | Covers |
| --- | --- |
| [`01-execution.md`](rules/core/01-execution.md) | Goals, evidence, authority and stopping points. |
| [`02-engineering.md`](rules/core/02-engineering.md) | Permanent code, tests and development servers. |
| [`03-documentation.md`](rules/core/03-documentation.md) | Keeping documentation current, neutral and free of machine details. |
| [`04-work-tracking.md`](rules/core/04-work-tracking.md) | One task list per repository, maintained by the primary agent. |
| [`05-workspace.md`](rules/core/05-workspace.md) | Separate worktrees for concurrent work. |
| [`06-tools.md`](rules/core/06-tools.md) | Commands, searches and MCP servers. |
| [`07-delegation.md`](rules/core/07-delegation.md) | When and how to hand work to sub-agents. |
| [`08-orchestration.md`](rules/core/08-orchestration.md) | How the primary agent plans, reviews and finishes. |
| [`09-worker.md`](rules/core/09-worker.md) | Boundaries and reporting for sub-agents. |

## Development

| Command | Purpose |
| --- | --- |
| `npm run typecheck` | Type-check packages, scripts and Desktop interface code |
| `npm test` | Run the unit tests |
| `npm run test:system` | Run tests that start real processes; some need OpenCode installed |
| `npm run boundaries:check` | Check imports and dependencies between packages |
| `npm run public:check` | Check package metadata, published files and machine-specific details |
| `npm run build` | Compile every package for npm |
| `npm run pack:verify` | Pack, install and run the compiled packages in a blank home, including an OpenCode server; add `-- --skip-server` without OpenCode |
| `npm run changeset` | Describe a change for the next release |

### Releases

See [the changesets guide](.changeset/README.md) for how releases work. The release workflow runs every check before it versions or publishes anything. It needs two repository settings:

- **Version pull requests:** under **Settings > Actions > General**, enable **Allow GitHub Actions to create and approve pull requests**.
- **Publishing:** add an `NPM_TOKEN` Actions secret that can publish to the `@opencode-kit` scope. Without it, the workflow maintains the version pull request but publishes nothing.

## License

[MIT](LICENSE). Vendored code keeps its own license file.
