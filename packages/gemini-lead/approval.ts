// How agy's own tools map onto OpenCode's permission rules. A request that is malformed, contradicts itself, resolves
// through an unresolvable symlink, disagrees between ACP `locations` and recognized path fields in `rawInput`/`args`, or
// names no concrete resource is refused without asking. So is every call to an MCP server that agy loaded itself: OpenCode
// offers the user's servers through its own tools, under its own switches and per-server rules.
import { lstatSync, realpathSync, statSync } from "node:fs"
import { dirname, isAbsolute, join, parse, relative, sep } from "node:path"
import type { PermissionRequest } from "./acp/client.ts"
import type { Json, Params } from "./acp/connection.ts"
import { EXPLICIT_MULTI_PATH_KEYS, EXPLICIT_SINGLE_PATH_KEYS, HEURISTIC_PATH_SUFFIX } from "@opencode-kit/core/edit-paths"
import { pathSegments, rulePath } from "./platform-paths.ts"
import { toolName } from "./step-writer.ts"

/** These start or manage work that neither OpenCode nor the user can see, wait for or stop. The team does that work instead. */
export const UNTRACKED: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "run_workflow",
  "swarm",
  "manage_task",
  "schedule",
  "browser_subagent",
])

/** What a request must name before anyone is asked. `none` has nothing to name beyond the tool itself. */
type Operation = "shell" | "edit" | "move" | "read" | "webfetch" | "websearch" | "question" | "none"

/** ACP's tool kinds. `other`, its default, and the last two claim nothing about resources. */
const KINDS: Readonly<Record<string, Operation>> = {
  execute: "shell",
  edit: "edit",
  delete: "edit",
  move: "move",
  read: "read",
  search: "read",
  fetch: "webfetch",
  other: "none",
  think: "none",
  switch_mode: "none",
}

/** agy's tools by name, with the kinds that agree with each. The name decides; any other kind is a contradiction. */
const TOOLS: Readonly<Record<string, { readonly operation: Operation; readonly kinds: readonly string[] }>> = {
  run_command: { operation: "shell", kinds: ["execute"] },
  write_file: { operation: "edit", kinds: ["edit"] },
  edit_file: { operation: "edit", kinds: ["edit"] },
  write_to_file: { operation: "edit", kinds: ["edit"] },
  replace_file_content: { operation: "edit", kinds: ["edit"] },
  multi_replace_file_content: { operation: "edit", kinds: ["edit"] },
  delete_file: { operation: "edit", kinds: ["delete", "edit"] },
  move_file: { operation: "move", kinds: ["move", "edit"] },
  read_file: { operation: "read", kinds: ["read"] },
  view_file: { operation: "read", kinds: ["read"] },
  list_dir: { operation: "read", kinds: ["read", "search"] },
  find_by_name: { operation: "read", kinds: ["read", "search"] },
  grep_search: { operation: "read", kinds: ["read", "search"] },
  read_url_content: { operation: "webfetch", kinds: ["fetch"] },
  search_web: { operation: "websearch", kinds: ["search", "fetch"] },
  ask_question: { operation: "question", kinds: ["think"] },
  update_steps: { operation: "none", kinds: ["think"] },
}

export interface NativePermission { action: string; resources: string[]; metadata: Record<string, unknown> }

const isObject = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value)
/** Text that names something: neither blank nor only wildcards. */
const concrete = (value: unknown): string | undefined => typeof value === "string" && /[^\s*?]/.test(value) ? value : undefined

/** Resolves an absolute path component-by-component so existing symlinks are resolved BEFORE collapsing `..`, matching
 * POSIX traversal (e.g. `/ws/link-to-deep/../secret` resolves through `link-to-deep` rather than lexically to `/ws/secret`),
 * and preserves any non-existent suffix under the canonicalized existing ancestor. Fails closed on wildcards, null bytes,
 * relative paths, dangling symlinks, symlink loops, non-directory intermediates and unreadable components. */
function canonicalPath(value: unknown): string | undefined {
  const raw = concrete(value)
  if (raw === undefined || raw.includes("*") || raw.includes("\0") || !isAbsolute(raw)) return undefined
  const { root } = parse(raw)
  const segments = pathSegments(raw.slice(root.length))
  let current = root
  let missingDepth = 0
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      if (missingDepth > 0) {
        missingDepth--
        current = dirname(current)
      } else {
        current = dirname(current)
      }
      continue
    }
    if (missingDepth > 0) {
      missingDepth++
      current = join(current, segment)
      continue
    }
    const next = join(current, segment)
    let info
    try {
      info = lstatSync(next)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        missingDepth = 1
        current = next
        continue
      }
      return undefined
    }
    if (info.isSymbolicLink()) {
      try {
        current = realpathSync(next)
        info = lstatSync(current)
      } catch {
        return undefined
      }
    } else {
      current = next
    }
    const hasMore = segments.slice(i + 1).some(part => part !== "" && part !== ".")
    if (hasMore && !info.isDirectory()) return undefined
  }
  return current.includes("*") || current.includes("\0") ? undefined : current
}

