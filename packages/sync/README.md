# oc-sync engine (`@opencode-kit/sync`)

Declarative setup, reconciliation, drift checking, optional OS-scheduled notifications, and fleet deployment for OpenCode machine configurations. The root entrypoint `scripts/oc-sync.ts` uses only Node built-ins so it can verify (and, during a mutating `apply`, repair) workspace links in `node_modules/@opencode-kit/*` before dynamically loading `@opencode-kit/sync/cli` and the repository's site. Read-only commands never mutate `node_modules` or the checkout.

## Sites

This package holds no accounts, packs, presets or patches of its own. A repository supplies them as a `SyncSite` (`@opencode-kit/sync/site`), which its entrypoint passes to `runOcSyncCli(argv, io, { site })`. Library functions such as `applyMachine`, `runDoctor`, `runCheck` and `initMachine` require `site`. Only the CLI has a default, `genericSite`, which has no packs, presets or accounts.

| Field | Supplies | Without it |
| --- | --- | --- |
| `baseConfig` | Shared settings, permissions and agents; which agents need a model (`routedAgents`) and which are denied every MCP server (`mcpDeniedAgents`) | Required |
| `packs` | The pack registry | Required |
| `instructions` | Whether `rules/personal/` must exist | Required |
| `presets` | Preset IDs, their loader and a recommendation for new machines | `preset` and `--preset` are refused |
| `accounts` | Validation and synthesis of `accounts`, starting accounts, reasons to refuse an apply, expected models and plugins that need a service restart | `accounts` is refused |
| `patches` | Check and apply for local dependency patches | A pack that requires patches fails the apply |
| `stockLauncher` | Recognition of an earlier launcher without an ownership marker | Such a file is a conflict |
| `pluginPaths` | Additional site-private plugin ID -> relative package path entries beyond public core plugins | Only public core plugins are recognized |
| `legacyOwners` | Exact legacy ownership markers for shims, schedules, copied skills, and Desktop overrides written by an earlier installer for the same site, and previous skill source roots | Only current `oc-sync` / `opencode-kit` markers and the current skills source are accepted |
| `migrate` | Clean-up of retired `machine.json` settings | Only the schema is checked |
| `parity` | Known replacements for `parity` and `init --from-existing` | They are reported as discrepancies |
| `legacyImport` | Translation of an existing configuration | `init --from-existing` is refused |
| `checklist`, `sandboxHomeLinks` | Further sign-ins for the checklist; files plugins read from the home directory during the load check | Nothing is added |

Every provider is denied first, whatever the site supplies. Packs then allow providers by name.

`@opencode-kit/sync/engine` has the compiler and the types for writing packs: `definePack`, `createPackRegistry`, `compileMachineConfig`, `validateMachineManifest` and `parseJsonc`. It writes nothing and starts no program.

Shims, copied skills, Desktop overrides, and scheduled checks carry exact ownership markers (`oc-sync-managed-shim: `, `oc-sync-managed-schedule: `, `managedBy: "oc-sync"`, and `opencode-kit:context-gauge-override\n`). Foreign or arbitrary markers are refused fail-closed. Sites migrating from an earlier installer name may opt into exact legacy markers via `site.legacyOwners`; recognized legacy shims and Desktop overrides are rewritten with the current markers on the next `apply`.

A site that moves its skills declares the previous roots in `legacyOwners.skillSourceDirs`, for example `() => ["skills"]` (relative to the checkout). `apply` then moves links and unmodified managed copies made from `<root>/<skill>` to the current source, even after the old root is deleted. Until then, `doctor` reports them as `stale`. Locally edited copies and links to anywhere else remain conflicts.

## Standalone npm / installed-package contract

`@opencode-kit/sync` can be consumed either from a site checkout (via a repository entrypoint that passes its `SyncSite`) or as an installed npm package:

