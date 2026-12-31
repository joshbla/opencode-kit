import { existsSync, lstatSync, readFileSync } from "node:fs"
import { homedir, hostname } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { extendPluginPaths, isKnownPluginId, pluginDir, type PluginPathMap } from "@opencode-kit/core/plugin-paths"
import { resolveXdgPaths, type XdgPaths } from "@opencode-kit/core/runtime"
import {
  ARCHITECTURES, CompileError, compileMachineConfig, machinePaths, parseJsonc, pathsOf, PLATFORMS, validateMachineManifest,
  type CompiledMachine, type CompileProbes, type MachineManifest, type PackSelection, type Surface,
} from "./engine/index.ts"
import { invalidPluginId, parsePluginEntry, rawPluginEntries, readPluginEntries, validateConfigSections } from "./config-layout.ts"
import { buildSyncInstructions, findLegacyMachineRulesPath, hasLocalMachineRulesFile } from "./instructions.ts"
import { compareConfigParity } from "./parity.ts"
import { createHostProbes, detectSurface } from "./probes.ts"
import {
  lossyItem as lossy,
  parseSitePluginLocation,
  resolveSitePluginPaths,
  resolveToolkitDir,
  reviewItem as review,
  type ExistingPlugin,
  type HumanChecklistItem,
  type InitHost as Host,
  type JsonObject as Json,
  type SyncSite,
} from "./site.ts"
import { atomicWriteFile, createPrivateBackup, machineManifestPath, readSafeTextFile, sameHostPath } from "./state.ts"

export type { HumanChecklistItem }
export type InitOptions = {
  readonly site: SyncSite
  readonly checkoutDir: string
  /** OpenCode's own directory, named `opencode`. The same goes for `dataDir` and `stateDir`. */
  readonly configDir: string
  readonly homeDir?: string
  readonly platform?: NodeJS.Platform
  readonly arch?: "arm64" | "x64"
  readonly surface?: Surface
  readonly label?: string
  readonly preset?: string
  /** An existing configuration to import; `true` means `<configDir>/opencode.jsonc`. */
  readonly fromExisting?: string | boolean
  readonly dryRun?: boolean
  readonly probes?: CompileProbes
  readonly dataDir?: string
  readonly stateDir?: string
}
export type InitResult = {
  /** The manifest compiles, its accounts are ready to use and nothing was lost in the import, so it can be applied. */
  readonly ok: boolean
  readonly mode: "preset" | "from-existing"
  readonly manifest: MachineManifest
  readonly manifestPath: string
  /**
   * False for a dry run or when the file already held this manifest. Also false when `ok` is false, except that a preset
   * on a machine with no machine.json still writes a starter file to complete.
   */
  readonly wroteManifest: boolean
  readonly compiled: CompiledMachine | null
  readonly compileProblems: readonly string[]
  readonly checklist: readonly HumanChecklistItem[]
  readonly warnings: readonly string[]
  /** Why `ok` is false, apart from `compileProblems`: what the import lost, unverified accounts and an incompatible machine.json. */
  readonly blockingReasons?: readonly string[]
  /** The machine.json already there has an incompatible schemaVersion, so a person must migrate it first. */
  readonly migrationRequired?: boolean
}

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value)
const objectOf = (value: unknown): Json => isObject(value) ? value : {}
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)

// ---- Reading an existing configuration ----

function pluginsOf(
  config: Json,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): { readonly plugins: ExistingPlugin[]; readonly invalidIds: readonly string[] } {
  const invalidIds: string[] = []
  const plugins = rawPluginEntries(config).map((entry, index) => {
    const parsedEntry = parsePluginEntry(entry)
    if (parsedEntry === null) {
      const id = invalidPluginId(index)
      invalidIds.push(id)
      return {
        name: id,
        checkout: undefined,
        options: {},
      }
    }
    const { spec: source, options } = parsedEntry
    const parsed = parseSitePluginLocation(source, pluginPaths, fallbackPluginPaths)
    if (parsed !== null) {
      return {
        name: parsed.pluginId,
        checkout: parsed.checkoutDir === "" ? undefined : parsed.checkoutDir,
        options: objectOf(options),
      }
    }
    if (!source.startsWith("file:")) return { name: source, checkout: undefined, options: objectOf(options) }
    const windows = /^file:\/\/\/[A-Za-z]:/i.test(source)
    try {
      const path = fileURLToPath(source, { windows }).replaceAll("\\", "/").replace(/\/+$/, "")
      return { name: path.split("/").at(-1)!, checkout: undefined, options: objectOf(options) }
    } catch {
      const id = invalidPluginId(index)
      invalidIds.push(id)
      return { name: id, checkout: undefined, options: {} }
    }
  })
  return { plugins, invalidIds }
}

