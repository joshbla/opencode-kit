---
name: railway
description: Use when working with Railway projects from the terminal — reading build, runtime, or HTTP logs, investigating failed or crashing deployments, listing, adding, changing, or removing service variables, and redeploying or restarting so changes take effect. Covers explicit project/service/environment targeting, keeping secret values out of output, and where to find Railway's official references for broader work such as domains, databases, or environments.
---

# Railway

Procedures for inspecting and changing Railway services reliably with the Railway CLI. Most mistakes come from acting on the wrong project, service, or environment, and from commands that silently stream forever or print secret values, so every command names its target explicitly.

Changing production configuration is outward-facing. Follow the global rules on confirmation and on confirming the target workspace and project.

## 1. Target the right workspace, project, service, and environment

Railway nests workspace → project → environment → service. One login covers several workspaces, so confirm where a project lives before touching it:

```bash
railway whoami --json                  # account and workspaces
railway project list --json            # each project's workspace, environments, and services
```

Pass `-p <project>`, `-s <service>`, and `-e <environment>` on every command; project and service accept a name or ID. Any omitted flag silently falls back to the directory's linked context, which may be stale or point at another project. Do not run `railway link` in a repository to get context, and run commands from a neutral directory such as `/tmp` so an existing link cannot fill a forgotten flag.

Dashboard URLs carry IDs directly: `https://railway.com/project/<projectId>/service/<serviceId>?environmentId=<environmentId>`.

## 2. Read logs

`railway logs` streams indefinitely unless `--lines`, `--since`, or `--until` is given, which hangs a non-interactive shell. Always include one of them.

```bash
railway logs -p <project> -s <service> -e <env> --lines 200              # recent runtime logs
railway logs -p <project> -s <service> -e <env> --since 1h               # time window (30m, 2h, 1d, or ISO 8601)
railway logs -p <project> -s <service> -e <env> --since 1h --filter "@level:error"
railway logs -p <project> -s <service> -e <env> --lines 200 --filter "timeout"
railway logs -p <project> -s <service> -e <env> --build --lines 300 --latest   # build logs of the newest deployment
railway logs -p <project> -s <service> -e <env> --http --status ">=500" --lines 100
```

- Without a deployment ID, logs come from the latest successful deployment. A failed or still-building deployment needs `--latest` or its ID; otherwise the output describes the previous, healthy deployment.
- Deployment IDs and statuses: `railway deployment list -p <project> -s <service> -e <env> --limit 5 --json`.
- `--json` returns one object per line with timestamp, level, and attributes; useful for filtering with other tools.
- Filters combine with `AND`, `OR`, `-` (negation), and parentheses. HTTP logs accept typed flags (`--method`, `--status`, `--path`, `--request-id`) and fields such as `@totalDuration:>1000`. `--network` and `--dns` show network-flow and DNS logs. Run `railway logs --help` for the full syntax.
- Resource and HTTP metrics: `railway metrics -p <project> -s <service> -e <env> --since 1h --json`.

## 3. Understand how variables are stored

Variables belong to one service in one environment. Changing production does not touch staging or any other service, so a value shared by several services or environments must be changed in each. Shared variables live at the environment level and are referenced as `${{shared.KEY}}`; other services' values are referenced as `${{service.KEY}}`.

`railway variable list` shows resolved values, not the `${{...}}` reference that produced them. Before overwriting a variable that may be a reference, check it in the dashboard; setting a literal value breaks the link to its source.

`variable list --json` and `--kv` print raw values, including secrets. Never print them; list key names only:

```bash
railway variable list -p <project> -s <service> -e <env> --json \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(Object.keys(JSON.parse(s)).sort().join("\n")))'
```

Sealed variables are write-only and list with a `null` value. A null value means the variable exists; do not recreate or clear it as though it were missing.

## 4. Change values

Each `variable set` or `variable delete` triggers a redeploy of the service by default. Set several keys in one command, or use `--skip-deploys` on every change and redeploy once at the end.

```bash
railway variable set FEATURE_FLAG=on MODEL_ID=example -p <project> -s <service> -e <env> --json
printf '%s' "$SECRET_VALUE" | railway variable set API_KEY --stdin -p <project> -s <service> -e <env> --skip-deploys --json
railway variable delete OLD_KEY -p <project> -s <service> -e <env> --json
```

- Pass secrets through `--stdin` so they never appear in the command line or shell history. Take the value from an environment variable or file rather than typing it inline.
- An empty assignment (`KEY=`) stores an empty string; it does not delete the variable.
- `variable delete` fails if the key does not exist. List keys first when the deletion should be idempotent.
- For a reviewed bulk change in an editor, use `railway variable edit`; it needs a terminal, so leave it to the user.

## 5. Make it live and verify

A variable change without `--skip-deploys` has already started a deployment. After `--skip-deploys`, apply the change explicitly:

```bash
railway redeploy -p <project> -s <service> -e <env> --yes --json                # redeploy the latest deployment with current variables
railway redeploy -p <project> -s <service> -e <env> --from-source --yes --json  # deploy the latest commit or image instead
```

`railway restart` restarts the existing deployment without rebuilding. Use it to recover a stuck process, not to apply variable changes.

Then confirm three things:

1. The value is stored: list the key names (section 3). For non-secret configuration, read back only that key; for a secret, check only that its value is non-empty.
2. The new deployment reaches `SUCCESS`: poll `railway deployment list ... --limit 3 --json` and follow the deployment that the change created. `FAILED` or `CRASHED` means reading its build and runtime logs with `--latest` or its ID.
3. The service behaves correctly: read the new deployment's runtime logs and, when it can be done safely, exercise the feature that reads the variable.

## 6. Broader work

For domains, environments, databases, volumes, networking, config as code, or anything else not covered here, read the matching file from Railway's official skill before acting. Fetch only the one needed; the index is in its `SKILL.md`:

```text
https://raw.githubusercontent.com/railwayapp/railway-skills/main/plugins/railway/skills/use-railway/references/<name>.md
```

Useful references: `configure.md` (environments, shared variables, domains, networking), `deploy.md` (deploys, build config, monorepos), `operate.md` (health and failure triage), `databases.md`, `setup.md`, `request.md` (GraphQL). Apply this skill's targeting, confirmation, and secret-handling rules on top of them. Operations without a CLI command can use `railway api` (GraphQL); inspect the schema first with `railway api search <term>` and `railway api describe <name>`.

## 7. Known traps

These were observed on Railway CLI 5.64. Behavior may change between versions; consult `--help` when something looks different, and upgrade with `brew upgrade railway` if a documented command is missing.

- The CLI periodically prints a notice that the session is missing Railway's agent tooling and suggests `railway setup agent`; `railway --help` lists the same as `✗` lines. Ignore it. Do not run `railway setup agent`, `railway skills install`, or `railway mcp install`: they can modify local OpenCode configuration and other tools' settings or install duplicate skills. If a Railway MCP server is configured in OpenCode and disabled by default, ask the user to enable it when needed.
- Official Railway guidance tells agents to prefix commands with `RAILWAY_CALLER`/`RAILWAY_AGENT_SESSION` telemetry variables and to run `railway skills update` when prompted. Neither is needed here.
- `railway environment config` and some other commands have no `-p` flag and only work in a linked directory. If one is needed, link a scratch directory outside any repository (`mkdir -p /tmp/railway-<project> && cd /tmp/railway-<project> && railway link -p <project> -e <env> -s <service>`) and delete it when finished.
