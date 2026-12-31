// Finds another definition of the lead's agent name wherever agy documents that it looks for custom agents
// (https://antigravity.google/docs/customization-discovery.md). agy keeps only one agent of a name, so another definition
// could replace the restricted one, which available_commands_update would not catch if that agent advertises the same
// five commands. Any conflicting definition refuses the launch before agy starts and names the file to blame.
//
// The same places can give agy MCP servers of its own (https://antigravity.google/docs/mcp.md). agy starts them by itself,
// and has started ones marked `disabled`, so OpenCode's switches could not hold them off. Any such server refuses the launch.
//
// A project can also give agy hooks (https://antigravity.google/docs/hooks.md): commands that agy runs by itself, from the
// start of a conversation, without asking. Those refuse the launch too.
//
// Because this runs unsandboxed in the OpenCode service before Seatbelt applies, traversal stays strictly inside the
// canonical allowed root, refuses external discovery paths (absolute, tilde, parent-escaping or escaping symlinks), and
// bounds file sizes, directory entries, manifest count and inheritance depth — failing closed on any violation.
import { closeSync, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync } from "node:fs"
import { userInfo } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { PERSONAL_DISCOVERY } from "./config-shield.ts"
import { isToken } from "./identity.ts"
import { belowHome } from "./platform-paths.ts"
import { SERVER_NAME_PREFIX } from "./tool-server.ts"

const CUSTOMIZATION_DIRS = [".agents", ".agent", "_agents", "_agent"] as const
const MAX_MANIFEST_BYTES = 256 * 1024
const MAX_AGENT_BYTES = 1024 * 1024
const MAX_FRONTMATTER_BYTES = 64 * 1024
const MAX_MANIFEST_DEPTH = 16
const MAX_MANIFESTS = 64
const MAX_DIR_ENTRIES = 1000
const MAX_VISITED_PATHS = 2000
/** What gives agy instructions or skills inside its `config` folder or a plugin. */
const INSTRUCTIONS = ["AGENTS.md", "GEMINI.md", "rules", "skills"] as const

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const objects = (value: unknown) => Array.isArray(value) ? value.filter(isObject) : []
const strings = (value: unknown) => Array.isArray(value) ? value.filter(item => typeof item === "string") : []

function isWithin(boundary: string, candidate: string): boolean {
  const rel = relative(boundary, candidate)
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
}

/** The parser's own message quotes the file, which can hold credentials. */
function parseJson(text: string, path: string, risk: string): unknown {
  try { return JSON.parse(text.replace(/^\uFEFF/, "")) } catch {
    throw new Error(`${path} cannot be read (not valid JSON), so it may ${risk}; refusing to launch Gemini lead`)
  }
}

function canonicalizePrefix(raw: string): string {
  const resolved = resolve(raw)
  const tail: string[] = []
  let current = resolved
  for (;;) {
    let info
    try {
      info = lstatSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        const parent = dirname(current)
        if (parent === current) return resolved
        tail.unshift(basename(current))
        current = parent
        continue
      }
      throw new Error(`${current} cannot be inspected (${String(error)}); refusing to launch Gemini lead`)
    }
    try {
      const real = realpathSync(current)
      return tail.length === 0 ? real : join(real, ...tail)
    } catch (error) {
      const why = info.isSymbolicLink() ? "is an unresolvable symlink" : "cannot be resolved"
      throw new Error(`${current} ${why} (${String(error)}); refusing to launch Gemini lead`)
    }
  }
}