// ---- Checklist ----

/** Whether a plugin brings a Desktop half (`gui/plugin.toml` or `exports["./gui-experimental"]`), which Desktop asks the user to trust. */
function hasGui(
  checkoutDir: string,
  toolkitDir: string,
  plugin: string,
  pluginPaths: PluginPathMap,
  sitePluginPaths?: PluginPathMap,
): boolean {
  const known = isKnownPluginId(plugin, pluginPaths)
  const hasExplicitSitePath = sitePluginPaths !== undefined && Object.hasOwn(sitePluginPaths, plugin)
  const hasSplitToolkit = !sameHostPath(toolkitDir, checkoutDir)
  const candidates = [
    ...(known
      ? [
          pluginDir(checkoutDir, plugin, undefined, pluginPaths),
          ...(hasSplitToolkit && !hasExplicitSitePath ? [pluginDir(toolkitDir, plugin, undefined, pluginPaths)] : []),
        ]
      : [
          join(checkoutDir, "packages", plugin),
          ...(hasSplitToolkit ? [join(toolkitDir, "packages", plugin)] : []),
        ]),
    join(checkoutDir, "plugins", "v2", plugin),
  ]
  for (const dir of candidates) {
    if (existsSync(join(dir, "gui", "plugin.toml"))) return true
    const file = join(dir, "package.json")
    if (existsSync(file)) {
      try {
        if (Object.hasOwn(objectOf(objectOf(JSON.parse(readFileSync(file, "utf8"))).exports), "./gui-experimental")) {
          return true
        }
      } catch {
        // Ignore malformed package.json in synthetic fixtures.
      }
    }
  }
  return false
}