/** The canonical absolute paths in ACP `locations`. */
function locationPaths(locations: Json | undefined): string[] | undefined {
  if (locations === undefined) return []
  if (!Array.isArray(locations)) return undefined
  const paths: string[] = []
  for (const item of locations) {
    const resolved = isObject(item) ? canonicalPath(item.path) : undefined
    if (resolved === undefined) return undefined
    paths.push(resolved)
  }
  return [...new Set(paths)]
}

/** Extracts and canonicalizes path values from recognized path fields in `rawInput` or `args` (explicit keys and
 * path/file/dir-suffixed keys; not exhaustive over arbitrary unknown field names). Returns `undefined` on any malformed,
 * relative, wildcard or unresolvable path value. */
function inputPaths(input: Params, operation: Operation): string[] | undefined {
  const paths: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    const normalized = key.replace(/[_-]/g, "").toLowerCase()
    if (EXPLICIT_SINGLE_PATH_KEYS.has(normalized) || (operation === "move" && normalized === "target")) {
      const resolved = canonicalPath(value)
      if (resolved === undefined) return undefined
      paths.push(resolved)
    } else if (EXPLICIT_MULTI_PATH_KEYS.has(normalized)) {
      if (typeof value === "string") {
        const resolved = canonicalPath(value)
        if (resolved === undefined) return undefined
        paths.push(resolved)
      } else if (Array.isArray(value) && value.length > 0) {
        for (const item of value) {
          const resolved = canonicalPath(item)
          if (resolved === undefined) return undefined
          paths.push(resolved)
        }
      } else {
        return undefined
      }
    } else if (HEURISTIC_PATH_SUFFIX.test(normalized)) {
      if (typeof value === "string") {
        const resolved = canonicalPath(value)
        if (resolved === undefined) return undefined
        paths.push(resolved)
      } else if (Array.isArray(value)) {
        for (const item of value) {
          const resolved = canonicalPath(item)
          if (resolved === undefined) return undefined
          paths.push(resolved)
        }
      }
    }
  }
  return [...new Set(paths)]
}

function samePathSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const expected = new Set(left)
  return right.every(path => expected.has(path))
}

/** Ensures recognized path fields in `rawInput` and `args` (when present) agree canonically with `locations`. For
 * path-scoped calls, an unrecognized target field alone fails closed because no recognized path matches `locations`,
 * though an unknown field alongside a matching recognized path is not inspected. */
function pathsAgree(paths: readonly string[], input: Params | undefined, args: Json | undefined, operation: Operation): boolean {
  if (input !== undefined) {
    const fromInput = inputPaths(input, operation)
    if (fromInput === undefined || !samePathSet(paths, fromInput)) return false
  }
  if (args !== undefined) {
    if (!isObject(args)) return false
    const fromArgs = inputPaths(args, operation)
    if (fromArgs === undefined || !samePathSet(paths, fromArgs)) return false
  }
  return true
}

/** The value under one of several spellings of a key. Undefined if absent, unusable, or given twice with different values. */
function field(input: Params | undefined, ...keys: string[]): string | undefined {
  const values = new Set(keys.flatMap(key => input?.[key] === undefined ? [] : [input[key]]))
  return values.size === 1 ? concrete([...values][0]) : undefined
}

