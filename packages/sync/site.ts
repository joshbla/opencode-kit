// What a repository supplies to oc-sync: its settings, packs, presets, accounts, patches and rule layers.
// Nothing under packages/sync may name a particular site; a site is always passed in.
import { isAbsolute, relative, resolve } from "node:path"
import {
  extendPluginPaths,
  parsePluginLocation,
  PLUGIN_PATHS,
  prefixPluginPaths,
  type ParsedPluginLocation,
  type PluginPathMap,
} from "@opencode-kit/core/plugin-paths"
import type { XdgPaths } from "@opencode-kit/core/runtime"
import type { CliShimDefinition } from "./cli-shims.ts"
import {
  createPackRegistry,
  minimalBaseConfig,
  type AccountsEngine,
  type CompiledMachine,
  type CompileProbes,
  type EngineSite,
  type MachineManifest,
  type PackSelection,
  type Platform,
  type PresetSource,
  type Surface,
} from "./engine/index.ts"
import type { SitePageNotifier } from "./native-helpers.ts"

export type JsonObject = Readonly<Record<string, unknown>>

export type HumanChecklistItem = {
  readonly category: "secret" | "oauth" | "os-permission" | "desktop-trust" | "identity" | "review"
  readonly title: string
  readonly detail: string
  readonly path?: string
}

/** The machine `init` is describing, and where its findings go. */
export type InitHost = {
  readonly platform: Platform
  readonly surface: Surface
  readonly homeDir: string
  readonly checkoutDir: string
  readonly paths: XdgPaths
  readonly probes: CompileProbes
  readonly checklist: HumanChecklistItem[]
  readonly warnings: string[]
  /** Anything here keeps the result from being applied. */
  readonly blockingReasons: string[]
}

export type SitePresets = PresetSource & {
  /** The preset for a new machine that names none. Throws when a person must choose. */
  readonly recommend?: (host: { readonly platform: Platform; readonly surface: Surface }) => string
}

export type SiteAccounts = AccountsEngine & {
  /** The accounts a new machine starts with. */
  readonly initial: (host: InitHost, preset: string | undefined) => unknown
  /** Why these accounts may not be applied yet, such as an unverified login. */
  readonly blocked?: (accounts: unknown) => { readonly reason: string; readonly guidance: string } | undefined
  /** Providers and models a load check must find, from the options of the compiled plugins by plugin ID. */
  readonly expectedModels?: (pluginOptions: ReadonlyMap<string, unknown>) => { readonly providers: readonly string[]; readonly models: readonly string[] }
  /** Plugins whose changed options need a service restart. */
  readonly servicePlugins: readonly string[]
  /** For a configured plugin that reports different IDs once loaded: any of these counts as that plugin. */
  readonly loadedPluginIDs?: (pluginDirectoryName: string) => readonly string[]
}

export type PatchCheckResult = {
  readonly ok: boolean
  readonly bundleDigest: string
  readonly errors: readonly string[]
  readonly summary: string
  readonly descriptors: readonly unknown[]
}
export type PatchApplyResult = { readonly bundleDigest: string; readonly appliedDescriptors: readonly unknown[] }
/** Local patches to installed dependencies, applied when an active pack requires them. */
export type SitePatches = {
  /** Step and check ID in results. */
  readonly id: string
  /** Used in messages, as in "<label> patches". */
  readonly label: string
  readonly check: (root: string) => PatchCheckResult
  readonly apply: (root: string) => PatchApplyResult
  /** npm scripts that do the same by hand. */
  readonly applyScript: string
  readonly checkScript: string
}

/** Recognizes a site's custom CLI launcher so it can be migrated or refused where a native binary is required. */
export type SiteStockLauncher = {
  readonly isKnown: (content: string, checkoutDir: string) => boolean
  /** POSIX-relative path (e.g. `scripts/my-launcher.ts`) of the site's launcher script, if any. */
  readonly scriptRelPath?: string
  /** Returns true when a wrapper script's text invokes this site's launcher. */
  readonly matchesScriptContent?: (content: string, checkoutDir: string) => boolean
}

/**
 * Exact legacy ownership markers written by an earlier installer for this site.
 * Accepted alongside the current `oc-sync` / `opencode-kit` markers so upgrades and
 * uninstalls migrate cleanly without treating arbitrary third-party markers as owned.
 */
