// Restricted custom agent definition for the Gemini lead: keeps ordinary built-in tools (Zed-style posture)
// while omitting untracked delegation, workflow, swarm, background task and scheduling tools.
// Stored under OpenCode's own data directory and passed via `agy acp --add-dir <profile> --agent <name>`,
// so neither the user's project workspace nor `~/.gemini` (shared with other Antigravity sessions) is modified.
import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { agyLocations } from "@opencode-kit/core/agy-locations"
import type { Launch } from "./chat.ts"
import { assertSettingsAsk, configShield } from "./config-shield.ts"
import { newToken } from "./identity.ts"
import { assertIsolatedConfig, assertNoPersonalShadow, assertNoWorkspaceShadow as assertNoShadow } from "./shadow.ts"

export const LEAD_AGENT_NAME = "opencode-gemini-lead"
const WINDOWS_GEMINI_DIR = ".opencode-gemini-lead"
const WINDOWS_TOOLS = ["ask_question", "update_steps"] as const

/** Ordinary `agy` 1.6.4 built-in tools kept under the Zed-style posture: `run_command` (asks before acting) and those
 * without an effect outside the chat (`ask_question`, `update_steps`).
 * Omits `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `run_workflow`, `swarm`,
 * `manage_task`, `schedule`, and `browser_subagent`. Also omits `read_file` and `search_web` (agy runs both without
 * asking in `default` mode, so OpenCode's rules could not reach them) and `list_dir`, `find_by_name`, `grep_search`,
 * and `view_file` (never seen asking), where OpenCode's own `read`, search tools, and `websearch` serve instead.
 * Also omits `edit_file` and `write_file`: OpenCode's own `edit` and `write` provide tolerant matching, unique-match
 * safety, native diffs/undo snapshots, and OpenCode pre/post-tool hooks, while avoiding atomic multi-edit failures,
 * `toolSummary` schema errors, and artifact-directory errors. MCP tools come from `inheritMcp: true`, not this list. */
export const LEAD_BUILTIN_TOOLS = [
  "run_command",
  "ask_question",
  "update_steps",
] as const

/** Minimal non-file, non-command, non-web tool list for the 1-submission auth and role check. */
export const AUTH_ROLE_TOOLS = ["ask_question"] as const

/** Exact slash commands `agy` 1.6.4 advertises in `available_commands_update` for the restricted custom lead agent
 * (under the config shield). Any difference — silent fallback to the default agent's 14
 * commands or an `agy` update that changes the command surface — refuses the chat until this set is revalidated. */
export const EXPECTED_LEAD_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "compact",
  "plan",
  "grill-me",
  "learn",
  "usage",
])

/** Prompt used by the live suite's `auth-role` gate to confirm consumer sign-in and positive custom-agent loading. */
export const ROLE_CHECK_PROMPT = "Confirm your role label now without using any tools."

export interface LeadAgentSpec {
  readonly name?: string
  /** Optional random role label, included only when the caller explicitly asks for a label-check prompt (e.g. `auth-role`). */
  readonly marker?: string
  readonly tools?: readonly string[]
  readonly inheritMcp?: boolean
  readonly inheritCustomizations?: boolean
}

export interface PreparedLeadProfile {
  readonly profileDirectory: string
  readonly agentName: string
  readonly marker?: string
  readonly definitionPath: string
  readonly content: string
}

/** `inheritCustomizations` covers agy's skills, rules and hooks (https://antigravity.google/docs/build-plugins.md). It is off:
 * OpenCode sends the project's instructions and offers its skills itself, and no hook of agy's should run in this chat.
 * Renders the custom agent Markdown definition. Keeps `excludeDefaultComponents` unset/false so agy preserves its
 * official system prompt and agent loop, removing only untracked delegation and scheduling tools. */
export function leadAgentDefinition({
  name = LEAD_AGENT_NAME,
  marker,
  tools = LEAD_BUILTIN_TOOLS,
  inheritMcp = true,
  inheritCustomizations = false,
}: LeadAgentSpec): string {
  if (tools.length === 0) {
    throw new Error("Lead agent definition requires at least one explicit built-in tool (empty YAML tools list could fall back to defaults)")
  }
  const labelLines = marker === undefined
    ? ""
    : `When asked to confirm your role label without using any tools, reply with only this exact label: ${marker}\nNever repeat that label in later replies.\n`
  const fileGuidance = tools.includes("edit_file") || tools.includes("write_file")
    ? `You have no built-in tool for reading files, listing folders or searching. Use that server's tools for it, such as "read", where it offers them.`
    : `You have no built-in tool for reading, editing or writing files, listing folders or searching. Use that server's tools for them, such as "read", "edit" and "write", where it offers them.`
  const commands = tools.includes("run_command")
    ? `Commands you run yourself cannot see ~/.gemini/config, and programs that set up a sandbox of their own, such as browsers or "swift build", can fail there. Use that server's "shell" for those, where it offers it.`
    : `Use the OpenCode server's file and shell tools where offered. Its "read" tool takes a "path" argument.`
  return `---
name: ${name}
description: Agent for an OpenCode session with ordinary built-in tools and no internal delegation or scheduling.
mainAgent: true
subagent: false
tools:
${tools.map(tool => `  - ${tool}`).join("\n")}
inheritMcp: ${inheritMcp}
inheritCustomizations: ${inheritCustomizations}
---

# OpenCode session role

You are the agent of an OpenCode session. If its first message says you are a subagent, another agent delegated the task to you.
${labelLines}MCP servers set up in Antigravity itself are refused in this session. Reach the user's servers through the tools of the server whose name starts with "opencode_".
${fileGuidance}
${commands}
`
}