/** A web address that every parser reads the same way, so the host a rule matches is the host agy contacts. */
function webAddress(value: string | undefined): string | undefined {
  if (value === undefined || /[\s\\]/.test(value) || !/^https?:\/\//i.test(value) || !URL.canParse(value)) return undefined
  const { hostname, username, password } = new URL(value)
  return hostname === "" || hostname.includes("*") || username !== "" || password !== "" ? undefined : value
}

/** agy calls MCP tools through `call_mcp_tool`, or by a name of their own when they are loaded eagerly
 * (https://antigravity.google/docs/mcp.md). This chat's own endpoint never gets here. */
export function isMcp(name: string, { rawInput, args }: Params): boolean {
  return name === "call_mcp_tool" || name.startsWith("mcp_") || [rawInput, args].some(input => isObject(input) && (input.ServerName !== undefined || input.ToolName !== undefined))
}

/** Every MCP server one frame of a call names. Frames after the first can leave any field out. */
export const mcpServersOf = ({ rawInput, args }: Params): Json[] =>
  [rawInput, args].flatMap(input => isObject(input) && input.ServerName !== undefined ? [input.ServerName] : [])

/** Undefined refuses the call without asking. */
export function nativePermission({ toolCall }: PermissionRequest): NativePermission | undefined {
  if (concrete(toolCall.name === undefined ? toolCall.title : toolCall.name) === undefined) return undefined
  const name = toolName(toolCall)
  if (UNTRACKED.has(name) || name.includes("*") || isMcp(name, toolCall)) return undefined
  if (toolCall.rawInput !== undefined && !isObject(toolCall.rawInput)) return undefined
  const input = toolCall.rawInput
  const metadata: Record<string, unknown> = { ...input, tool: `antigravity_${name}` }
  const { kind } = toolCall
  if (kind !== undefined && (typeof kind !== "string" || !Object.hasOwn(KINDS, kind))) return undefined
  const known = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined
  if (known !== undefined && kind !== undefined && kind !== "other" && !known.kinds.includes(kind)) return undefined
  const operation = known !== undefined ? known.operation : kind === undefined ? "none" : KINDS[kind]

  const paths = locationPaths(toolCall.locations)
  if (paths === undefined) return undefined

  switch (operation) {
    case "shell": {
      const command = concrete(input?.CommandLine)
      return command === undefined ? undefined : { action: "shell", resources: [command], metadata }
    }
    case "edit":
    case "read":
      if (paths.length === 0 || !pathsAgree(paths, input, toolCall.args, operation)) return undefined
      return { action: operation, resources: paths, metadata }
    case "move":
      // Both ends: what disappears and what may be overwritten.
      if (paths.length < 2 || !pathsAgree(paths, input, toolCall.args, operation)) return undefined
      return { action: "edit", resources: paths, metadata }
    case "webfetch": {
      const url = webAddress(field(input, "url", "Url", "URL"))
      // A fetch that also touches a file is more than a fetch.
      return url === undefined || paths.length > 0 ? undefined : { action: "webfetch", resources: [url], metadata }
    }
    case "websearch": {
      const query = field(input, "query", "Query")
      return query === undefined || paths.length > 0 ? undefined : { action: "websearch", resources: [query], metadata }
    }
    case "question":
    case "none": {
      // A tool that is not in the list and claims no kind could do anything, and no rule of the user's would name it.
      if (known === undefined || paths.length > 0) return undefined
      if (input !== undefined) {
        const fromInput = inputPaths(input, "none")
        if (fromInput === undefined || fromInput.length > 0) return undefined
      }
      return operation === "question" ? { action: "question", resources: ["*"], metadata } : { action: `antigravity_${name}`, resources: [name], metadata }
    }
  }
}

const contains = (parent: string, child: string) => {
  const path = relative(parent, child)
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

/** A relative path that also reads as a path in another environment (`local:/a`) gets a leading `./`, as in OpenCode's
 * `EnvironmentPath.local`. For a machine's name OpenCode does that only with its `machines` flag on, which a plugin cannot
 * see, so both spellings are asked about and a rule for either counts. */
function localSpellings(path: string): string[] {
  const [, name, rest] = /^([^:]{2,}):([^]*)$/.exec(path) ?? []
  if (name === undefined || rest.startsWith("//")) return [path]
  const reserved = name === "local" || /^wrk_[A-Za-z0-9_-]+$/.test(name)
  const machine = !reserved && /^[a-z][a-z0-9-]{1,62}$/.test(name)
  if (!(/^[/~]/.test(rest) && (reserved || machine)) && !(machine && /^(?:[A-Za-z]:[\\/]|\\)/.test(rest))) return [path]
  return reserved ? [`./${path}`] : [`./${path}`, path]
}

/** The questions OpenCode's own file tools would ask, in their order: paths in the project count relative to the chat's
 * directory, and others as they are, after `external_directory` for the folders that hold them. `project` is the
 * project's root, which is the file system's root if there is none. */
export function fileQuestions(asked: NativePermission, directory: string, project: string): NativePermission[] {
  if (asked.action !== "read" && asked.action !== "edit") return [asked]
  const base = realpathSync(directory)
  const root = realpathSync(project)
  const internal = (path: string) => contains(base, path) || (root !== parse(root).root && contains(root, path))
  const folders = asked.resources.filter(path => !internal(path))
    .map(path => join(statSync(path, { throwIfNoEntry: false })?.isDirectory() === true ? path : dirname(path), "*"))
  const inside = (path: string) => relative(base, path) === "" ? "." : rulePath(relative(base, path))
  return [
    ...(folders.length === 0 ? [] : [{ action: "external_directory", resources: [...new Set(folders)], metadata: asked.metadata }]),
    { ...asked, resources: asked.resources.flatMap(path => internal(path) ? localSpellings(inside(path)) : [path]) },
  ]
}
