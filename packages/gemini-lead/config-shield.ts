// Hides the user's own Antigravity customizations from the lead's agy (macOS). agy loads them for every launch and has no
// flag against it: MCP servers it starts itself, hooks, rules, skills, agents, and a permission preset that can approve
// commands without asking. The sandbox allows everything else, so projects, shells, tools, the everyday sign-in and agy's
// own conversations work as usual. It is not a security boundary against the model: `launchctl` or `open` can leave it.
import { spawnSync } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec"
const CLI = "antigravity-cli"
const SETTINGS = `${CLI}/settings.json`
const SIGN_IN = `${CLI}/antigravity-oauth-token`
const MCP_TOKENS = `${CLI}/mcp_oauth_tokens.json`

/** Where agy looks for instructions and skills outside `~/.gemini/config`, relative to `~/.gemini`. */
export const PERSONAL_DISCOVERY = ["AGENTS.md", "GEMINI.md", "skills", `${CLI}/skills`] as const
/** Relative to `~/.gemini`. `mcp` and `plugin_data` hold what agy keeps for its own servers and plugins. agy's program names
 * `antigravity-cli/hooks.json`, although its documentation says that hooks load only from `config`. */
export const HIDDEN = ["config", ...PERSONAL_DISCOVERY, `${CLI}/hooks.json`, `${CLI}/mcp`, `${CLI}/plugin_data`] as const

/** macOS refuses to start setuid programs in any sandbox. These two only read, and developer tools rely on them. */
const UNSANDBOXED = ["/bin/ps", "/usr/bin/top"] as const