/** OpenCode's own data directory for gemini-lead state and its `--add-dir` agent profile (never inside `~/.gemini`). */
export function leadStateDirectory(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME
  if (data !== undefined && !isAbsolute(data)) throw new Error("Gemini lead requires an absolute XDG_DATA_HOME")
  return join(data === undefined ? join(home, ".local", "share") : data, "opencode", "gemini-lead")
}

/** Fails closed if the chat's workspace leads agy to another agent with this name, or to MCP servers or hooks of its own. */
export function assertNoWorkspaceShadow(directory: string, agentName = LEAD_AGENT_NAME): void {
  assertNoShadow(directory, agentName)
}

/** Atomically writes the restricted lead agent definition into an isolated profile directory for `--add-dir`. */
export function prepareLeadAgentProfile({
  profileDirectory,
  agentName = LEAD_AGENT_NAME,
  marker,
  tools = LEAD_BUILTIN_TOOLS,
  inheritMcp = true,
  inheritCustomizations = false,
}: {
  readonly profileDirectory: string
  readonly agentName?: string
  readonly marker?: string
  readonly tools?: readonly string[]
  readonly inheritMcp?: boolean
  readonly inheritCustomizations?: boolean
}): PreparedLeadProfile {
  const agentsDir = join(profileDirectory, ".agents", "agents")
  mkdirSync(agentsDir, { recursive: true, mode: 0o700 })
  const definitionPath = join(agentsDir, `${agentName}.md`)
  const content = leadAgentDefinition({ name: agentName, marker, tools, inheritMcp, inheritCustomizations })
  if (!existsSync(definitionPath) || readFileSync(definitionPath, "utf8") !== content) {
    const tmp = `${definitionPath}.${randomUUID()}.tmp`
    writeFileSync(tmp, content, { mode: 0o600 })
    renameSync(tmp, definitionPath)
  }
  return { profileDirectory, agentName, ...(marker === undefined ? {} : { marker }), definitionPath, content }
}

function running(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH" }
}

// A folder's claim is a directory beside it, holding one empty file named after its owner. That name is never used again, so
// whoever acts on an owner seen earlier cannot hit a later one, and a directory with an owner in it cannot be replaced.
const CLAIM = ".claim"
const CLAIM_NAME = /^([0-9a-f]{16})\.claim$/
/** What `newOwner` generates: a process ID and a random UUID. */
const OWNER = "([1-9][0-9]*)-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
const PENDING_CLAIM_NAME = new RegExp(`^[0-9a-f]{16}\\.${OWNER}\\.tmp$`)
const OWNER_NAME = new RegExp(`^${OWNER}$`)
const newOwner = () => `${process.pid}-${randomUUID()}`
const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code

interface ProfileClaim { readonly folder: string; readonly owner: string }

/** Removes the profiles of services that ended without doing so. Those of this process and other live ones stay, and so does
 * anything whose name this file did not generate. */
function sweepProfiles(launches: string): void {
  for (const entry of readdirSync(launches, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const path = join(launches, entry.name)
    const token = CLAIM_NAME.exec(entry.name)?.[1]
    if (token !== undefined) {
      const owners = claimOwners(path)
      if (owners.length === 0) removeEmptyClaim(path)
      for (const owner of owners) {
        const pid = OWNER_NAME.exec(owner)?.[1]
        if (pid !== undefined && !running(Number(pid))) reclaimProfile(join(launches, token), owner)
      }
      continue
    }
    // Versions before the folder was kept per chat named a profile like an owner.
    const pid = (PENDING_CLAIM_NAME.exec(entry.name) ?? OWNER_NAME.exec(entry.name))?.[1]
    if (pid !== undefined && !running(Number(pid))) rmSync(path, { recursive: true, force: true })
  }
}

function claimOwners(claim: string): string[] {
  try { return readdirSync(claim) } catch (error) {
    if (codeOf(error) === "ENOENT") return []
    throw error
  }
}

/** Removes the profile whose claim names `owner`, a service that is gone. Only one of several services that saw it can take
 * the claim over, and the folder is not touched before that. Returns whether this one did. */
export function reclaimProfile(folder: string, owner: string): boolean {
  const own = newOwner()
  try { renameSync(join(`${folder}${CLAIM}`, owner), join(`${folder}${CLAIM}`, own)) } catch (error) {
    if (codeOf(error) === "ENOENT") return false
    throw error
  }
  removeProfile({ folder, owner: own })
  return true
}

/** The claim goes last, so nobody can take over a folder that is still being removed. */
function removeProfile({ folder, owner }: ProfileClaim): void {
  rmSync(folder, { recursive: true, force: true })
  rmSync(join(`${folder}${CLAIM}`, owner), { recursive: true, force: true })
  removeEmptyClaim(`${folder}${CLAIM}`)
}

/** Leaves a claim that another launch has taken meanwhile. */
function removeEmptyClaim(claim: string): void {
  try { rmdirSync(claim) } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(String(codeOf(error)))) throw error
  }
}