function readBounded(realPath: string, maxReadBytes: number, maxFileBytes: number, displayPath: string): { text: string; truncated: boolean } {
  let fd: number
  try { fd = openSync(realPath, "r") } catch (error) {
    throw new Error(`${displayPath} cannot be read (${String(error)}), so it may define a conflicting custom agent; refusing to launch Gemini lead`)
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) throw new Error(`${displayPath} is not a regular file, so it cannot be verified safely; refusing to launch Gemini lead`)
    if (info.size > maxFileBytes) {
      throw new Error(`${displayPath} exceeds the ${maxFileBytes}-byte shadow-scan limit (${info.size} bytes); refusing to launch Gemini lead`)
    }
    const target = Math.min(maxReadBytes, maxFileBytes) + 1
    const buffer = Buffer.allocUnsafe(target)
    let total = 0
    while (total < target) {
      const n = readSync(fd, buffer, total, target - total, null)
      if (n === 0) break
      total += n
    }
    const truncated = total > maxReadBytes
    if (truncated && maxReadBytes >= maxFileBytes) {
      throw new Error(`${displayPath} exceeds the ${maxFileBytes}-byte shadow-scan limit; refusing to launch Gemini lead`)
    }
    return { text: buffer.subarray(0, Math.min(total, maxReadBytes)).toString("utf8"), truncated }
  } finally {
    closeSync(fd)
  }
}

function listDirBounded(realPath: string, displayPath: string): string[] {
  let dir
  try { dir = opendirSync(realPath) } catch (error) {
    throw new Error(`${displayPath} cannot be read (${String(error)}), so it may define a conflicting custom agent; refusing to launch Gemini lead`)
  }
  try {
    const entries: string[] = []
    for (;;) {
      const entry = dir.readSync()
      if (entry === null) break
      if (entries.length >= MAX_DIR_ENTRIES) {
        throw new Error(`${displayPath} exceeds the ${MAX_DIR_ENTRIES}-entry shadow-scan directory limit; refusing to launch Gemini lead`)
      }
      entries.push(entry.name)
    }
    return entries
  } finally {
    dir.closeSync()
  }
}

type Inspected =
  | { readonly kind: "missing" }
  | { readonly kind: "file"; readonly realPath: string }
  | { readonly kind: "directory"; readonly realPath: string }

type ManifestKind = "agents" | "plugins"

class Search {
  private readonly agentName: string
  /** Set only for the trusted personal-config scan; workspace scans never hold or accept home scope. */
  private readonly personalHome: string | undefined
  /** Whether personal hooks, instructions and skills refuse the launch, as where nothing can hide them from agy. */
  private readonly unshielded: boolean
  private readonly mentions: RegExp
  private readonly manifests = new Set<string>()
  private readonly visitedFiles = new Set<string>()
  private readonly visitedAgents = new Set<string>()
  private readonly visitedPlugins = new Set<string>()
  private visited = 0

  constructor(agentName: string, personalHome?: string, unshielded = false) {
    this.agentName = agentName
    this.personalHome = personalHome
    this.unshielded = unshielded
    this.mentions = new RegExp(`(?<![\\w-])${agentName.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`, "i")
  }

  private conflict(path: string, why = "defines"): never {
    throw new Error(`${path} ${why} a conflicting custom agent "${this.agentName}"; refusing to launch Gemini lead`)
  }

  private external(origin: string, detail: string): never {
    throw new Error(`${origin} references an external discovery path (${detail}), which may lead to a conflicting custom agent; refusing to launch Gemini lead`)
  }

  /** Walks from canonical `boundary` to `candidate` one component at a time so the OS never traverses a symlink outside
   * `boundary`, and refuses escaping/dangling symlinks, loops, special files and unreadable entries. */
  private inspect(candidate: string, boundary: string, origin = candidate): Inspected {
    if (++this.visited > MAX_VISITED_PATHS) {
      throw new Error(`Shadow scan exceeded the ${MAX_VISITED_PATHS}-path traversal limit at ${origin}; refusing to launch Gemini lead`)
    }
    if (candidate.includes("\0")) this.external(origin, "contains a null byte")
    const resolved = resolve(candidate)
    if (!isWithin(boundary, resolved)) this.external(origin, `${resolved} is outside ${boundary}`)

    const rel = relative(boundary, resolved)
    if (rel === "") {
      let info
      try { info = lstatSync(boundary) } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
        throw new Error(`${origin} cannot be inspected (${String(error)}); refusing to launch Gemini lead`)
      }
      if (info.isFile()) return { kind: "file", realPath: boundary }
      if (info.isDirectory()) return { kind: "directory", realPath: boundary }
      throw new Error(`${origin} is neither a regular file nor a directory; refusing to launch Gemini lead`)
    }