- **Works standalone without a checkout (`oc-sync` CLI / programmatic API):**
  - `oc-sync --help`, pure compilation (`@opencode-kit/sync/engine`), `initMachine` / `applyMachine` / `runDoctor` / `runCheck` / `uninstallMachine` / `compareConfigParity` with a caller-provided `SyncSite` (or the minimal `genericSite` default on the CLI), and `schedule` / `skills` / `uninstall` operations against caller-provided directories.
- **Requires a site checkout or site hooks:**
  - `apply` git fast-forward and `check` remote git drift require a git checkout directory (`--no-git` skips git operations).
  - Workspace link verification (`node_modules/@opencode-kit/*`), repo-local CLI shim target scripts (`scripts/*.ts`), repo-local skills directories, and local dependency patches (`site.patches`) require a site checkout that provides those files and hooks.
  - Native helper builds (`native-helpers`) require the site checkout's Swift/Windows helper sources and platform toolchains.
  - Fleet deployment (`deploy --fleet`) requires a `remote-machines.json` inventory and SSH access to target hosts.

## Commands

| Command | Mutates | Purpose |
| --- | --- | --- |
| `oc-sync init [--from-existing [path]] [--preset <id>] [--label <name>] [--surface <desktop\|headless>] [--no-apply] [--dry-run] [--json]` | Yes (unless `--dry-run`) | Create `machine.json` from a preset or an existing OpenCode config, emit a Human-Only Checklist, and optionally run `apply` |
| `oc-sync apply [--dry-run] [--hot-only] [--restart] [--non-interactive] [--no-git] [--skip-model-check] [--json]` | Yes (unless `--dry-run`) | Pull `origin main` (unless `--no-git`), reconcile dependencies, patches, native helpers, CLI shims, skills, Desktop overrides, `opencode.jsonc`, and `AGENTS.md`, and safely handle activation/restarts |
| `oc-sync check [--notify] [--no-git] [--json]` | No | Strictly read-only check for remote updates via `git ls-remote origin refs/heads/main` (non-interactive, bounded timeout, zero `.git/` writes), dirty worktree (`git --no-optional-locks status --porcelain`), live drift (`appliedCommit`, `opencode.jsonc`, `AGENTS.md`, modified or deleted `package-lock.json`, site patches), `pendingRestart`, and workspace/runtime blockers. With `--no-git`, skips all git commands. With `--notify`, sends an OS notification only when action is needed |
| `oc-sync schedule <install\|status\|remove> [--interval <minutes>] [--dry-run] [--json]` | Install/remove only | Strictly opt-in manager for native OS user schedulers that run `oc-sync check --notify` periodically (default every 60 minutes). Never installed automatically by `oc-sync apply` |
| `oc-sync doctor [--smoke] [--json]` | No | Full cross-platform health diagnostics covering OpenCode host pins, workspace links, `--preserve-symlinks`, config/instructions/patch/helper/shim/skill/override parity, CLI shim `PATH` presence, optional scheduled-check health, live service plugins/logs, and optional isolated `--smoke` model load |
| `oc-sync deploy --fleet [--to <alias>] [--fleet-file <path>] [--dry-run] [--hot-only] [--restart] [--concurrency <n>] [--json]` | Remote hosts | Run `oc-sync apply --non-interactive --json` concurrently over hardened SSH across hosts in `remote-machines.json` |
| `oc-sync parity --against <path> [--no-normalize-paths] [--json]` | No | Compare compiled configuration behavior against an existing config across both legacy and workspace plugin layouts |
| `oc-sync uninstall [--dry-run] [--json]` | Yes (unless `--dry-run`) | Fail-closed reverse-order removal of `oc-sync`-managed artifacts (including opt-in scheduled checks) without touching `machine.json`, secrets, databases, backups, or hand-edited files |

Common flags accepted where relevant: `--config-dir <path>`, `--checkout-dir <path>`, `--home-dir <path>`, `--bin-dir <path>`, `--json`, `-h` / `--help`.

## Exit codes