/** Everything the compiled machine needs from a person. `wanted` was compiled as if nothing were missing. */
function machineChecklist(manifest: MachineManifest, wanted: CompiledMachine, host: Host, site: SyncSite): HumanChecklistItem[] {
  const { probes, platform, surface, checkoutDir } = host
  const toolkitDir = resolveToolkitDir(site, checkoutDir)
  const items: HumanChecklistItem[] = []
  for (const { name, path, packs } of wanted.requiredSecrets) {
    if (!probes.hasSecret(path)) items.push({ category: "secret", title: `Create the secret ${name}`, detail: `Needed by ${packs.join(", ")}. Put only the key in this file, readable by you alone.`, path })
  }
  for (const { name, path, packs } of wanted.requiredBinaries) {
    if (!probes.hasBinary(path)) items.push({ category: "review", title: `Install ${name}`, detail: `Needed by ${packs.join(", ")}. Install it, set binaries.${name} in machine.json if it is not on PATH, or turn the pack off.` })
  }
  if (site.checklist !== undefined) items.push(...site.checklist(manifest, wanted))
  const { servers, ...direct } = wanted.config.mcp
  const logins = Object.entries({ ...objectOf(servers), ...direct }).filter(([, server]) => {
    const { type, oauth, url } = objectOf(server)
    return type === "remote" && oauth !== false && typeof url === "string" && url.startsWith("https:")
  }).map(([id]) => id)
  if (logins.length > 0) items.push({ category: "oauth", title: "Sign in to MCP servers when first used", detail: `These servers ask for a login the first time they are switched on: ${logins.join(", ")}.` })

  if (platform === "darwin" && wanted.requiredHelpers.includes("window-capture")) {
    items.push({ category: "os-permission", title: "Allow Screen Recording", detail: "In System Settings, under Privacy & Security, allow OpenCode to record the screen so window_capture works." })
  }
  if (platform === "darwin" && wanted.requiredHelpers.includes("page-notifier")) {
    items.push({ category: "os-permission", title: "Allow notifications", detail: "Allow notifications from OpenCode Pages when macOS asks, or in System Settings under Notifications." })
  }
  if (surface === "desktop") {
    const splitPluginPaths = resolveSitePluginPaths(site, checkoutDir)
    const basePluginPaths = extendPluginPaths(site.pluginPaths)
    const gui = readPluginEntries(wanted.config)
      .map(({ spec }) => parseSitePluginLocation(spec, splitPluginPaths, basePluginPaths)?.pluginId ?? spec.split("/").at(-1)!)
      .filter(plugin => hasGui(checkoutDir, toolkitDir, plugin, basePluginPaths, site.pluginPaths))
    const trusted = [...new Set([...gui, ...wanted.requiredDesktopOverrides])]
    if (trusted.length > 0) items.push({ category: "desktop-trust", title: "Trust the Desktop plugins", detail: `Approve these in OpenCode Desktop when it asks, and again after their files change: ${trusted.join(", ")}.` })
  }
  if (!hasLocalMachineRulesFile(host.paths.config)) {
    const legacyRules = findLegacyMachineRulesPath(host.paths.config, checkoutDir)
    if (legacyRules !== null) {
      const localTarget = join(host.paths.config, "machine-local.md")
      items.push({
        category: "review",
        title: "Migrate legacy machine-rules.md to machine-local.md",
        detail: `Found legacy ${legacyRules} without ${localTarget}. Until ${localTarget} is created, oc-sync compiles AGENTS.md in transitional legacy mode (keeping ${legacyRules} verbatim and suppressing the synthesized machine and MCP inventory). Move only local host facts into ${localTarget}; ${legacyRules} is preserved and never deleted or overwritten automatically.`,
        path: legacyRules,
      })
    }
  }
  if (existsSync(join(toolkitDir, "rules")) || existsSync(join(checkoutDir, "rules"))) {
    try {
      buildSyncInstructions({ compiledMachine: wanted, configDir: host.paths.config, checkoutDir, site })
    } catch (error) {
      const detail = `Instruction preview failed: ${messageOf(error)}`
      host.warnings.push(detail)
      items.push({ category: "review", title: "Fix instruction sources", detail })
    }
  }
  return items
}

/** The real probes, except that nothing is missing. */
function complete(probes: CompileProbes, host: Host): CompileProbes {
  return {
    hasBinary: () => true, hasSecret: () => true,
    resolveBinary: name => {
      const path = probes.resolveBinary(name)
      return path === undefined ? pathsOf(host.platform).join(host.homeDir, ".not-installed", name) : path
    },
  }
}

function tryCompile(manifest: MachineManifest, probes: CompileProbes, site: SyncSite): { compiled: CompiledMachine | null; problems: readonly string[] } {
  try { return { compiled: compileMachineConfig(manifest, probes, site), problems: [] } }
  catch (error) {
    if (error instanceof CompileError) return { compiled: null, problems: error.problems }
    throw error
  }
}

// ---- init ----

function readExisting(path: string, configDir: string): Json {
  let source: string
  try { source = readSafeTextFile(path, configDir) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`There is no existing configuration at ${path}`, { cause: error })
    throw error
  }
  let parsed: unknown
  // The parser's message can quote the file.
  try { parsed = parseJsonc(source) } catch { throw new Error(`The existing configuration at ${path} cannot be read as JSONC`) }
  if (!isObject(parsed)) throw new Error(`The existing configuration at ${path} is not an object`)
  return parsed
}

type CurrentManifest = { readonly present: boolean; readonly content?: string; readonly migrationRequired: boolean }