    const segments = rel.split(sep).filter(Boolean)
    let current = boundary
    for (let i = 0; i < segments.length; i++) {
      const next = join(current, segments[i])
      let info
      try {
        info = lstatSync(next)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
        throw new Error(`${origin} cannot be inspected (${String(error)}); refusing to launch Gemini lead`)
      }
      if (info.isSymbolicLink()) {
        let real: string
        try { real = realpathSync(next) } catch (error) {
          throw new Error(`${origin} contains an unresolvable symlink at ${next} (${String(error)}); refusing to launch Gemini lead`)
        }
        if (!isWithin(boundary, real)) this.external(origin, `symlink ${next} -> ${real} escapes ${boundary}`)
        current = real
        try { info = lstatSync(real) } catch (error) {
          throw new Error(`${origin} cannot be inspected (${String(error)}); refusing to launch Gemini lead`)
        }
      } else {
        current = next
      }

      const last = i === segments.length - 1
      if (!last) {
        if (!info.isDirectory()) return { kind: "missing" }
        continue
      }
      if (info.isFile()) return { kind: "file", realPath: current }
      if (info.isDirectory()) return { kind: "directory", realPath: current }
      throw new Error(`${origin} is not a regular file or directory; refusing to launch Gemini lead`)
    }
    return { kind: "missing" }
  }

  /** `name` in the frontmatter names an agent, whatever its file is called. YAML can write a name in many ways, so any
   * mention in the frontmatter counts. */
  private file(path: string, boundary: string) {
    const inspected = this.inspect(path, boundary)
    if (inspected.kind !== "file") return
    const stem = basename(path) === "agent.md" ? basename(dirname(path)) : basename(path).replace(/\.md$/i, "")
    const realStem = basename(inspected.realPath) === "agent.md" ? basename(dirname(inspected.realPath)) : basename(inspected.realPath).replace(/\.md$/i, "")
    if (stem.toLowerCase() === this.agentName.toLowerCase() || realStem.toLowerCase() === this.agentName.toLowerCase()) this.conflict(path)
    if (this.visitedFiles.has(inspected.realPath)) return
    this.visitedFiles.add(inspected.realPath)

    const { text: raw, truncated } = readBounded(inspected.realPath, MAX_FRONTMATTER_BYTES, MAX_AGENT_BYTES, path)
    const text = raw.replace(/^\uFEFF/, "").trimStart()
    if (!text.startsWith("---")) return
    const rest = text.slice(3)
    const closed = /^---\s*$/m.test(rest)
    if (truncated && !closed) {
      throw new Error(`${path} has frontmatter larger than ${MAX_FRONTMATTER_BYTES} bytes, so it cannot be verified; refusing to launch Gemini lead`)
    }
    const frontmatter = rest.split(/^---\s*$/m, 1)[0]
    if (this.mentions.test(frontmatter)) this.conflict(path)
  }

  /** One agent file, one agent's folder, or a folder of agents, which agy scans one level deep. */
  private agents(path: string, boundary: string) {
    const inspected = this.inspect(path, boundary)
    if (inspected.kind === "file") {
      this.file(path, boundary)
      return
    }
    if (inspected.kind !== "directory") return
    const key = JSON.stringify([boundary, inspected.realPath])
    if (this.visitedAgents.has(key)) return
    this.visitedAgents.add(key)
    this.file(join(inspected.realPath, "agent.md"), boundary)
    for (const entry of listDirBounded(inspected.realPath, path)) {
      if (entry.toLowerCase().endsWith(".md")) this.file(join(inspected.realPath, entry), boundary)
      this.file(join(inspected.realPath, entry, "agent.md"), boundary)
    }
  }

  /** The names a file gives under `mcpServers`, whether or not it disables them. */
  private mcpServers(path: string, boundary: string) {
    const inspected = this.inspect(path, boundary)
    if (inspected.kind !== "file") return
    const { text } = readBounded(inspected.realPath, MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES, path)
    if (text.trim() === "") return
    const content = parseJson(text, path, "give Antigravity MCP servers of its own")
    const servers = isObject(content) ? content.mcpServers : content
    if (isObject(content) && servers === undefined) return
    const names = isObject(servers) ? Object.keys(servers) : ["unreadable list"]
    if (names.length === 0) return
    throw new Error(`${path} gives Antigravity MCP servers of its own (${names.join(", ")}), which it can start whatever OpenCode's switches say, even if disabled there; refusing to launch Gemini lead`)
  }

  /** The hooks a project's file defines, native or portable, whether or not it disables them. The user's own count only where
   * no config shield hides them. */
  private hooks(path: string, boundary: string) {
    if (this.personalHome !== undefined && !this.unshielded) return
    const inspected = this.inspect(path, boundary)
    if (inspected.kind !== "file") return
    const { text } = readBounded(inspected.realPath, MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES, path)
    if (text.trim() === "") return
    const content = parseJson(text, path, "give Antigravity hooks to run")
    const names = isObject(content)
      ? Object.entries(content).filter(([name, value]) => !(name === "$schema" && typeof value === "string") && !(isObject(value) && Object.keys(value).length === 0)).map(([name]) => name)
      : ["unreadable list"]
    if (names.length === 0) return
    throw new Error(`${path} gives Antigravity hooks (${names.join(", ")}), commands it can run without OpenCode's permission rules; refusing to launch Gemini lead`)
  }

  /** Refuses a file with content or a folder with entries: agy would load it, and nothing here could hide it. agy makes empty
   * ones by itself. Only its `mcp` folder may hold `ownEndpoints`: the real folders it keeps for this plugin's own servers. */
  private refuseContent(path: string, boundary: string, ownEndpoints = false) {
    const inspected = this.inspect(path, boundary)
    if (inspected.kind === "missing") return
    if (inspected.kind === "file") {
      if (lstatSync(inspected.realPath).size === 0) return
    } else {
      const isOwn = (name: string) => {
        if (!ownEndpoints || !name.startsWith(SERVER_NAME_PREFIX) || !isToken(name.slice(SERVER_NAME_PREFIX.length))) return false
        const info = lstatSync(join(inspected.realPath, name), { throwIfNoEntry: false })
        return info !== undefined && info.isDirectory() && !info.isSymbolicLink()
      }
      if (listDirBounded(inspected.realPath, path).every(isOwn)) return
    }
    throw new Error(`${path} holds personal Antigravity customizations, which cannot be hidden from the lead on this platform; move it out of ~/.gemini, or empty it, to use Gemini lead. Refusing to launch Gemini lead`)
  }

  private instructions(directory: string, boundary: string) {
    if (this.unshielded) for (const name of INSTRUCTIONS) this.refuseContent(join(directory, name), boundary)
  }

  /** Everything the config shield hides on macOS, below the user's `.gemini` folder. */
  unshieldedPersonal(gemini: string, boundary: string) {
    const config = join(gemini, "config")
    this.customizations(config, [config], boundary)
    this.instructions(config, boundary)
    this.hooks(join(gemini, "antigravity-cli", "hooks.json"), boundary)
    for (const name of [...PERSONAL_DISCOVERY, "antigravity-cli/plugin_data"]) this.refuseContent(join(gemini, name), boundary)
    this.refuseContent(join(gemini, "antigravity-cli", "mcp"), boundary, true)
  }

  private pluginParts(directory: string, boundary: string) {
    this.instructions(directory, boundary)
    for (const name of ["mcp_config.json", "mcp.json"]) this.mcpServers(join(directory, name), boundary)
    // The second is where a portable plugin keeps what is only for Antigravity.
    for (const name of ["hooks.json", "com.google.antigravity/hooks.json"]) this.hooks(join(directory, name), boundary)
  }

  /** One plugin, or a folder of them. */
  private plugins(path: string, boundary: string) {
    const inspected = this.inspect(path, boundary)
    if (inspected.kind !== "directory") return
    const key = JSON.stringify([boundary, inspected.realPath])
    if (this.visitedPlugins.has(key)) return
    this.visitedPlugins.add(key)
    this.agents(join(inspected.realPath, "agents"), boundary)
    this.pluginParts(inspected.realPath, boundary)
    for (const entry of listDirBounded(inspected.realPath, path)) {
      this.agents(join(inspected.realPath, entry, "agents"), boundary)
      this.pluginParts(join(inspected.realPath, entry), boundary)
    }
  }

  /** Every in-boundary place a manifest's path can mean; refuses external, absolute, tilde, or malformed paths. */
  private targets(rawPath: unknown, bases: readonly string[], boundary: string, origin: string): string[] {
    if (rawPath === undefined || rawPath === "") return []
    if (typeof rawPath !== "string" || rawPath.includes("\0")) this.external(origin, `malformed path ${JSON.stringify(rawPath)}`)
    const homePath = belowHome(rawPath)
    if (homePath !== undefined) {
      if (this.personalHome === undefined) this.external(origin, rawPath)
      const resolved = resolve(this.personalHome, homePath)
      if (!isWithin(boundary, resolved)) this.external(origin, `${rawPath} escapes ${boundary}`)
      return [resolved]
    }
    if (isAbsolute(rawPath)) {
      if (this.personalHome === undefined) this.external(origin, rawPath)
      const resolved = resolve(rawPath)
      if (!isWithin(boundary, resolved)) this.external(origin, `${rawPath} escapes ${boundary}`)
      return [resolved]
    }
    const candidates: string[] = []
    for (const base of bases) {
      const resolved = resolve(base, rawPath)
      if (!isWithin(boundary, resolved)) this.external(origin, `${rawPath} escapes ${boundary}`)
      candidates.push(resolved)
    }
    return [...new Set(candidates)]
  }

  private manifest(path: string, bases: readonly string[], boundary: string, kind: ManifestKind, depth = 0) {
    if (depth > MAX_MANIFEST_DEPTH) {
      throw new Error(`${path} exceeds the ${MAX_MANIFEST_DEPTH}-level manifest inheritance limit; refusing to launch Gemini lead`)
    }
    const inspected = this.inspect(path, boundary)
    if (inspected.kind !== "file") return
    const normalizedBases = [...new Set(bases)].sort()
    const key = JSON.stringify([inspected.realPath, kind, boundary, normalizedBases])
    if (this.manifests.has(key)) return
    if (this.manifests.size >= MAX_MANIFESTS) {
      throw new Error(`Shadow scan exceeded the ${MAX_MANIFESTS}-manifest limit at ${path}; refusing to launch Gemini lead`)
    }
    this.manifests.add(key)

    const { text } = readBounded(inspected.realPath, MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES, path)
    const content = parseJson(text, path, "define a conflicting custom agent")
    if (!isObject(content)) return
    // Hides the restricted definition itself, wherever it is.
    if (strings(content.exclude).some(item => this.mentions.test(item))) this.conflict(path, "excludes, or hides,")
    const visit = (target: string) => kind === "agents" ? this.agents(target, boundary) : this.plugins(target, boundary)
    for (const entry of objects(content.entries)) for (const target of this.targets(entry.path, normalizedBases, boundary, path)) {
      visit(target)
      for (const item of strings(entry.include_only)) {
        if (item === "" || belowHome(item) !== undefined || isAbsolute(item) || item.includes("\0")) {
          this.external(path, `include_only entry ${JSON.stringify(item)}`)
        }
        for (const nested of [item, `${item}.md`]) {
          const resolved = resolve(target, nested)
          if (!isWithin(boundary, resolved)) this.external(path, `include_only entry ${item} escapes ${boundary}`)
          visit(resolved)
        }
      }
    }
    for (const entry of objects(content.inherits)) for (const target of this.targets(entry.path, normalizedBases, boundary, path)) {
      const inherited = this.inspect(target, boundary, path)
      if (inherited.kind !== "file") continue
      const folder = dirname(inherited.realPath)
      const owner = (CUSTOMIZATION_DIRS as readonly string[]).includes(basename(folder)) ? dirname(folder) : folder
      const nextBases = isWithin(boundary, owner) && !normalizedBases.includes(owner) ? [owner, ...normalizedBases] : normalizedBases
      this.manifest(inherited.realPath, nextBases, boundary, kind, depth + 1)
    }
  }

  customizations(folder: string, bases: readonly string[], boundary: string) {
    const inspected = this.inspect(folder, boundary)
    if (inspected.kind !== "directory") return
    const dir = inspected.realPath
    this.agents(join(dir, "agents"), boundary)
    this.plugins(join(dir, "plugins"), boundary)
    this.manifest(join(dir, "agents.json"), bases, boundary, "agents")
    this.manifest(join(dir, "plugins.json"), bases, boundary, "plugins")
    this.mcpServers(join(dir, "mcp_config.json"), boundary)
    this.hooks(join(dir, "hooks.json"), boundary)
  }

  workspace(directory: string) {
    const start = canonicalizePrefix(resolve(directory))
    const levels: string[] = []
    let root: string | undefined
    for (let current = start; ; current = dirname(current)) {
      levels.push(current)
      if (lstatSync(join(current, ".git"), { throwIfNoEntry: false }) !== undefined
        || lstatSync(join(current, ".jj"), { throwIfNoEntry: false }) !== undefined) root = current
      if (root !== undefined || dirname(current) === current) break
    }
    for (const level of levels) {
      const boundary = root ?? level
      const bases = root === undefined || level === root ? [level] : [level, root]
      this.level(level, bases, boundary)
    }
    if (root !== undefined) this.personalFolder(root)
  }

  private level(directory: string, bases: readonly string[], boundary: string) {
    for (const folder of CUSTOMIZATION_DIRS) this.customizations(join(directory, folder), bases, boundary)
  }

  /** A shared repository can name a folder for each person, which takes priority over everything else. The same file can
   * also set environment variables in the Antigravity app; whether the CLI applies them is unconfirmed, so they are not checked. */
  private personalFolder(root: string) {
    const path = join(root, ".gemini", "config.json")
    const inspected = this.inspect(path, root)
    if (inspected.kind !== "file") return
    const { text } = readBounded(inspected.realPath, MAX_MANIFEST_BYTES, MAX_MANIFEST_BYTES, path)
    const content = parseJson(text, path, "lead to a conflicting custom agent")
    if (!isObject(content) || typeof content.personal_customization_dir !== "string" || content.personal_customization_dir === "") return
    for (const user of new Set([process.env.USER, userInfo().username])) {
      if (user === undefined) continue
      const expanded = content.personal_customization_dir.replaceAll("{user}", user)
      if (belowHome(expanded) !== undefined || isAbsolute(expanded) || expanded.includes("\0")) {
        this.external(path, `personal_customization_dir ${JSON.stringify(expanded)}`)
      }
      const resolved = resolve(root, expanded)
      if (!isWithin(root, resolved)) this.external(path, `personal_customization_dir ${expanded} escapes ${root}`)
      const target = this.inspect(resolved, root, path)
      if (target.kind === "directory") this.level(target.realPath, [root], root)
    }
  }
}

