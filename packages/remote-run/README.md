# `@opencode-kit/remote-run`

Run commands inside a synced copy of a Git repository on another machine or VM over plain SSH.

Target machines do not need OpenCode installed—only SSH, POSIX `sh`, `tar`, `base64`, Git, and the project's own toolchains. Model subscriptions, logins, and conversations stay on the local machine. Project secret files are transferred only when the machine registry or the command explicitly allows it.

## Installation

Install the CLI shim onto your `PATH` (for example `~/.local/bin/remote-run`) pointing to `packages/remote-run/cli.ts`, or invoke the entry point directly with Node:

```sh
node packages/remote-run/cli.ts --help
```

## Commands

```text
remote-run -- sh -c 'npm ci && npm test'
remote-run [--on <machine>] [--require <tag>]... [--fetch <path>]... [--secrets | --no-secrets] [--timeout <s>] -- <command> [args...]
remote-run machines
remote-run clean <machine> [--orphans | --older-than <days> | --all]
```

- Arguments after `--` execute as an argument vector and are never re-joined into a shell string. Use `-- sh -c '...'` for compound commands, pipes, or shell variables.
- `remote-run machines` probes every registered machine in parallel and reports reachability, live OS/arch, CPU cores, 1-minute load (and load per core), available memory, free disk at `workRoot`, active runs against capacity, and whether headroom is `available` or `overloaded`. Exits `0` with `No remote machines configured` when no registry exists.
- `remote-run clean <machine>` removes unlocked copies created by this client under `workRoot` matching `--orphans`, `--older-than <days>`, or `--all`, and sweeps any leftover secrets recorded in `meta/secrets` from kept unlocked copies. Locked copies, recently used copies, and directories without this client's `meta/marker` are left untouched.

## Configuration (`remote-machines.json`)

Configure remote machines in a machine-local, untracked JSON file at `~/.config/opencode/remote-machines.json`. Unknown fields at top level or per machine are rejected. SSH connection details, keys, and host-key pinning live in `~/.ssh/config`.

```json
{
  "machines": {
    "build-linux": {
      "description": "Linux build host",
      "tags": ["linux", "x86_64"],
      "path": "/usr/local/bin:/usr/bin:/bin",
      "env": {
        "NPM_CONFIG_CACHE": "/var/cache/remote-run/npm"
      },
      "workRoot": "/var/tmp/remote-run",
      "sharesLocalHost": false,
      "allowedProjects": ["/path/to/repo"],
      "sendSecretsByDefault": false,
      "maxActiveRuns": 2,
      "maxLoadPerCore": 1.5,
      "minAvailableMemMB": 2048,
      "minFreeDiskMB": 1024
    }
  }
}
```

### Fields

- `description`: human-readable summary.
- `tags`: optional free-form capability tags (for example `gpu`, `postgres17`, `real-hardware`). OS (`macos`, `linux`) and architecture (`arm64`, `x86_64`) tags are detected live from each target.
- `path`: explicit `PATH` for remote commands and `git-receive-pack` (non-interactive SSH starts with minimal system paths).
- `env`: optional extra environment variables (for example shared package cache paths). Cannot override supervisor-managed variables (`PATH`, `HOME`, `TMPDIR`, `USER`, `LOGNAME`, `REMOTE_RUN_ID`).
- `workRoot`: dedicated absolute directory on the target for synced copies. Empty paths, `/`, and home directories are rejected statically and dynamically against the target's `$HOME`.
- `sharesLocalHost`: set `true` for a VM sharing the same physical host. Auto-selection skips `sharesLocalHost` machines unless targeted with `--on` or `--require`.
- `allowedProjects` (required): `"all"` to allow every repository, or an array of canonical local paths of allowed original checkouts (`[]` allows none). Registered Git worktrees resolve to their original checkout via `--git-common-dir` and `git worktree list --porcelain`. Unregistered `.git` pointers are refused even with `"all"`.
- `sendSecretsByDefault` (required): `true` sends matching project secret files unless `--no-secrets` is passed; `false` sends them only with `--secrets`.
- Optional headroom limits:

  | Field | Default | Run refused when |
  | --- | --- | --- |
  | `maxActiveRuns` (positive integer) | `2` | that many runs are already active under `workRoot` |
  | `maxLoadPerCore` (positive number) | `1.5` | 1-minute load average divided by CPU cores exceeds this |
  | `minAvailableMemMB` (positive integer) | `2048` | available memory is lower |
  | `minFreeDiskMB` (positive integer) | `1024` | free disk on the `workRoot` volume is lower |

An entry missing `allowedProjects` or `sendSecretsByDefault` is rejected. Machine allowances, secret defaults, and headroom limits must be maintained by the machine administrator and never modified by agents.

## Security posture and guarantees

- **Repository guardrails:** Strips caller `GIT_*` environment variables before probing or syncing. Rejects non-Git directories, bare repositories, submodules (`.gitmodules`, gitlinks, nested repos), and Git LFS or filter-using repositories before checking `allowedProjects`.
- **Overload protection & auto-selection:** Probes targets before transferring files and refuses overloaded machines with exit `125` (no local fallback, no override flag). The remote supervisor also enforces `maxActiveRuns` atomically under `workRoot`. Without `--on`, auto-selection picks the eligible machine furthest from its limits.
- **Isolated Git snapshots:** Builds a parentless snapshot commit from tracked and non-ignored untracked files in a private (`0700`) client-side bare cache (`~/.cache/opencode/remote-run/snapshots/<alias>/<key>/git`), leaving the local repository untouched. Pushes incrementally and hard-resets the remote copy while preserving ignored directories (such as `node_modules`).
- **Secret exclusion & cleanup:** Secret files (`.env*`, `secrets/` at any depth, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.ppk`, `.npmrc`, `.netrc`, `.pypirc`, and private SSH keys) are always excluded from Git snapshots (with verified exceptions for unchanged committed `.env*.example`/`.sample`/`.template` files and structurally validated Keynote `.key` archives). When secrets are sent, they travel inside the supervised session after cleanup handlers are armed, are recorded in `meta/secrets` before writing, and are unlinked and verified gone on exit, timeout, signal, or disconnect. Unconfirmed secret removal keeps the record, skips `--fetch`, exits `125`, and blocks further runs of that copy until cleaned.
- **Hardened SSH & single supervised session:** Every SSH call uses `-T`, `BatchMode=yes`, short `ConnectTimeout`, keepalives, `SendEnv=-*`, and disables agent, X11, port forwarding, multiplexing, and TTY allocation. One POSIX `sh` supervisor owns locking, sync, secret cleanup, process-group isolation (`setsid`/`set -m`), watchdog timeout, and teardown.
- **Output fetching (`--fetch`):** Copies relative paths back inside the supervised session after verifying they do not touch `.git`, `.env*`, tracked files, or symlinks on either side.
- **Exit codes:** The remote command's exit code passes through; `124` indicates timeout; `125` indicates a `remote-run` refusal, interruption, connection loss, failed `--fetch`, or unconfirmed secret cleanup.