| Code | Constant | Meaning |
| --- | --- | --- |
| `0` | `EXIT_OK` | Success. For `doctor`, warnings without hard failures exit `0`. For `check`, clean checks and informational drift/update findings exit `0` (keeping scheduled OS tasks healthy instead of looking like crashed daemons; inspect JSON `upToDate` / `actionNeeded` or stdout) |
| `1` | `EXIT_ERROR` | Hard error or failure (missing/malformed `machine.json` or `sync-state.json`, compile failure, broken workspace links, `--preserve-symlinks` active, doctor failures, uninstall refusals, or scheduler registration failure) |
| `2` | `EXIT_MIGRATION_REQUIRED` | Human decision required: unsupported `schemaVersion`, removed or renamed pack or preset, or an override whose expected value drifted |

## Pre-write provider policy gate & detached idle-wait handoff

Before modifying any live configuration or managed artifacts under `<configDir>`, `oc-sync apply` compares the existing live config's `provider.use` policies against the compiled config. When the live config is absent, unparseable, lacked a deny-all `provider.use` rule, or the new config newly denies a previously allowed provider, `apply` probes the live OpenCode service over loopback HTTP (`GET /api/session/active` with strict status parsing plus `GET /api/session/<id>`, falling back to current-turn assistant messages after the latest user message in `GET /api/session/<id>/context`) after staged config and isolated model-load validation and again after checkout-only native-helper builds immediately before live backups and writes:

- **Identical or expanding policies:** the gate does not trigger; Day-2 applies with busy sessions proceed and defer service restarts as usual.
- **Affected busy session or unreachable service at the initial gate:** `apply` (including `init` without `--no-apply`) refuses cleanly (`exit 1`) leaving live configuration and managed artifacts (`opencode.jsonc`, `AGENTS.md`, `sync-state.json`, CLI shims, skills, and Desktop overrides) untouched—while earlier manifest migration (`machine.json`) or checkout-local dependency/patch preparation may already have run—and advises running `oc-sync apply --restart` or applying from an external terminal when idle.
- **Affected session starting after that gate:** the policy is re-checked immediately before `opencode.jsonc` is swapped. A denied session (or unreachable service) at this point still refuses the swap (`exit 1`) and leaves `opencode.jsonc` and `AGENTS.md` unchanged, but CLI shims, skills, and Desktop overrides may already have been reconciled; any such changes are recorded in `sync-state.json`.
- **Unknown model:** a busy session on the default model names it only in its current-turn assistant replies, so until the current turn's reply begins it counts as affected.
- **In-chat `oc-sync apply --restart`:** when `OPENCODE_SESSION_ID` matches a session currently in `busySessions` and either the policy gate detected an affected session or a service restart is required, `apply --restart` leaves live configuration and managed artifacts (`opencode.jsonc`, `AGENTS.md`, `sync-state.json`, shims, skills, overrides) untouched (earlier manifest migration or checkout dependency/patch preparation may already have run), claims an exclusive atomic reservation with a random ownership token and carried-forward `requiredActivation` obligations in `<configDir>/sync-handoff.json` (`0600` on POSIX), opens a unique per-attempt private log file (`sync-handoff-<token>.log` via `O_CREAT | O_EXCL`), spawns a detached idle-wait worker (`shell: false`, non-symlink entrypoint, with `OPENCODE_SESSION_ID` and `OPENCODE_PARENT_SESSION_ID` stripped from both the worker and service-restart environments), and exits `0` (`handoffScheduled: true`) with closing instructions recommending a new chat after setup. On `--dry-run`, it previews the planned handoff with zero writes and zero process spawn.
- **Worker lifecycle & observability:** the detached worker verifies reservation ownership (`token` + `pid`) before every state transition and immediately before `apply`, rejects direct `apply-handoff` calls without matching reservation ownership or with unsupported flags such as `--dry-run`, polls until all sessions are idle before its deadline (default 1500 ms interval, 15 minute deadline), applies with `--restart --no-git --non-interactive` honoring carried-forward `requiredActivation`, treats incomplete service activation (`pendingRestart.level` of `service` or `service+desktop`) as `failed`, updates `sync-handoff.json` (`waiting` -> `applying` -> `applied` / `failed` / `expired`), and exits non-zero on `failed` or `expired`. `oc-sync check` and `oc-sync doctor` surface active, stale, failed, expired, or invalid handoffs; a subsequent successful direct `apply` clears superseded terminal/stale records; `oc-sync uninstall` validates `sync-handoff.json` before removing any managed artifact and removes valid inactive records fail-closed.