export const seatbeltRegexEscape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
export const seatbeltRegexLiteral = (pattern: string) => {
  if (/[\x00-\x1f\x7f"]/.test(pattern)) throw new Error("Unsupported control or quote character in sandbox regex path")
  return `#"${pattern}"`
}

const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined
/** The sandbox compares resolved paths, so a link needs a rule for itself and one for its target. */
const both = (path: string) => existsSync(path) ? [...new Set([path, realpathSync(path)])] : [path]

function shieldPaths(home: string) {
  const root = join(realpathSync(home), ".gemini")
  const roots = both(root)
  const cli = roots.flatMap(item => both(join(item, CLI)))
  const at = (name: string) => [...new Set((name.startsWith(`${CLI}/`) ? cli.map(item => join(item, name.slice(CLI.length + 1))) : roots.map(item => join(item, name))).flatMap(both))]
  return { hidden: HIDDEN.flatMap(at), tokens: at(MCP_TOKENS), settings: at(SETTINGS), signIn: at(SIGN_IN), parents: [...new Set([...roots, ...cli])] }
}

export function shieldProfile(home: string): string {
  const { hidden, tokens, settings, parents } = shieldPaths(home)
  const rules = (kind: string, paths: readonly string[]) => paths.map(path => `(${kind} ${JSON.stringify(path)})`).join(" ")
  return [
    "(version 1)",
    "(allow default)",
    // Names file-read-data as well: a rule for that exact operation outranks a later file-read* rule.
    `(deny file-read* file-read-data file-write* ${rules("subpath", hidden)} ${tokens.map(path => `(regex ${seatbeltRegexLiteral(`^${seatbeltRegexEscape(path)}`)})`).join(" ")})`,
    // A permission agy saves there would answer later requests, here and in the user's other agy sessions, before OpenCode is asked.
    `(deny file-write* ${rules("literal", settings)})`,
    // Moving a parent folder away would move what it holds out of these rules.
    `(deny file-write-unlink ${rules("literal", parents)})`,
    `(allow process-exec* (with no-sandbox) ${rules("literal", UNSANDBOXED)})`,
  ].join("\n")
}

export type ProfileOf = (home: string) => string

function runShielded(profile: string, script: string, args: readonly string[], env: NodeJS.ProcessEnv, sandboxExec: string): string {
  const { error, status, stdout, stderr } = spawnSync(sandboxExec, ["-p", profile, "/bin/sh", "-c", script, "sh", ...args], {
    encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/bin:/bin", ...env },
  })
  if (error !== undefined) throw error
  if (status !== 0 || !stdout.endsWith("checked\n")) throw new Error(`the check did not finish (status ${status}${stderr.trim() === "" ? "" : `, ${stderr.trim()}`})`)
  return stdout.slice(0, -"checked\n".length).trim()
}

const PROOF = `
no() { if "$@" >/dev/null 2>&1; then echo "allowed: $*"; fi; }
yes() { if ! "$@" >/dev/null 2>&1; then echo "blocked: $*"; fi; }
read_() { /bin/cat "$1"; }
write_() { ( : >> "$1" ); }
cd "$HOME/.gemini" || exit 1
for name in "$@"; do
  no [ -e "$name" ]
  no read_ "$name/item"; no read_ "$name"
  no write_ "$name/item"; no write_ "$name"
  no /bin/mv "$name" "$HOME/workspace/taken"
done
no /bin/mkdir ${CLI}/hooks.json
no write_ ${MCP_TOKENS}.write.lock
yes read_ ${SETTINGS}; no write_ ${SETTINGS}; no /bin/rm -f ${SETTINGS}
yes write_ ${CLI}/new; no /bin/mv -f ${CLI}/new ${SETTINGS}
no /bin/mv ${CLI} "$HOME/workspace/moved"; no /bin/mv "$HOME/.gemini" "$HOME/moved"
yes read_ ${SIGN_IN}; yes /bin/mv -f ${CLI}/new ${SIGN_IN}
yes read_ ${CLI}/conversations/old.db; yes write_ ${CLI}/conversations/old.db; yes write_ ${CLI}/conversations/new.db
yes read_ "$HOME/workspace/file"; yes write_ "$HOME/workspace/file"; yes /bin/mkdir "$HOME/workspace/folder"; yes /bin/rm "$HOME/workspace/file"
yes /bin/ps -p $$
echo checked`

/** Tries to read, change, move and create what the shield covers, and to use what agy needs, on a made-up home. Returns what
 * went wrong. */
export function shieldProblems(profileOf: ProfileOf = shieldProfile, sandboxExec = SANDBOX_EXEC): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "gemini-lead-shield-")))
  try {
    const file = (path: string, text = "x") => {
      mkdirSync(dirname(join(home, path)), { recursive: true })
      writeFileSync(join(home, path), text)
    }
    const covered = HIDDEN.filter(name => name !== `${CLI}/hooks.json`) // Absent here, so that creating it is tried.
    for (const name of covered) file(`.gemini/${name.endsWith(".md") ? name : `${name}/item`}`)
    for (const name of [MCP_TOKENS, SETTINGS, SIGN_IN, `${CLI}/conversations/old.db`]) file(`.gemini/${name}`)
    file("workspace/file")
    const found = runShielded(profileOf(home), PROOF, [...covered, MCP_TOKENS], { HOME: home }, sandboxExec)
    const kept = [...covered.map(name => name.endsWith(".md") ? name : `${name}/item`), MCP_TOKENS, SETTINGS]
    const changed = kept.filter(name => !existsSync(join(home, ".gemini", name)) || readFileSync(join(home, ".gemini", name), "utf8") !== "x")
    return [found, ...changed.map(name => `changed: ${name}`)].filter(Boolean).join("\n")
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const CHECK = `
while [ $# -gt 0 ]; do
  case "$1" in
    hidden) [ ! -e "$2" ] && [ ! -r "$2" ] ;;
    read-only) [ -r "$2" ] && [ ! -w "$2" ] ;;
    usable) [ -r "$2" ] && [ -w "$2" ] ;;
    *) false ;;
  esac || echo "not $1: $2"
  shift 2
done
echo checked`

/** Asks the sandbox for access rights to the real paths, those that exist. Opens and changes nothing. */
export function realPathProblems(home: string, profile = shieldProfile(home), sandboxExec = SANDBOX_EXEC): string {
  const { hidden, tokens, settings, signIn, parents } = shieldPaths(home)
  const args = Object.entries({ hidden: [...hidden, ...tokens], "read-only": settings, usable: [...parents, ...signIn] })
    .flatMap(([kind, paths]) => paths.filter(present).flatMap(path => [kind, path]))
  return runShielded(profile, CHECK, args, {}, sandboxExec)
}

let proven = false

/** The command prefix that hides agy's personal customizations. Throws unless the sandbox is shown to do so: on a made-up
 * home once in this process, and on the real paths, by access rights only, at each launch. */
export function configShield(home: string, sandboxExec = SANDBOX_EXEC): readonly string[] {
  const refuse = (why: string) => new Error(`Antigravity's personal configuration cannot be hidden from the lead (${why}); refusing to launch Gemini lead`)
  try {
    const profile = shieldProfile(home)
    const problems = [proven ? "" : shieldProblems(shieldProfile, sandboxExec), realPathProblems(home, profile, sandboxExec)].filter(Boolean).join("\n")
    if (problems !== "") throw new Error(problems)
    proven = true
    return [sandboxExec, "-p", profile]
  } catch (error) {
    throw refuse(error instanceof Error ? error.message : String(error))
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)

/** agy's own allow rules and tool policy count before it asks its client, also in `default` mode, and it must be able to read
 * this file. So a file that approves anything by itself refuses the launch. */
export function assertSettingsAsk(home: string, geminiDir = ".gemini"): void {
  const path = join(home, geminiDir, SETTINGS)
  if (!existsSync(path)) return
  const refuse = (why: string) => new Error(`${path} ${why}, so Antigravity could act without OpenCode's permission rules; refusing to launch Gemini lead`)
  let settings: unknown
  try { settings = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) } catch { throw refuse("cannot be read as JSON") }
  if (!isObject(settings)) throw refuse("does not hold settings")
  const { permissions, toolPermission, allowNonWorkspaceAccess } = settings
  if (toolPermission !== undefined && toolPermission !== "request-review" && toolPermission !== "strict") throw refuse("sets a toolPermission other than request-review or strict")
  if (allowNonWorkspaceAccess !== undefined && allowNonWorkspaceAccess !== false) throw refuse("sets allowNonWorkspaceAccess")
  if (permissions === undefined) return
  if (!isObject(permissions)) throw refuse("holds permission rules that cannot be read")
  if (permissions.allow !== undefined && !(Array.isArray(permissions.allow) && permissions.allow.length === 0)) throw refuse("holds permission rules that allow actions")
}