/** What is at machine.json now. One with another schema blocks `ok`, so it is left alone. */
function inspectManifest(path: string, supported: number, host: Host): CurrentManifest {
  if (lstatSync(path, { throwIfNoEntry: false }) === undefined) return { present: false, migrationRequired: false }
  let content: string
  try { content = readSafeTextFile(path, host.paths.config) }
  catch (error) {
    // A symlink that leads nowhere.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { present: true, migrationRequired: false }
    throw error
  }
  let parsed: Json
  try { parsed = objectOf(parseJsonc(content)) } catch { return { present: true, content, migrationRequired: false } }
  const { schemaVersion } = parsed
  if (schemaVersion === undefined || schemaVersion === supported) return { present: true, content, migrationRequired: false }
  lossy(host, "Migrate the existing machine.json first", `${path} uses ${typeof schemaVersion === "number" ? `schemaVersion ${schemaVersion}` : "an invalid schemaVersion"}, but this checkout supports only ${supported}. It was not changed. Update this checkout to the version that wrote it, or migrate or move the file, then run \`oc-sync init\` again.`)
  return { present: true, content, migrationRequired: true }
}

/** Writes machine.json, private to the user, first copying aside a different one that is already there. */
function writeManifest(path: string, manifest: MachineManifest, current: CurrentManifest, host: Host, dryRun: boolean): boolean {
  const content = `${JSON.stringify(manifest, null, 2)}\n`
  if (current.content === content) return false
  if (current.present) {
    const { config } = host.paths
    const { backup } = createPrivateBackup(path, join(config, "backups", "pre-cutover"), "machine.json", { configDir: config, dryRun })
    host.warnings.push(`The previous machine.json ${dryRun ? "would be" : "was"} kept as ${backup}`)
  }
  if (dryRun) return false
  atomicWriteFile(path, content, { mode: 0o600 })
  return true
}

/**
 * Creates machine.json from a role preset or from an existing OpenCode configuration, and lists what only a person can do.
 * What cannot be imported or verified becomes a checklist entry; it is never guessed.
 */