## Day-2 workflow

1. Check status without changing anything:
   ```sh
   oc-sync check
   ```
2. Preview changes before applying:
   ```sh
   oc-sync apply --dry-run
   ```
3. Reconcile the machine (restarts safely if needed when idle, or records `pendingRestart` when sessions are busy):
   ```sh
   oc-sync apply
   ```
4. Verify full host health:
   ```sh
   oc-sync doctor
   ```

## Optional scheduled read-only checks

Scheduled checks are strictly opt-in and never created by `oc-sync apply`.

- Enable (default interval: 60 minutes):
  ```sh
  oc-sync schedule install
  oc-sync schedule install --interval 30
  ```
- Inspect status:
  ```sh
  oc-sync schedule status
  ```
- Remove:
  ```sh
  oc-sync schedule remove
  ```

Installed scheduler files are tracked in `sync-state.json` under `managedArtifacts` (`kind: "scheduled-check"`), preserved across `oc-sync apply`, checked by `oc-sync doctor` when installed (missing receipts never report healthy), and unregistered/removed fail-closed through one shared atomic lifecycle used by both `oc-sync schedule remove` and `oc-sync uninstall`. `oc-sync schedule install` refuses to overwrite unowned files or foreign OS registrations and rolls back files and OS registration if registration or `sync-state.json` persistence fails.

## Platform notes

- **macOS (`darwin`):**
  - Notifications (`oc-sync check --notify`) invoke `osascript` with `on run argv`, passing title and body strictly as arguments (never interpolated into AppleScript source), and skip gracefully in SSH sessions.
  - Scheduled checks install `<home>/Library/LaunchAgents/com.opencode-kit.oc-sync-check.plist` and register with `launchctl bootstrap` / `bootout` under `gui/<uid>`.
  - Rollback commands use POSIX `cp` / `ln -sfn`; private files and backup directories use POSIX modes `0600` / `0700`.
- **Linux (`linux`):**
  - Notifications use `notify-send` when `DISPLAY` or `WAYLAND_DISPLAY` is present and skip gracefully on headless/SSH hosts or when `notify-send` is absent.
  - Scheduled checks install `<XDG_CONFIG_HOME or ~/.config>/systemd/user/opencode-oc-sync-check.{service,timer}` (escaping `%` as `%%` and `$` as `$$` in `ExecStart=`) and enable via `systemctl --user`. If no user systemd session is active, `schedule install` fails cleanly with actionable guidance (`loginctl enable-linger` or cron) and leaves no orphan files.
  - Standalone `skills-sync` CLI resolves the config directory via shared XDG paths (`$XDG_CONFIG_HOME/opencode` or `~/.config/opencode`).
- **Windows (`win32`):**
  - OpenCode config, data, state, and cache directories default to `<home>\.config\opencode`, `<home>\.local\share\opencode`, `<home>\.local\state\opencode`, and `<home>\.cache\opencode` (honoring `XDG_*_HOME` overrides, matching `opencode debug paths`), rather than `%APPDATA%` or `%LOCALAPPDATA%`.
  - Notifications use a static PowerShell toast script reading title/body from environment variables (`OPENCODE_NOTIFY_TITLE` / `OPENCODE_NOTIFY_BODY`, XML-escaped) with zero command interpolation, and skip gracefully in headless/SSH/Services/CI sessions.
  - Scheduled checks write `<configDir>/scheduled-check-task.xml` (with a valid `<Principals><Principal id="Author">` block matching `<Actions Context="Author">`) and register Windows Scheduled Task `OpenCode-oc-sync-check` via `schtasks.exe /Create /XML ... /F`, invoking `node.exe` directly and rejecting `%` in scheduled-task paths because Windows Task Scheduler expands `%VAR%` references independently of `cmd.exe`. Status checks inspect `<Enabled>` flags in `schtasks.exe /Query /TN ... /XML` locale-independently.
  - Backup rollback commands, `.ps1` shims, PATH hints, and PowerShell fleet commands escape ASCII apostrophes and Unicode typographic quotes (`\u2018`–`\u201F`) safely. POSIX `chmodSync` calls are guarded on `win32` because Windows relies on user-profile NTFS ACLs rather than POSIX mode bits.
  - `oc-sync doctor` warns with PowerShell instructions if installed CLI shims (such as `<home>/.local/bin`) are not on `PATH`.
  - `oc-sync deploy --fleet` supports PowerShell SSH targets when tagged `"powershell"` in `remote-machines.json` and refuses ambiguous Windows targets rather than blindly sending POSIX `env PATH=...`.

