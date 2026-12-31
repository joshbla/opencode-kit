# Process ownership

Records the long-lived processes agents start (browsers, dev servers, background jobs that detach from their command) against the session that started them, and makes sure each is closed or deliberately kept. Process discovery and stopping live in `../process-ownership-scan.ts`; this plugin owns the records, the agent tool and the checkpoints.

## Behavior

- **Shell calls.** Before each `shell` call the plugin notes its start time; afterwards it scans for owned processes started since then. When the scan finds nothing new for the calling session, the call returns at once. Otherwise the plugin rescans over about 2.5 seconds, stopping as soon as every new process has exited, and records only those still running at the end, so a command's short-lived detached helper (telemetry, update check) is never recorded or reported by the call. Each recorded item gets one appended line in that call's result, naming it and asking the agent to close or keep it before finishing. Failed calls get no line, but their leftovers are still recorded. Another session's new processes are left to that session's own call and to full scans.
- **Sub-agents.** When a sub-agent's run succeeds (`session.execution.succeeded`) while it owns open items, its parent receives one `resume: false` synthetic note (`Processes left running`) listing them. The note never wakes the parent; it reaches the parent's model at its next step or wake, which is often native's own completion report. Each item is handed up once. Interrupted or failed runs hand nothing up; their items still meet the gates. The hand-up is driven by the execution event because the `experimental.idle` hook does not reliably reach the plugin for sub-agents.
- **Gates.** A tool `execute.before` hook refuses, with the list of open items: `orchestration` `complete` (root completion covers the whole tree, `scope: branch` the target's subtree, otherwise only the target), `subagent_keep` with a non-empty `drop` (each dropped child's subtree) and `session_handoff` (the caller's tree). Kept items never block. An unsupported platform, unavailable ownership verification, or a failed scan never blocks, except for work a harness reports (below).
- **Main conversations.** On each user prompt in a top-level session, the open items in its tree, except those owned by a descendant that is currently running, are written to the `process-ownership` instruction entry. Its text leaves out age and memory, so it is rewritten only when that set or an owner's title changes, and it is removed once nothing is open. It is changed only at prompts, never mid-turn.
- **Work inside an external harness.** The Gemini lead's agent runs daemons inside its own process, which the scan excludes with the rest of the service. That provider reports them through `../../core/harness-runtime.ts`. They get the same records, gates, list and decisions, with machine `antigravity` and refs `agy:<id>`. `close` asks the provider, and answers `not closed` while that chat is in the middle of a reply. They count even where the scan is unsupported, unverified or failing, and never stand in for it: the tracking-off notice and the tools' answers about local processes are the same with and without them. When such work ends, its record and reminder go too, whatever the state of the scan. A closed harness item is only the one named, never one that replaced it. See [Background work and handoff](../../gemini-lead/README.md#background-work-and-handoff).
- **Restarts.** Records persist in plugin storage under `item/<ref>`. Full scans remove local records whose process has gone; narrowed shell-call scans only add. Decisions survive restarts.
- **`/done`.** The [done plugin](../../done/README.md) adds a line listing what is still running from the chat's tree, through `runningNote` in `./process-ownership.ts`. That line comes from a fresh scan and does not show kept decisions, which live in this plugin's storage.

## Agent tool

Code Mode namespace `processes`:

- `list({ scope?, detail? })`: `tree` (default; caller and descendants), `mine` or `machine`. One line per item: ref, kind, executable, owner, machine, age, memory, and `open` or `kept: <reason>`. `detail` adds process count, cwd, the starting shell command and who kept it. On macOS without a verified helper, reports that ownership tracking is off and why.
- `close({ refs })`: stops each item through the collector's stop action and reports its outcome. A record is removed unless stopping failed or was refused as unverified. On macOS without a verified helper, refuses without sending signals. When a stop or storage error happens mid-call, `close` and `keep` report completed items alongside the failure and advise running `processes.list` rather than claiming nothing changed.
- `keep({ refs, reason })`: reason of 1 to 200 characters.

Sub-agents may close or keep items in their own tree; top-level sessions may act on any recorded item.

## macOS inspection helper

On Linux, `/proc/<pid>/environ` already preserves NUL-delimited environment entry boundaries. On macOS, `ps eww` flattens environment entries with spaces, so verified ownership uses a small C helper (`../darwin-procargs.c`) that reads NUL-delimited `sysctl(CTL_KERN, KERN_PROCARGS2, pid)` directly and emits only the validated `OPENCODE_SESSION_ID` tag and kernel executable path (never argv or other environment data).

- **Building:** call `buildDarwinHelper()` from `@opencode-kit/machine-guard/process-scan` (requires Xcode Command Line Tools; no-op on Linux and Windows) when first enabling this plugin on macOS and whenever `../darwin-procargs.c` changes. Managed installations can build and verify it through `oc-sync apply`. The helper is compiled into `.local/process-ownership/darwin-procargs-<arch>-<hash>` with an adjacent `.manifest.json` recording the source and binary SHA-256 hashes. The plugin never compiles at runtime.
- **Integrity check at load:** before running the helper, the collector verifies the cache directory, manifest, and binary without following symlinks (`lstat`/`O_NOFOLLOW`), checking ownership, non-group/world-writable permissions, source hash, and binary hash.
- **When missing or unverified:** if the helper is not built or fails verification, the plugin skips attribution and all completion/handoff gates entirely, stores no unverified records, omits `/done`'s running-process line, logs the reason once at startup, and announces once on the first main-conversation prompt (`resume: false`) that ownership tracking is off on this machine and why. `processes.*` calls report the same status without signaling anything.

## Configuration

No options. Register it alongside the other V2 plugins:

```json
"file:///<checkout>/packages/machine-guard/process-ownership"
```

The done plugin imports the collector directly, so `/done`'s running line works whether or not this plugin is registered.

## Files and verification

- `./process-ownership.ts`: records, tool, hooks, gates and the `/done` helper. Takes the collector as a parameter.
- `../process-ownership-scan.ts` and `../darwin-procargs.c`: macOS (`KERN_PROCARGS2` helper and manifest integrity check) and Linux (`/proc`) collectors, verified signal-tree stop actions, and the exported helper builder.
- `npm test` and `npm run typecheck`: public repository tests and TypeScript checks for the package.
