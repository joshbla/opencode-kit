// Canonical registry mapping public OpenCode Kit plugin IDs to their workspace-relative directories.
import { posix, win32 } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const PLUGIN_PATHS = {
  // Grouped: orchestration
  "subagent-keep": "packages/orchestration/subagent-keep",
  "subagent-cancel": "packages/orchestration/subagent-cancel",
  "subagent-edits": "packages/orchestration/subagent-edits",

  // Grouped: compaction
  "agent-compaction": "packages/compaction/agent-compaction",
  "context-checkpoint": "packages/compaction/context-checkpoint",

  // Harness / providers
  "gemini-lead": "packages/gemini-lead",

  // Grouped: media
  "media-prep": "packages/media/media-prep",
  "visual-diff": "packages/media/visual-diff",
  "window-capture": "packages/media/window-capture",

  // Grouped: machine-guard
  "machine-load": "packages/machine-guard/machine-load",
  "process-ownership": "packages/machine-guard/process-ownership",

  // Grouped: mcp-plugins
  "firecrawl-guard": "packages/mcp-plugins/firecrawl-guard",
  "mcp-memory": "packages/mcp-plugins/mcp-memory",
  "supabase-rows": "packages/mcp-plugins/supabase-rows",

  // Desktop override
  "context-gauge": "packages/context-gauge",

  // Standalone plugins (14)
  afk: "packages/afk",
  "cache-expiry-alarm": "packages/cache-expiry-alarm",
  "cache-miss": "packages/cache-miss",
  done: "packages/done",
  efficiency: "packages/efficiency",
  "elapsed-time": "packages/elapsed-time",
  "instruction-dedup": "packages/instruction-dedup",
  "move-session": "packages/move-session",
  "openrouter-reroute": "packages/openrouter-reroute",
  page: "packages/page",
  "rename-guard": "packages/rename-guard",
  "session-channels": "packages/session-channels",
  "session-handoff": "packages/session-handoff",
  "title-reminder": "packages/title-reminder",
} as const satisfies Record<string, string>

export type PluginId = keyof typeof PLUGIN_PATHS
export type PluginPathMap = Readonly<Record<string, string>>

export const PLUGIN_IDS: readonly PluginId[] = Object.keys(PLUGIN_PATHS) as PluginId[]

function sortPluginEntries(paths: PluginPathMap): readonly (readonly [string, string])[] {
  return Object.entries(paths).sort((a, b) => b[1].length - a[1].length)
}

/** Longest relative paths first so nested entries match before parent roots. */
const SORTED_PLUGIN_ENTRIES: readonly (readonly [string, string])[] = sortPluginEntries(PLUGIN_PATHS)

/**
 * Returns a new plugin path map with each relative directory prefixed by a normalized POSIX prefix
 * (e.g. `prefixPluginPaths(PLUGIN_PATHS, ".toolkit")` maps `"packages/done"` to `".toolkit/packages/done"`).
 */
export function prefixPluginPaths<const Paths extends PluginPathMap>(
  paths: Paths,
  prefix: string,
): { readonly [K in keyof Paths]: string } {
  const normalizedPrefix = prefix.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
  if (normalizedPrefix === "") {
    throw new Error("Plugin path prefix must be non-empty")
  }
  const segments = normalizedPrefix.split("/")
  if (segments.some(segment => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`Invalid plugin path prefix "${prefix}"`)
  }
  const out: Record<string, string> = {}
  for (const [id, relDir] of Object.entries(paths)) {
    if (id.trim() === "") throw new Error("Plugin path entry ID must be non-empty")
    if (typeof relDir !== "string" || relDir.trim() === "") {
      throw new Error(`Plugin path for "${id}" must be non-empty`)
    }
    const normalizedRel = relDir.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
    out[id] = `${normalizedPrefix}/${normalizedRel}`
  }
  return out as { readonly [K in keyof Paths]: string }
}

/** Merges site-specific plugin entries on top of the public `PLUGIN_PATHS` map. */
export function extendPluginPaths<const Extra extends PluginPathMap>(extra?: Extra): typeof PLUGIN_PATHS & Extra {
  if (extra === undefined) return { ...PLUGIN_PATHS } as typeof PLUGIN_PATHS & Extra
  for (const [id, relDir] of Object.entries(extra)) {
    if (id.trim() === "") throw new Error("Plugin path entry ID must be non-empty")
    if (typeof relDir !== "string" || relDir.trim() === "") throw new Error(`Plugin path for "${id}" must be non-empty`)
  }
  return { ...PLUGIN_PATHS, ...extra }
}

export function isKnownPluginId(id: string): id is PluginId
export function isKnownPluginId(id: string, paths: PluginPathMap): boolean
export function isKnownPluginId(id: string, paths: PluginPathMap = PLUGIN_PATHS): boolean {
  return Object.hasOwn(paths, id)
}

/** Returns the POSIX workspace-relative directory for a logical plugin ID, e.g. `packages/done`. */
export function pluginRelativeDir(pluginId: string, paths: PluginPathMap = PLUGIN_PATHS): string {
  if (!Object.hasOwn(paths, pluginId)) {
    throw new Error(`Unknown plugin ID "${pluginId}"`)
  }
  return paths[pluginId]!
}