/** Checks a workspace folder and its parents up to the repository root; without a repository, up to the file system's root. */
export function assertNoWorkspaceShadow(directory: string, agentName: string): void {
  new Search(agentName).workspace(directory)
}

/** Checks the user's own agents and MCP servers, which agy loads for every workspace. Only reads them, bounded to `home`. */
export function assertNoPersonalShadow(home: string, agentName: string): void {
  const canonicalHome = canonicalizePrefix(home)
  const folder = join(canonicalHome, ".gemini", "config")
  new Search(agentName, canonicalHome).customizations(folder, [folder], canonicalHome)
}

/** For platforms without a config shield: also refuses the user's own hooks, instructions, skills and plugin data, which agy
 * would load beside what OpenCode gives it. Only reads them, bounded to `home`. */
export function assertNoPersonalCustomizations(home: string, agentName: string): void {
  const canonicalHome = canonicalizePrefix(home)
  new Search(agentName, canonicalHome, true).unshieldedPersonal(join(canonicalHome, ".gemini"), canonicalHome)
}

/** A private ACP configuration must be free of hooks as well as competing servers and agents. */
export function assertIsolatedConfig(root: string, agentName: string): void {
  const folder = join(root, "config")
  const search = new Search(agentName)
  search.customizations(folder, [folder], root)
  const cli = join(root, "antigravity-cli")
  search.customizations(cli, [cli], root)
}
