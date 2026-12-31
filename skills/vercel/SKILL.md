---
name: vercel
description: Use when working with Vercel projects from the terminal — adding, changing, or removing environment variables, checking which values each environment receives, custom environments such as staging, and redeploying so changes take effect. Covers the Vercel CLI and REST API, team scoping, and known CLI traps that silently store blank values or fragment variables.
---

# Vercel

Procedures for changing Vercel project configuration reliably. Most time lost on Vercel comes from CLI commands that report success while doing the wrong thing, so every change ends with verification.

Changing production configuration is outward-facing. Follow the global rules on confirmation and on confirming the target organization and project.

## 1. Target the right team and project

The CLI may default to a personal account rather than the team that owns the project, and then report that projects or deployments do not exist. Pass `--scope <team-slug>` on every command.

```bash
vercel teams ls                                   # team slugs and IDs
vercel project ls --scope <team-slug>             # confirm the project lives here
```

Commands such as `vercel env` and `vercel redeploy` need a linked directory. Link a scratch directory outside any repository rather than relying on a repository's `.vercel/project.json`, which can be stale or point at the wrong team:

```bash
mkdir -p /tmp/vercel-<project> && cd /tmp/vercel-<project>
vercel link --yes --scope <team-slug> --project <project-name>
cat .vercel/project.json   # projectId, and orgId (the team ID) for API calls
```

Delete the scratch directory when finished.

## 2. Understand how variables are stored

A variable is a record with a `target` array (`production`, `preview`, `development`) and a `customEnvironmentIds` array (custom environments such as `staging`). One record should cover every environment that shares a value; that shows as one row in the dashboard.

- Creating a variable one environment at a time produces separate records per environment. It works at runtime, but every later edit must touch each copy.
- Removing a record (`vercel env rm`) removes it from every environment it covers, not just the one named. Do not use removal to change a single environment.
- An environment that needs a different value requires its own record: one shared record for the matching environments, plus one for the divergent environment.

Inspect current records before changing anything:

```bash
vercel env ls --scope <team-slug>
vercel api "/v10/projects/<projectId>/env?teamId=<teamId>" --scope <team-slug>
```

## 3. Change values

**Existing variable** — update in place; this preserves its environment coverage. Check `vercel env update --help` for the installed CLI's syntax. Either form below has worked:

```bash
vercel env update MY_VAR --value 'new-value' --yes --scope <team-slug>
printf '%s' 'new-value' | vercel env update MY_VAR production --yes --scope <team-slug>
```

When piping the value, the environment argument is required, and a record spanning several environments must be updated once per environment.

**New variable** — create a single record covering every intended environment through the REST API, using `vercel api` so the request uses the CLI's own authentication. Copy the `target` and `customEnvironmentIds` from an existing shared variable.

```bash
MY_VAR_VALUE='value' node -e 'process.stdout.write(JSON.stringify({
  key: "MY_VAR",
  value: process.env.MY_VAR_VALUE,
  type: "encrypted",
  target: ["production", "preview", "development"],
  customEnvironmentIds: ["env_..."]
}))' | vercel api "/v10/projects/<projectId>/env?teamId=<teamId>" -X POST --input - --scope <team-slug> --silent
```

Custom environment IDs:

```bash
vercel api "/v9/projects/<projectId>/custom-environments?teamId=<teamId>" --scope <team-slug>
```

**Sensitivity** — non-secret configuration (model IDs, provider names, flags) should use `"type": "encrypted"` or `--no-sensitive`, so it can be read back and verified. Reserve sensitive (write-only) storage for real secrets.

## 4. Known traps

These were observed on Vercel CLI 54.6.0. Behavior may change between versions; consult `--help` when something looks different.

- Piping a value into `vercel env add` reported success but stored an empty value for some environments. Prefer the API for creation.
- `vercel env add --value ... --yes` for Preview looped asking for a git branch, and hung for another environment. If `env add` for all Preview branches is unavoidable: `printf '\n' | script -q /dev/null vercel env add MY_VAR preview --no-sensitive`.
- Variables added to Production, Preview, or custom environments may default to sensitive, so `vercel env pull` reads them back blank even though deployments receive them. This is indistinguishable from the blank-value bug above until the variable is made readable.
- Raw `curl` requests using the token in `~/Library/Application Support/com.vercel.cli/auth.json` (on macOS) can fail as unauthorized while the CLI still works. Use `vercel api` instead of treating that as lost access.

## 5. Verify every environment

Confirm the value each environment will actually receive. Write pulled files outside any repository, delete them immediately, and never print secret values — for secrets, check only that the value is non-empty.

```bash
for e in production preview development; do
  vercel env pull /tmp/.envcheck --environment="$e" --yes --scope <team-slug> >/dev/null 2>&1
  printf '%s: ' "$e"; grep '^MY_VAR=' /tmp/.envcheck || echo '(none)'
  rm -f /tmp/.envcheck
done
```

Check custom environments the same way by name. An empty or missing line means the value is unset or stored as sensitive; for non-secret configuration, fix it and check again.

## 6. Make it live

Changes take effect only on a new deployment. A source deployment (for example a push to the production branch) builds with current values, so no separate redeploy is needed. For a configuration-only change, redeploy the latest deployment of each affected environment; production and each custom environment are separate deployments.

```bash
vercel ls <project-name> --scope <team-slug>
vercel redeploy <deployment-url> --scope <team-slug>
```

After the deployment is Ready, exercise the feature that reads the variable when that can be done safely.