export function initMachine(options: InitOptions): InitResult {
  const { site, checkoutDir, configDir, homeDir = homedir(), fromExisting, dryRun = false } = options
  const requested = options.platform === undefined ? process.platform : options.platform
  const platform = PLATFORMS.find(item => item === requested)
  if (platform === undefined) throw new Error(`oc-sync does not support ${requested}`)
  const machineArch = options.arch === undefined ? process.arch : options.arch
  const arch = ARCHITECTURES.find(item => item === machineArch)
  if (arch === undefined) throw new Error(`oc-sync does not support ${machineArch} processors`)
  const surface = options.surface === undefined ? detectSurface({ platform }) : options.surface
  const probes = options.probes === undefined ? createHostProbes({ platform }) : options.probes

  const standard = machinePaths({ platform, homeDir })
  // Only this machine's own user has an environment that says where its files are.
  const current = platform === process.platform && sameHostPath(homeDir, homedir(), platform) ? resolveXdgPaths(process.env, platform, homeDir) : standard
  const paths: XdgPaths = {
    ...standard, config: configDir,
    data: options.dataDir === undefined ? current.data : options.dataDir,
    state: options.stateDir === undefined ? current.state : options.stateDir,
  }
  const xdg = {
    ...(sameHostPath(paths.config, standard.config, platform) ? {} : { configDir: paths.config }),
    ...(sameHostPath(paths.data, standard.data, platform) ? {} : { dataDir: paths.data }),
    ...(sameHostPath(paths.state, standard.state, platform) ? {} : { stateDir: paths.state }),
  }
  const checklist: HumanChecklistItem[] = []
  const warnings: string[] = []
  const blockingReasons: string[] = []
  const host: Host = { platform, surface, homeDir, checkoutDir, paths, probes, checklist, warnings, blockingReasons }

  let existingPath: string | undefined
  if (fromExisting === true) {
    const jsoncPath = join(configDir, "opencode.jsonc")
    const jsonPath = join(configDir, "opencode.json")
    const hasJsonc = lstatSync(jsoncPath, { throwIfNoEntry: false }) !== undefined
    const hasJson = lstatSync(jsonPath, { throwIfNoEntry: false }) !== undefined
    if (hasJsonc && hasJson) {
      lossy(
        host,
        "Both opencode.jsonc and opencode.json exist",
        `Found both ${jsoncPath} and ${jsonPath}. Pass --from-existing <path> explicitly or remove the unused file before importing.`,
      )
      existingPath = jsoncPath
    } else if (!hasJsonc && hasJson) {
      existingPath = jsonPath
    } else {
      existingPath = jsoncPath
    }
  } else if (typeof fromExisting === "string") {
    existingPath = fromExisting
  }
  const existing = existingPath === undefined ? undefined : readExisting(existingPath, configDir)
  const splitPluginPaths = resolveSitePluginPaths(site, checkoutDir)
  const basePluginPaths = extendPluginPaths(site.pluginPaths)
  const reportedSectionIssues = new Set<string>()
  let preset: string | undefined
  let accounts: unknown
  let packs: Record<string, PackSelection> = {}
  let binaries: Record<string, string> = {}
  if (existing === undefined) {
    preset = options.preset === undefined ? site.presets?.recommend?.({ platform, surface }) : options.preset
    accounts = site.accounts?.initial(host, preset)
  } else {
    for (const issue of validateConfigSections(existing, "existing")) {
      reportedSectionIssues.add(`${issue.section}\0${issue.key}\0${issue.detail}`)
      lossy(host, `Invalid existing configuration: ${issue.section} ${issue.key}`, issue.detail)
    }
    const { plugins, invalidIds } = pluginsOf(existing, splitPluginPaths, basePluginPaths)
    for (const id of invalidIds) {
      lossy(host, `Invalid plugin entry: ${id}`, "The existing configuration contains a malformed plugin entry.")
    }
    if (site.legacyImport === undefined) throw new Error("This checkout defines no import for an existing configuration; run `oc-sync init` without --from-existing")
    const imported = site.legacyImport.run(existing, plugins, host, options.preset)
    preset = options.preset === undefined ? imported.preset : options.preset
    accounts = imported.accounts
    packs = imported.packs
    binaries = imported.binaries
    const others = [...new Set(plugins.flatMap(plugin => plugin.checkout === undefined || sameHostPath(plugin.checkout, checkoutDir, platform) ? [] : [plugin.checkout]))]
    if (others.length > 0) warnings.push(`The existing configuration loads plugins from ${others.join(", ")}; the new one will load them from ${checkoutDir}`)
  }

  const manifest = validateMachineManifest({
    schemaVersion: 1, label: options.label === undefined ? hostname() : options.label, platform, arch, surface, checkoutDir, homeDir,
    ...(Object.keys(xdg).length === 0 ? {} : { xdg }), ...(preset === undefined ? {} : { preset }),
    binaries, ...(accounts === undefined ? {} : { accounts }), packs, declinedPacks: [], overrides: [],
  }, site)
  const { compiled, problems } = tryCompile(manifest, probes, site)
  const wanted = compiled === null ? tryCompile(manifest, complete(probes, host), site).compiled : compiled
  if (wanted === null) for (const problem of problems) review(host, "Fix machine.json", problem)
  else {
    checklist.push(...machineChecklist(manifest, wanted, host, site))
    if (existing !== undefined) {
      site.legacyImport?.review?.(existing, manifest, host)
      for (const { section, key, detail } of compareConfigParity(existing, wanted.config, {
        parity: site.parity,
        pluginPaths: site.pluginPaths,
        toolkitDir: site.toolkitDir,
        checkoutDir,
      }).discrepancies) {
        if (reportedSectionIssues.has(`${section}\0${key}\0${detail}`)) continue
        lossy(host, `Differs from the existing configuration: ${section} ${key}`, detail)
      }
    }
  }

  const manifestPath = machineManifestPath(configDir)
  const currentManifest = inspectManifest(manifestPath, manifest.schemaVersion, host)
  const { migrationRequired } = currentManifest
  const accountsBlocked = site.accounts?.blocked?.(manifest.accounts) !== undefined
  const ok = compiled !== null && problems.length === 0 && !accountsBlocked && blockingReasons.length === 0
  const writable = ok || (existing === undefined && !currentManifest.present && !accountsBlocked)
  if (!writable) warnings.push(`${manifestPath} was ${currentManifest.present ? "left unchanged" : "not written"}, because this result needs attention first`)
  const wroteManifest = writable && writeManifest(manifestPath, manifest, currentManifest, host, dryRun)
  return {
    ok, mode: existing === undefined ? "preset" : "from-existing",
    manifest, manifestPath, wroteManifest,
    compiled, compileProblems: problems, checklist, warnings, blockingReasons, migrationRequired,
  }
}