export type SiteLegacyOwners = {
  /** Exact legacy shim marker prefixes (e.g. `old-tool-managed-shim: `). */
  readonly shimMarkerPrefixes?: readonly string[]
  /** Exact legacy schedule marker prefixes (e.g. `old-tool-managed-schedule: `). */
  readonly scheduleMarkerPrefixes?: readonly string[]
  /** Exact legacy `managedBy` strings in `.opencode-skill-managed.json`. */
  readonly skillManagedBy?: readonly string[]
  /**
   * Previous skill source roots, absolute or relative to `checkoutDir`. Links and unmodified managed
   * copies made from `<root>/<skill>` may migrate to the current skills source, even once the old root is gone.
   */
  readonly skillSourceDirs?: (checkoutDir: string) => readonly string[]
  /** Exact legacy marker file contents for `.opencode-context-gauge-override`. */
  readonly contextGaugeMarkers?: readonly string[]
}

export type SiteInstructions = {
  /** Whether `rules/personal/` must exist and hold rules. When false it is still used if present. */
  readonly requirePersonalRules: boolean
}

export type ParityOutcome = "exact" | "upgrade" | "discrepancy"
export type ParityPlugin = { readonly name: string; readonly options: JsonObject }
/** Whether two values mean the same once their machine paths are written alike. */
export type ParitySame = (existing: unknown, compiled: unknown) => boolean
export type ParityVerdict = { readonly outcome: ParityOutcome; readonly detail: string }
/** Known replacements the comparison would otherwise report as losses. Returning undefined leaves the generic verdict. */
export type SiteParity = {
  /** For a plugin the compiled configuration lacks. `replacedBy` names a plugin that is therefore not an addition. */
  readonly removedPlugin?: (plugin: ParityPlugin, compiled: readonly ParityPlugin[], same: ParitySame) => { readonly replacedBy?: string; readonly verdicts: readonly ParityVerdict[] } | undefined
  /** Why a changed option is an improvement. */
  readonly optionUpgrade?: (plugin: string, key: string, before: JsonObject, after: JsonObject) => string | undefined
  /** For a provider the compiled configuration does not define itself. */
  readonly removedProvider?: (id: string, definition: unknown, compiled: readonly ParityPlugin[], same: ParitySame) => readonly ParityVerdict[] | undefined
}

export type SiteMigration = {
  readonly raw: Record<string, unknown>
  /** What was changed. Empty when the file was already current. */
  readonly notes: readonly string[]
  /** Choices only a person can make. Any entry stops the migration. */
  readonly reasons: readonly string[]
  readonly guidance: readonly string[]
  /** Packs already covered by `reasons`, which are not also reported as unknown. */
  readonly handledPacks: readonly string[]
}

export type ExistingPlugin = { readonly name: string; readonly checkout: string | undefined; readonly options: JsonObject }
export type ImportedMachine = {
  readonly preset?: string
  readonly accounts?: unknown
  readonly packs: Record<string, PackSelection>
  readonly binaries: Record<string, string>
}
/** Translates an existing OpenCode configuration for `init --from-existing`. What it cannot carry over goes to the host. */
export type SiteLegacyImport = {
  readonly run: (config: JsonObject, plugins: readonly ExistingPlugin[], host: InitHost, requestedPreset: string | undefined) => ImportedMachine
  /** Further things to review once the import compiles. */
  readonly review?: (config: JsonObject, manifest: MachineManifest, host: InitHost) => void
}

export type SyncSite = EngineSite & {
  readonly presets?: SitePresets
  readonly accounts?: SiteAccounts
  readonly patches?: SitePatches
  readonly stockLauncher?: SiteStockLauncher
  /** Site-specific CLI shims beyond the public default registry. */
  readonly extraShims?: readonly CliShimDefinition[]
  /** Parent packages whose nested `node_modules` should be checked before hoisted copies during host compatibility checks. */
  readonly compatNestedParents?: Readonly<Record<string, readonly string[]>>
  /** Optional site-supplied capability for verifying and building the `page-notifier` native helper. */
  readonly pageNotifier?: SitePageNotifier
  readonly legacyOwners?: SiteLegacyOwners
  readonly instructions: SiteInstructions
  readonly parity?: SiteParity
  /** Updates retired settings in machine.json. Must not change its input. */
  readonly migrate?: (raw: Readonly<Record<string, unknown>>) => SiteMigration
  readonly legacyImport?: SiteLegacyImport
  /** Setup steps only a person can do, beyond those the engine derives. */
  readonly checklist?: (manifest: MachineManifest, compiled: CompiledMachine) => readonly HumanChecklistItem[]
  /** Paths below the home directory that plugins read while loading, linked into the load check's sandbox. */
  readonly sandboxHomeLinks?: readonly { readonly segments: readonly string[]; readonly type: "file" | "directory" }[]
}