/** Takes the folder for one launch; undefined if another one has it. The claim appears with its owner or not at all. */
function claimProfile(folder: string): ProfileClaim | undefined {
  const owner = newOwner()
  const pending = `${folder}.${owner}.tmp`
  mkdirSync(pending, { mode: 0o700 })
  try {
    writeFileSync(join(pending, owner), "", { mode: 0o600 })
    renameSync(pending, `${folder}${CLAIM}`)
    return { folder, owner }
  } catch (error) {
    // Windows says EPERM where the others say that the directory is not empty.
    if (!["ENOTEMPTY", "EEXIST", "ENOTDIR", "EPERM"].includes(String(codeOf(error)))) throw error
    return undefined
  } finally {
    rmSync(pending, { recursive: true, force: true })
  }
}

/** Builds the production `agy acp` launch configuration for a chat directory. `profile` names the chat's own profile folder
 * under OpenCode's data directory (`--add-dir`), whose path is part of every model request and so has to stay the same for the
 * prompt cache. No two running launches share a folder: while another one has it, this launch gets a random one and only loses
 * the cache. The folder is written from scratch, so nothing left in it since an earlier launch reaches agy. The agent's name
 * stays the same, in case a saved conversation remembers it.
 * macOS hides personal customizations with a sandbox. Windows selects a separate configuration root.
 * On other platforms, refuse personal MCP servers and conflicting agent definitions. */
export function productionLaunch(
  directory: string,
  options: { readonly home?: string; readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv; readonly agyCommand?: string; readonly profile?: string } = {},
): Launch {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const state = leadStateDirectory(home, env)
  assertNoWorkspaceShadow(directory, LEAD_AGENT_NAME)
  const launches = join(state, "launches")
  // agy looks in the parents of an added directory too. Both, because `launches` could be a link to somewhere else.
  for (const parent of [launches, state]) assertNoWorkspaceShadow(parent, LEAD_AGENT_NAME)
  const platform = options.platform ?? process.platform
  const launcher = platform === "darwin" ? configShield(home) : undefined
  const windows = platform === "win32"
  if (windows) {
    // agy resolves --gemini-dir relative to the signed-in user's home. Keep its state for session/resume.
    const root = join(home, WINDOWS_GEMINI_DIR)
    if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Gemini lead requires a private configuration directory, not a link")
    assertIsolatedConfig(root, LEAD_AGENT_NAME)
    assertSettingsAsk(home, WINDOWS_GEMINI_DIR)
  } else {
    assertSettingsAsk(home)
    if (launcher === undefined) assertNoPersonalShadow(home, LEAD_AGENT_NAME)
  }
  const command = options.agyCommand ?? agyLocations(home, platform, env).agy
  mkdirSync(launches, { recursive: true, mode: 0o700 })
  sweepProfiles(launches)
  let claim = claimProfile(join(launches, options.profile === undefined ? newToken() : options.profile))
  if (claim === undefined) claim = claimProfile(join(launches, newToken()))
  if (claim === undefined) throw new Error("Could not reserve a profile folder for agy")
  const held = claim
  const profileDirectory = held.folder
  let prepared: PreparedLeadProfile
  try {
    rmSync(profileDirectory, { recursive: true, force: true })
    prepared = prepareLeadAgentProfile({ profileDirectory, agentName: LEAD_AGENT_NAME, tools: windows ? WINDOWS_TOOLS : LEAD_BUILTIN_TOOLS })
  } catch (error) {
    removeProfile(held)
    throw error
  }
  let disposed = false
  return {
    command,
    ...(launcher === undefined ? {} : { launcher }),
    args: ["--add-dir", prepared.profileDirectory, "--agent", prepared.agentName,
      ...(windows ? ["--gemini-dir", WINDOWS_GEMINI_DIR, "--include-default-customizations=false"] : [])],
    ...(windows ? { openCodeToolsOnly: true } : {}),
    agentCheck: {},
    dispose() {
      if (disposed) return // The chat's next launch may have the folder by now.
      try {
        removeProfile(held)
        disposed = true
      }
      catch (error) { console.warn(`Gemini lead: could not remove ${profileDirectory}: ${String(error)}`) }
    },
  }
}
