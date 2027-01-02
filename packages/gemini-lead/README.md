# `@opencode-kit/gemini-lead`

OpenCode V2 provider plugin (`gemini-lead`, model `gemini-4-neon`) that runs Gemini through Google's official Antigravity CLI (`agy acp`) as the agent for an OpenCode top-level chat or sub-agent while preserving OpenCode's native tools, permissions, orchestration, and session lifecycle.

## Prerequisites and platform support

- Official Antigravity CLI (`agy` / `agy.exe` on Windows x64), installed and signed in.
- **macOS:** Launches `agy` under a [config shield](#config-shield) sandbox that hides user Antigravity customizations under `~/.gemini` while preserving sign-in, Keychain, caches, and workspace access.
- **Windows:** Launches `agy.exe` with `--gemini-dir .opencode-gemini-lead --include-default-customizations=false` under a dedicated directory in the user's home so the Antigravity desktop app's settings are untouched. Only `ask_question` and `update_steps` are enabled as built-ins; OpenCode supplies file and shell tools. `acp/windows-job.ts` compiles a hidden .NET Framework supervisor (`windows-job.cs`) into `.local/agy-acp` on first launch and joins a kill-on-close Job Object so child processes terminate cleanly on exit.
- **Linux / other platforms:** Nothing can hide personal customizations from `agy`, so the plugin [refuses to launch](#personal-customizations) while `~/.gemini` holds any and names the path to move.

## Architecture

Each active OpenCode chat owns one `agy` process, one ACP session, and one loopback MCP endpoint held in memory inside the OpenCode service.

| Module | Responsibility |
| --- | --- |
| `plugin.ts` | OpenCode provider registration, hooks, inbox events, permissions, question forms, and session lookup |
| `account-watch.ts` | Watches Antigravity unified auth signals, probes `agy login --status` on change, and notifies on confirmed account switches or sign-out |
| `provider-package.ts` | In-process model package bridging OpenCode model requests to the registered plugin instance |
| `chat.ts` | `LeadChat`: active ACP turn loop, parked tool calls, receipts, steering, Stop, and quiet finishes |
| `inbox.ts` | Buffers admitted chat inputs before a step opens |
| `inputs.ts` | Tracks unseen step inputs and their verified source labels |
| `attachments.ts` | Translates user/tool files into ACP content blocks and checks capabilities |
| `prompt-budget.ts` | UTF-8 byte caps (`MAX_PROMPT_STEP_BYTES`, `MAX_TOOL_RESULT_BYTES`), staged text/media splitting, container-header duration token estimates, and window checks |
| `notices.ts` | Upgrades verified synthetic notices to `command`, `parent`, `channel`, `subagent`, `background`, or `restart` |
| `step-writer.ts` | Translates ACP updates and token usage into OpenCode stream events |
| `foreign-history.ts` | Converts recorded `antigravity_*` tool calls into text summaries when switching to another provider |
| `tool-server.ts` | Ephemeral loopback MCP server exposing the current OpenCode request's tools |
| `approval.ts` | Maps `agy` built-in permission prompts onto OpenCode permission rules (fail-closed) |
| `questions.ts` | Maps ACP elicitation forms (`ask_question`) onto OpenCode question forms |
| `draining.ts` | Hands off in-flight chats across plugin hot-reloads |
| `identity.ts` | Persists per-chat random MCP server name and launch profile folder for prompt-cache stability |
| `lead-agent.ts` | Generates restricted custom agent definitions (`--add-dir` + `--agent`) per chat |
| `config-shield.ts` | macOS sandbox hiding personal `~/.gemini` customizations and verifying enforcement before launch |
| `shadow.ts` | Fail-closed scanner refusing competing agent definitions, project MCP servers or hooks, and personal customizations where no shield hides them |
| `sync/` | History fingerprinting, durable `ctx.storage` session records, fork/resume reconciliation, and boundary catch-up |
| `acp/` | Newline-delimited JSON-RPC 2.0 ACP client, connection, and process-tree lifecycle |

## Steps, turns, and input delivery

`agy` runs its own model loop, so one ACP turn can span multiple OpenCode steps. An OpenCode step ends when:

- **`agy` invokes an OpenCode tool:** The MCP call stays parked while OpenCode runs the tool; the next step delivers the tool result and resumes the turn.
- **New input arrives (steering):** Ending the step lets OpenCode deliver a steer immediately to the running `agy` turn.
- **`agy` finishes:** The step completes with `stop`.

Only new input is sent on ordinary turns; history is never replayed. Standing instructions (`AGENTS.md` and custom agent prompts) are delivered once per ACP session open via `_meta.antigravity.systemPrompt.append` (required capability; missing support fails closed).

- **Staging large inputs:** Prompts exceeding `MAX_PROMPT_STEP_BYTES` (160,000 UTF-8 bytes) or `MAX_ATTACHMENTS` (30 MiB base64 media) are staged sequentially with output muted and tools blocked, up to `MAX_STAGED_ATTACHMENTS` (120 MiB base64). Inputs that exceed Antigravity's usable window (448,000 tokens out of 512,000) are refused before sending. Oversized mid-turn steers are held and staged once the active turn finishes.
- **Large tool outputs:** Direct MCP tool results exceeding `MAX_TOOL_RESULT_BYTES` (9,000 UTF-8 bytes) or carrying media are delivered over the ACP prompt path ahead of the MCP pointer.
- **Steer ordering:** When a steer and a tool result arrive together, the steer is sent first and the tool result waits up to 10 seconds (up to 60 seconds for multi-part media steers) for acknowledgement before releasing to avoid MCP timeouts.

## Usage and the prompt cache

`UsageMeter` translates ACP `usage_update` events (`used` and `_meta.antigravity.turnUsage`) into OpenCode step usage, reporting the final request's input as `contextTokens` so context counters stay accurate.

- Steps without a model request (such as queued-call handovers or quiet finishes) record zero tokens. To prevent Desktop's built-in context ring from flashing `0` on those steps, pair with [`@opencode-kit/context-gauge`](../context-gauge/README.md).
- Each chat preserves its random MCP server name and launch profile directory in `SessionRecord` so prompt caches remain warm across idle retirements and reopens.

## Receipts

Because `agy` abandons open session MCP calls at 180 seconds, any parked OpenCode tool still running after 120 seconds (or on early disconnect) triggers a receipt handover:

1. Every active OpenCode tool receives a receipt telling `agy` the tool is still running and the turn is ending.
2. Once `agy` acknowledges the receipt, the plugin cancels the ACP turn so `agy` goes idle while OpenCode finishes the tool normally.
3. When the tool finishes, a fresh ACP prompt delivers any queued messages followed by the receipted tool results in call order.

## Quiet finish

When orchestration's explicit lead-reporting policy filters a routine sub-lead progress report, the orchestration report gate skips `gemini-lead` and the plugin completes the step locally (`rawFinish: "quiet"`) without contacting `agy`, avoiding queued-prompt stranding.

## Process lifetime

`idleMs` and `maxProcesses` are required options on `createGeminiLeadPlugin`. The default export (`PRODUCTION_PROCESS_POLICY` in `index.ts`) retires idle `agy` processes after 15 minutes and enforces a soft cap of 12 concurrent processes (evicting least-recently-idle safe chats while never evicting busy turns).

When `createAccountMonitor` is configured (wired by default in `index.ts`), `account-watch.ts` watches Antigravity's unified sign-in signal files and probes `agy login --status` when their metadata (or Desktop's non-secret `credential-user-scope` token) changes. Same-account OAuth token refreshes leave live processes untouched. On a confirmed account switch or sign-out, idle `agy` processes pinned to the previous account retire immediately instead of waiting for `idleMs`; busy turns finish cleanly and retire as soon as they go idle. A pre-step check also retires any stale idle process if a turn begins before a filesystem watcher event fires.

## Trust and isolation

- **Restricted custom agent:** Launches pass `--add-dir <profile> --agent opencode-gemini-lead` using a per-chat ephemeral profile folder under `<XDG_DATA_HOME>/opencode/gemini-lead/launches/<random>/`. Built-ins are limited to `run_command`, `ask_question`, and `update_steps` (`inheritMcp: true`, `inheritCustomizations: false`), omitting file reading/editing/search and untracked delegation, workflow, swarm, scheduling, and browser tools.
- **Shadow, MCP, and hook scans (`shadow.ts`):** Refuses launch if any workspace or ancestor customization directory defines a conflicting `opencode-gemini-lead` agent, any project `mcp_config.json`/`mcp.json` server, or any `hooks.json` hook. Enforces strict path-boundary, symlink, file-size, and depth limits, failing closed on violations.
- <a id="config-shield"></a>**Config shield (macOS):** Runs `agy` in a macOS sandbox that blocks access to personal Antigravity customizations (`~/.gemini/config`, `AGENTS.md`, `GEMINI.md`, `skills`, `antigravity-cli/skills`, `antigravity-cli/hooks.json`, `antigravity-cli/mcp`, `mcp_oauth_tokens.json*`, `plugin_data`) and makes `antigravity-cli/settings.json` read-only. Verifies enforcement against real and synthetic paths before launching. Sandboxed `run_command` subprocesses cannot spawn nested sandboxes or setuid binaries (`swift build`, `sudo`, `crontab`, sandboxed Chrome), so the agent instructions direct those to OpenCode's `shell` tool.
- <a id="personal-customizations"></a>**Personal customizations (Linux and others):** Without a config shield, launch is refused while any of these would reach `agy`: competing agents, MCP servers or hooks in `~/.gemini/config` and its plugins; `AGENTS.md`, `GEMINI.md`, `rules` or `skills` there; `~/.gemini/AGENTS.md`, `GEMINI.md` or `skills`; and `hooks.json`, `skills`, `mcp` or `plugin_data` in `~/.gemini/antigravity-cli`. Empty files and folders are fine, and so are the `mcp/opencode_*` folders `agy` keeps for this plugin's own endpoints. To launch, move the named path out of `~/.gemini`.
- **Settings check:** Refuses launch if `settings.json` enables `permissions.allow`, `allowNonWorkspaceAccess`, or a `toolPermission` other than `request-review` or `strict`.
- **Zero-model-call role check:** Before sending any prompt, verifies that `available_commands_update` matches `EXPECTED_LEAD_SLASH_COMMANDS` (`compact`, `plan`, `grill-me`, `learn`, `usage`) exactly, catching silent fallback to the default agent and locking out session-lifetime command drift.
- **Fail-closed permission mapping:** Maps `agy`'s own tool permission prompts onto OpenCode rules (`shell`, `edit`, `read`, `webfetch`, `websearch`, `question`, `antigravity_update_steps`). Refuses unknown kinds, mismatched paths, symlinks escaping boundaries, wildcard targets, and any non-endpoint MCP server.
- <a id="reading-and-searching"></a>**Reading, editing, and searching:** Handled through OpenCode's own `read`, `edit`, `write`, `glob`, `grep`, and `websearch` tools so OpenCode permissions, hooks, diffs, and undo snapshots apply consistently.
- **Loopback MCP endpoint:** Listens only on loopback with a per-process ephemeral port and bearer token, and auto-approves only tool names currently offered by the active OpenCode request.

## Stopping

Stopping a chat cancels the active ACP turn, withdraws open permission prompts and question forms, and preserves any input stopped before `agy` received it (delivering it on the next real wake marked as stopped). Stopping during restart recovery prevents a bare restart notice from resuming the interrupted turn until new genuine input arrives.

## Background work and handoff

- **Daemons and detached processes:** Long-running daemons inside `agy` and detached processes from `run_command` (tagged via `OPENCODE_SESSION_ID`) integrate with [`process-ownership`](../machine-guard/process-ownership/README.md) for `processes.list`, `/done`, completion guards, `processes.keep`, and `processes.close`.
- **Handoffs:** Coordinates with [`session-handoff`](../session-handoff/README.md) so active `agy` tools or daemons block handoff cleanly, and ensures the outgoing `agy` process exits before the successor chat starts.

## Notices

Every synthetic message visible in OpenCode's request reaches Gemini. Unverified synthetic messages arrive as `source: "notice"`; verified origins from `@opencode-kit/core/notice-origin` and ancestry checks upgrade to `command`, `parent`, `channel`, `subagent`, `background`, or `restart`.

For `kind === "generate"` requests (such as auxiliary session generation), the provider delegates to `ctx.generate.text` via the configured `generateModel` option (or an installed account-routing provider) without starting `agy`.

## Attachments

| File type | Transport |
| --- | --- |
| Text file / directory | Inline text via OpenCode |
| Image / Audio | ACP `image` / `audio` block |
| Video / PDF | ACP `resource` blob (PDFs in tool results remain named only) |
| Unsupported / > 20 MiB single / > 120 MiB staged | Omitted with an inline reason |

Per-file (20 MiB) and per-prompt (30 MiB) limits apply to base64 payload size. Media token estimation parses ISO-BMFF (`mp4`, `mov`, `m4a`) and `wav` headers in memory with byte-size fallback for other formats.

## Files agy changes itself

Each step emits an initial `step-start` event so OpenCode captures its git workspace snapshot before `agy` acts, and waits briefly for approved built-in edits to complete between steps so OpenCode's rewind/undo snapshots capture changes consistently.

## History, recovery and compaction

Each chat persists a `SessionRecord` in `ctx.storage` tracking its ACP session ID, owning Antigravity account, MCP server name, profile folder, checkpoints (`messageId`), handled history IDs, turn status, stops, pending receipts, and `unheard` cut-off tool results:

- **Idle restart / retirement:** Reopens the saved ACP session with `session/resume` and delivers only new input.
- **Account switch:** Continuing a chat (or opening an OpenCode fork) under a different signed-in Antigravity account skips `session/resume` and `session/fork` on the previous account's ACP session, opens a fresh ACP session under the new account seeded once with a `<conversation-checkpoint>` replay of OpenCode's history, updates `SessionRecord.account`, and records a collapsed non-waking notice in the conversation.
- **Mid-turn restart / fork / rewind:** Forks back to the deepest guaranteed-settled `messageId` via `session/fork` (or falls back to a fresh session seeded once with a `<conversation-checkpoint>` if `agy` refuses) and bridges only post-boundary turns.
- **Directory move:** Retires the previous process and resumes in the new directory.
- **Model switching:** Switching away from `gemini-lead` replaces recorded `antigravity_*` calls with concise text records via `foreign-history.ts` so OpenAI, Anthropic, and Gemini API adapters accept the history cleanly.
- **Compaction:** Delegates `/compact <focus>`, pre-cache-expiry idle compaction on live sessions (`compactLive`, never spawning retired processes), and automatic ~510,000-token compaction to Antigravity while keeping OpenCode's stored history intact; pairs with [`agent-compaction`](../compaction/agent-compaction/README.md#gemini-lead-chats) for allowance tracking and notes.

## Plugin reloads

When OpenCode reloads plugins mid-turn, the unloading instance retains in-flight chats until their active turns settle, forwarding follow-up steps from the successor instance via `draining.ts` before retiring cleanly.

## Configuration

Register the plugin in your OpenCode configuration and select `gemini-lead/gemini-4-neon` as the model for a top-level chat or sub-agent role:

```json
{
  "plugin": [
    "file:///path/to/packages/gemini-lead"
  ],
  "agent": {
    "worker-a": {
      "mode": "subagent",
      "model": "gemini-lead/gemini-4-neon"
    }
  }
}
```

For custom process lifetime policies or explicit auxiliary generation routing (`kind: "generate"`), wrap `createGeminiLeadPlugin` in a local entry point:

```ts
import { createGeminiLeadPlugin } from "@opencode-kit/gemini-lead/plugin"
import { productionLaunch } from "@opencode-kit/gemini-lead/lead-agent"

export default createGeminiLeadPlugin({
  idleMs: 15 * 60_000,
  maxProcesses: 12,
  launch: (directory, profile) => productionLaunch(directory, { profile }),
  generateModel: async () => ({ providerID: "anthropic", id: "claude-opus-5-5" }),
})
```

### Interoperability with sibling plugins

- [`process-ownership`](../machine-guard/process-ownership/README.md) tracks and closes `agy` daemons via `@opencode-kit/core/capabilities`.
- [`subagent-keep`](../orchestration/subagent-keep/README.md) skips its report gate for `gemini-lead` and suppresses raced quiet finishes (`rawFinish === "quiet"`).
- [`subagent-edits`](../orchestration/subagent-edits/README.md) records edits made via OpenCode `edit`/`write` (and historical `antigravity_edit_file`/`antigravity_write_file`).
- [`cache-miss`](../cache-miss/README.md) recognizes unreadable splits and Antigravity compactions cleanly.
- [`context-gauge`](../context-gauge/README.md) skips zero-token handover steps in Desktop's context indicator.