/** Resolves the public toolkit directory for `site` (defaults to `checkoutDir`). */
export function resolveToolkitDir(site: Pick<SyncSite, "toolkitDir"> | undefined, checkoutDir: string): string {
  return site?.toolkitDir !== undefined ? site.toolkitDir(checkoutDir) : checkoutDir
}

/**
 * Returns the normalized POSIX relative prefix from `checkoutDir` to `site.toolkitDir(checkoutDir)`
 * (e.g. `".toolkit"`) when the site uses a nested split-toolkit layout, or `undefined` otherwise.
 */
export function resolveToolkitRelPrefix(
  site: Pick<SyncSite, "toolkitDir"> | undefined,
  checkoutDir?: string,
): string | undefined {
  if (site?.toolkitDir === undefined) return undefined
  const probeRoot = checkoutDir !== undefined ? resolve(checkoutDir) : resolve("/__opencode_checkout__")
  const toolkitRoot = resolve(site.toolkitDir(probeRoot))
  const rel = relative(probeRoot, toolkitRoot).replaceAll("\\", "/").replace(/^\/+|\/+$/g, "")
  if (rel === "" || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    return undefined
  }
  return rel
}

/**
 * Builds a split-aware `PluginPathMap` for `site` where public toolkit plugins resolve under the
 * nested toolkit prefix (e.g. `.toolkit/packages/<name>`) while explicit `site.pluginPaths` entries
 * keep their checkout-relative paths.
 */
export function resolveSitePluginPaths(
  site: Pick<SyncSite, "pluginPaths" | "toolkitDir"> | undefined,
  checkoutDir?: string,
): PluginPathMap {
  const prefix = resolveToolkitRelPrefix(site, checkoutDir)
  if (prefix === undefined) return extendPluginPaths(site?.pluginPaths)
  const prefixedPublic = prefixPluginPaths(PLUGIN_PATHS, prefix)
  if (site?.pluginPaths === undefined) return prefixedPublic
  for (const [id, relDir] of Object.entries(site.pluginPaths)) {
    if (id.trim() === "") throw new Error("Plugin path entry ID must be non-empty")
    if (typeof relDir !== "string" || relDir.trim() === "") throw new Error(`Plugin path for "${id}" must be non-empty`)
  }
  return { ...prefixedPublic, ...site.pluginPaths }
}

/**
 * Parses a plugin location using `primaryPaths` (such as a split-toolkit map) first, then falls back
 * to `fallbackPaths` (such as unprefixed `packages/*`) so pre-split configs continue to parse cleanly.
 */
export function parseSitePluginLocation(
  specifier: string,
  primaryPaths: PluginPathMap,
  fallbackPaths?: PluginPathMap,
): ParsedPluginLocation | null {
  const parsed = parsePluginLocation(specifier, primaryPaths)
  if (parsed !== null) return parsed
  if (fallbackPaths !== undefined && fallbackPaths !== primaryPaths) {
    return parsePluginLocation(specifier, fallbackPaths)
  }
  return null
}

/** Absolute previous skill source roots declared by `legacyOwners.skillSourceDirs`. */
export function resolveLegacySkillSourceDirs(legacyOwners: SiteLegacyOwners | undefined, checkoutDir: string): readonly string[] {
  if (legacyOwners?.skillSourceDirs === undefined) return []
  return legacyOwners.skillSourceDirs(checkoutDir).map(dir => resolve(checkoutDir, dir))
}

/** The site's patches, or a stand-in that fails when a pack requires patches the site does not define. */
export function patchesOf(site: SyncSite): SitePatches {
  if (site.patches !== undefined) return site.patches
  const missing = (): never => { throw new Error("an active pack requires local patches, but this site defines none") }
  return { id: "patches", label: "local", check: missing, apply: missing, applyScript: "patch", checkScript: "patch:check" }
}

export function reviewItem(host: InitHost, title: string, detail: string): void {
  host.checklist.push({ category: "review", title, detail })
}

/** Something the existing configuration has and the new one would not. It blocks the result, so it is never applied unreviewed. */
export function lossyItem(host: InitHost, title: string, detail: string): void {
  reviewItem(host, title, detail)
  host.warnings.push(`${title}: ${detail}`)
  host.blockingReasons.push(`${title}: ${detail}`)
}

/** The smallest working site: no packs, presets, accounts or patches. */
export const genericSite: SyncSite = {
  baseConfig: minimalBaseConfig,
  packs: createPackRegistry([]),
  instructions: { requirePersonalRules: false },
}