/** Resolves the filesystem path of a logical plugin inside `checkoutDir` for the target platform. */
export function pluginDir(
  checkoutDir: string,
  pluginId: string,
  platform: NodeJS.Platform = process.platform,
  paths: PluginPathMap = PLUGIN_PATHS,
): string {
  const rel = pluginRelativeDir(pluginId, paths)
  const pathMod = platform === "win32" ? win32 : posix
  return pathMod.join(checkoutDir, ...rel.split("/"))
}

/** Generates a `file://` URL for a logical plugin inside `checkoutDir`, preserving percent-encoding and Windows drive handling. */
export function pluginUrl(
  checkoutDir: string,
  pluginId: string,
  platform: NodeJS.Platform = process.platform,
  paths: PluginPathMap = PLUGIN_PATHS,
): string {
  const dir = pluginDir(checkoutDir, pluginId, platform, paths)
  return pathToFileURL(dir, { windows: platform === "win32" }).href
}

export type PluginLayout = "legacy" | "workspace"

export type ParsedPluginLocation = {
  readonly pluginId: string
  readonly checkoutDir: string
  readonly layout: PluginLayout
}

function formatCheckoutDir(prefix: string, isWindows: boolean): string {
  if (prefix === "") return "/"
  if (isWindows) {
    // Drive root like "C:" -> "C:\\"
    const restored = prefix.replaceAll("/", "\\")
    return /^[A-Za-z]:$/.test(restored) ? `${restored}\\` : restored
  }
  return prefix
}

/**
 * Recognizes both workspace (`packages/...`) and legacy (`plugins/v2/<id>`) plugin URLs or filesystem paths.
 * Accepts optional trailing slashes or `/index.ts` entrypoint suffixes. Returns `null` for npm or unrelated specifiers.
 * Windows drive and network-share locations match without regard to case.
 */
export function parsePluginLocation(
  specifier: string,
  paths: PluginPathMap = PLUGIN_PATHS,
): ParsedPluginLocation | null {
  if (specifier.trim() === "") return null

  let rawPath: string
  let isWindows = false

  if (specifier.startsWith("file:")) {
    try {
      const url = new URL(specifier)
      // A host names a Windows network share: file://server/share/...
      isWindows = url.host !== "" || /^\/[A-Za-z]:/.test(url.pathname)
      rawPath = fileURLToPath(specifier, { windows: isWindows })
    } catch {
      return null
    }
  } else {
    // Reject non-file URL schemes (http:, https:, npm:, aisdk:, etc.) while allowing Windows drive paths (C:\... or C:/...).
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(specifier) && !/^[A-Za-z]:[\\/]/.test(specifier)) {
      return null
    }
    isWindows = /^[A-Za-z]:[\\/]/.test(specifier) || specifier.includes("\\")
    rawPath = specifier
  }

  let normalized = rawPath.replaceAll("\\", "/").replace(/\/+$/, "")
  const fold = (text: string) => isWindows ? text.toLowerCase() : text
  const endsWith = (suffix: string) => fold(normalized.slice(-suffix.length)) === fold(suffix)
  if (endsWith("/index.ts")) {
    normalized = normalized.slice(0, -"/index.ts".length)
  }
  if (normalized === "") return null

  const entries = paths === PLUGIN_PATHS ? SORTED_PLUGIN_ENTRIES : sortPluginEntries(paths)

  // 1. Check workspace layout (longest relative path first so nested plugins match before parent packages).
  for (const [pluginId, relDir] of entries) {
    if (fold(normalized) === fold(relDir)) {
      return { pluginId, checkoutDir: "", layout: "workspace" }
    }
    const suffix = `/${relDir}`
    if (endsWith(suffix)) {
      const prefix = normalized.slice(0, normalized.length - suffix.length)
      return {
        pluginId,
        checkoutDir: formatCheckoutDir(prefix, isWindows),
        layout: "workspace",
      }
    }
  }

  // 2. Check legacy `plugins/v2/<id>` layout.
  const legacy = (isWindows ? /^(?:(.*)\/)?plugins\/v2\/([^/]+)$/is : /^(?:(.*)\/)?plugins\/v2\/([^/]+)$/s).exec(normalized)
  if (legacy !== null) {
    const prefix: string | undefined = legacy[1]
    const name = legacy[2]
    const known = isWindows ? entries.find(([id]) => fold(id) === fold(name)) : undefined
    return {
      pluginId: known === undefined ? name : known[0],
      checkoutDir: prefix === undefined ? "" : formatCheckoutDir(prefix, isWindows),
      layout: "legacy",
    }
  }

  return null
}

/** Returns `true` when `specifier` points to a legacy `plugins/v2/<id>` URL or path. */
export function isLegacyPluginUrl(specifier: string, paths: PluginPathMap = PLUGIN_PATHS): boolean {
  return parsePluginLocation(specifier, paths)?.layout === "legacy"
}