## Modules

- `engine/`: pure `machine.json` validation and configuration compiler.
- `site.ts`: the `SyncSite` contract and `genericSite`.
- `cli.ts`: `oc-sync` argument parser, text formatters, and CLI runner (`runOcSyncCli`).
- `check.ts`: read-only drift/update checker (`runCheck`) and injection-safe OS notifier (`sendOsNotification`, `buildOsNotificationCommand`).
- `schedule.ts`: opt-in native OS scheduler manager (`installSchedule`, `removeSchedule`, `getScheduleStatus`, `renderScheduleFiles`).
- `init.ts`: `initMachine` (preset/import manifest builder, legacy `machine-rules.md` detection, Human-Only Checklist).
- `apply.ts`: declarative reconciler, workspace bootstrap handoff, safe activation, and `sync-state.json` persistence.
- `doctor.ts`: cross-platform health diagnostics (`runDoctor`).
- `fleet.ts`: concurrent hardened SSH fleet deployer (`deployFleet`, `buildFleetRemoteCommand`).
- `handoff.ts`: detached idle-wait handoff state (`sync-handoff.json`), single-flight guard, spawner, polling worker, and session-env stripping.
- `uninstall.ts`: fail-closed reverse-order uninstaller (`uninstallMachine`, `removeManagedArtifact`).
- `instructions.ts`: shared four-layer instruction compiler/receipt/reconciler (`rules/core/`, `rules/personal/` where present, enabled pack fragments, Layer 4 inventory + optional `machine-local.md`).
- `parity.ts`: `compareConfigParity` across legacy and workspace plugin layouts.
- `probes.ts`: read-only host binary/secret/service/log probes and diagnostic redaction.
- `migrations.ts`: `machine.json` schema validation, override drift detection, and exit codes.
- `state.ts`: `sync-state.json` receipt, atomic writes, and private backups with platform-native rollback commands.
- `workspace-links.ts`: workspace symlink verification (`node_modules/@opencode-kit/*`) and `--preserve-symlinks` detection.
- `cli-shims.ts`, `native-helpers.ts`, `skills.ts`: cross-platform CLI shim (with `PATH` verification), native helper, and skills managers.

## Files on the machine

Both live in OpenCode's configuration directory (`$XDG_CONFIG_HOME/opencode`, or `<home>/.config/opencode` on all platforms) and are never tracked in git.

| File | Contents |
| --- | --- |
| `machine.json` | Desired machine declaration. The site defines its packs, presets and accounts |
| `sync-state.json` | Receipt of the last sync: commit, hashes, known packs, pending restart, and managed artifacts. Written by `oc-sync` only |
| `sync-handoff.json` | State record (`0600` on POSIX) for a detached idle-wait handoff scheduled by in-chat `oc-sync apply --restart` (`waiting`, `applying`, `applied`, `failed`, or `expired`). Inspected by `check`/`doctor` and removed fail-closed by `uninstall` |

An unknown or malformed `sync-state.json` is refused because `uninstall` removes what it lists. One with another `schemaVersion` throws `SyncStateSchemaVersionError` (exit code `2`).
