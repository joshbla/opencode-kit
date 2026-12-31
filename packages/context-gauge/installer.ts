// Installs, checks, or removes the Desktop `plugins-override/context`
// override so Desktop's header context ring, compact popover, and Context tab ring skip all-zero
// assistant steps. Why it exists, how to verify it, and when to remove it:
// packages/context-gauge/README.md.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compatOverride, loadCompatManifest, resolveCompatManifestPath } from "@opencode-kit/core/compat"
import { isInsideNodeModules } from "@opencode-kit/core/runtime"
import { binaryVersion, stockEnvironment, testAppPath } from "@opencode-kit/core/stock-app"

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = isInsideNodeModules(MODULE_DIR) ? undefined : resolve(MODULE_DIR, "../..")
export const expectedOpenCodeVersion = compatOverride(loadCompatManifest(), "context-gauge").pinnedVersion
export const overrideSourceDir = join(MODULE_DIR, "gui")
export const OVERRIDE_MARKER_FILE = ".opencode-context-gauge-override"
export const OVERRIDE_MARKER_CONTENT = "opencode-kit:context-gauge-override\n"

const EXCLUDED_FILES = new Set(["tsconfig.json"])

export type VersionCheckResult =
  | { readonly status: "verified"; readonly version: string }
  | { readonly status: "unverified"; readonly reason: string }

export function defaultDesktopConfigDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  channel: "stable" | "beta" | "dev" = "stable",
): string {
  const appId = channel === "dev" ? "rune-opencode" : `rune-opencode.${channel}`
  if (env.RUNE_DIRS_ROOT !== undefined && env.RUNE_DIRS_ROOT !== "") {
    return join(env.RUNE_DIRS_ROOT, "rune-opencode")
  }
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", appId)
  }
  if (platform === "win32") {
    const appData = env.APPDATA !== undefined && env.APPDATA !== "" ? env.APPDATA : join(home, "AppData", "Roaming")
    return join(appData, appId)
  }
  const xdg = env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== "" ? env.XDG_CONFIG_HOME : join(home, ".config")
  return join(xdg, appId)
}

export function defaultOverrideTarget(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  channel: "stable" | "beta" | "dev" = "stable",
): string {
  return join(defaultDesktopConfigDir(platform, env, home, channel), "plugins-override", "context")
}

export function expectedOpenCodeVersionFor(repository?: string): string {
  if (repository !== undefined && existsSync(resolveCompatManifestPath(repository))) {
    return compatOverride(loadCompatManifest(repository), "context-gauge").pinnedVersion
  }
  return expectedOpenCodeVersion
}

export function checkOpenCodeVersion(version: string, expected: string = expectedOpenCodeVersion): string {
  if (version !== expected) {
    throw new Error(
      `Expected OpenCode ${expected}, found ${version}. ` +
        "Check whether upstream fixed zero-token steps in scan_usage_range before refreshing or removing the override; see packages/context-gauge/README.md.",
    )
  }
  return version
}

export function verifyOpenCodeVersion(options: {
  openCodeVersion?: string
  explicitTarget?: boolean
  appBinary?: string
  repository?: string
} = {}): VersionCheckResult {
  const expected = expectedOpenCodeVersionFor(options.repository)
  if (options.openCodeVersion !== undefined) {
    return { status: "verified", version: checkOpenCodeVersion(options.openCodeVersion, expected) }
  }
  if (options.explicitTarget === true) {
    return { status: "unverified", reason: "custom --target requested without explicit OpenCode version" }
  }
  const binary = options.appBinary ?? join(testAppPath(), "Contents", "Resources", "opencode-cli")
  if (!existsSync(binary)) {
    return { status: "unverified", reason: `installed OpenCode CLI binary not found at ${binary}` }
  }
  const installed = binaryVersion(binary, stockEnvironment({ PATH: process.env.PATH, HOME: process.env.HOME }))
  return { status: "verified", version: checkOpenCodeVersion(installed, expected) }
}

function formatVersionNote(result: VersionCheckResult): string {
  return result.status === "verified"
    ? `OpenCode ${result.version} verified`
    : `OpenCode version UNVERIFIED (${result.reason})`
}

export type InstallMarkerStatus = "current" | "legacy" | "missing"

export interface InstallMarkerOptions {
  readonly legacyMarkers?: readonly string[]
}

export function installMarkerStatus(targetDir: string, options: InstallMarkerOptions = {}): InstallMarkerStatus {
  const markerPath = join(targetDir, OVERRIDE_MARKER_FILE)
  const stat = lstatSync(markerPath, { throwIfNoEntry: false })
  if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) return "missing"
  const content = readFileSync(markerPath, "utf8")
  if (content === OVERRIDE_MARKER_CONTENT) return "current"
  if (options.legacyMarkers?.includes(content)) return "legacy"
  return "missing"
}

export function hasInstallMarker(targetDir: string, options: InstallMarkerOptions = {}): boolean {
  return installMarkerStatus(targetDir, options) !== "missing"
}

function assertManagedOrEmpty(
  targetDir: string,
  action: "replace" | "remove",
  options: InstallMarkerOptions & { readonly sourceDir?: string; readonly allowLegacyChanges?: boolean } = {},
): void {
  const stat = lstatSync(targetDir, { throwIfNoEntry: false })
  if (stat === undefined) return
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to ${action} ${targetDir}: target exists and is not a regular directory.`)
  }
  const entries = readdirSync(targetDir)
  if (entries.length === 0) return
  const status = installMarkerStatus(targetDir, options)
  if (status === "missing") {
    throw new Error(
      `Refusing to ${action} nonempty directory ${targetDir}: missing installer marker ${OVERRIDE_MARKER_FILE}. ` +
        "This may be an unrelated directory or a pre-existing third-party Context override.",
    )
  }
  if (status === "legacy" && options.sourceDir !== undefined && options.allowLegacyChanges !== true) {
    const diff = diffOverride(options.sourceDir, targetDir, options)
    if (diff.extra.length > 0) {
      throw new Error(
        `Refusing to ${action} legacy-marked directory ${targetDir}: directory contains extra unmanaged file(s): ${diff.extra.join(", ")}.`,
      )
    }
    if (diff.changed.length > 0) {
      throw new Error(
        `Refusing to ${action} legacy-marked directory ${targetDir}: override file(s) have been modified: ${diff.changed.join(", ")}.`,
      )
    }
  }
}

export function listRelativeFiles(dir: string, exclude: ReadonlySet<string> = new Set()): string[] {
  const out: string[] = []
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      const rel = relative(dir, full).split("\\").join("/")
      if (exclude.has(rel)) continue
      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.isFile()) {
        out.push(rel)
      }
    }
  }
  walk(dir)
  return out.sort()
}

export function diffOverride(
  sourceDir = overrideSourceDir,
  targetDir = defaultOverrideTarget(),
  options: InstallMarkerOptions = {},
): {
  installed: boolean
  hasMarker: boolean
  legacyMarker: boolean
  missing: string[]
  extra: string[]
  changed: string[]
} {
  const expected = listRelativeFiles(sourceDir, EXCLUDED_FILES)
  if (!existsSync(targetDir)) {
    return { installed: false, hasMarker: false, legacyMarker: false, missing: expected, extra: [], changed: [] }
  }
  const markerStatus = installMarkerStatus(targetDir, options)
  const hasMarker = markerStatus !== "missing"
  const legacyMarker = markerStatus === "legacy"
  const actual = listRelativeFiles(targetDir, new Set([OVERRIDE_MARKER_FILE]))
  const expectedSet = new Set(expected)
  const actualSet = new Set(actual)
  const missing = expected.filter((file) => !actualSet.has(file))
  const extra = actual.filter((file) => !expectedSet.has(file))
  const changed = expected.filter((file) => {
    if (!actualSet.has(file)) return false
    return !readFileSync(join(sourceDir, file)).equals(readFileSync(join(targetDir, file)))
  })
  return {
    installed: markerStatus === "current" && missing.length === 0 && extra.length === 0 && changed.length === 0,
    hasMarker,
    legacyMarker,
    missing,
    extra,
    changed,
  }
}

export function installContextGauge(options: {
  repository?: string
  sourceDir?: string
  targetDir?: string
  allowWorktree?: boolean
  openCodeVersion?: string
  appBinary?: string
  legacyMarkers?: readonly string[]
  allowLegacyChanges?: boolean
} = {}): string {
  const repository = options.repository !== undefined ? options.repository : REPO_ROOT
  const repoSourceDir = options.repository !== undefined ? join(options.repository, "packages", "context-gauge", "gui") : undefined
  const sourceDir = options.sourceDir !== undefined
    ? options.sourceDir
    : (repoSourceDir !== undefined && existsSync(repoSourceDir) ? repoSourceDir : overrideSourceDir)
  const explicitTarget = options.targetDir !== undefined
  const targetDir = options.targetDir !== undefined ? options.targetDir : defaultOverrideTarget()

  if (!explicitTarget && options.allowWorktree !== true && repository !== undefined) {
    const gitEntry = lstatSync(join(repository, ".git"), { throwIfNoEntry: false })
    if (gitEntry === undefined || !gitEntry.isDirectory()) {
      throw new Error("Install into the live Desktop config only from the published original checkout (or pass --target for a scratch path).")
    }
  }

  const versionResult = verifyOpenCodeVersion({
    openCodeVersion: options.openCodeVersion,
    explicitTarget,
    appBinary: options.appBinary,
    repository,
  })

  const files = listRelativeFiles(sourceDir, EXCLUDED_FILES)
  if (!files.includes("plugin.toml") || !files.includes("init.js") || !files.includes("indicator.js") || !files.includes("LICENSE")) {
    throw new Error(`Incomplete context-gauge override source at ${sourceDir}.`)
  }

  assertManagedOrEmpty(targetDir, "replace", {
    legacyMarkers: options.legacyMarkers,
    sourceDir,
    allowLegacyChanges: options.allowLegacyChanges,
  })

  rmSync(targetDir, { recursive: true, force: true })
  mkdirSync(targetDir, { recursive: true })
  for (const rel of files) {
    const dest = join(targetDir, rel)
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(join(sourceDir, rel), dest, { dereference: true })
  }
  writeFileSync(join(targetDir, OVERRIDE_MARKER_FILE), OVERRIDE_MARKER_CONTENT)
  return `Installed Desktop context override (${files.length} files, ${formatVersionNote(versionResult)}) at ${targetDir}. Restart Desktop and approve the one-time override trust prompt.`
}

export function checkContextGauge(options: {
  repository?: string
  sourceDir?: string
  targetDir?: string
  openCodeVersion?: string
  appBinary?: string
  legacyMarkers?: readonly string[]
} = {}): string {
  const repoSourceDir = options.repository !== undefined ? join(options.repository, "packages", "context-gauge", "gui") : undefined
  const sourceDir = options.sourceDir !== undefined
    ? options.sourceDir
    : (repoSourceDir !== undefined && existsSync(repoSourceDir) ? repoSourceDir : overrideSourceDir)
  const explicitTarget = options.targetDir !== undefined
  const targetDir = options.targetDir ?? defaultOverrideTarget()

  const versionResult = verifyOpenCodeVersion({
    openCodeVersion: options.openCodeVersion,
    explicitTarget,
    appBinary: options.appBinary,
    repository: options.repository,
  })

  const diff = diffOverride(sourceDir, targetDir, { legacyMarkers: options.legacyMarkers })
  if (!diff.installed) {
    const details = [
      !diff.hasMarker
        ? `missing marker: ${OVERRIDE_MARKER_FILE}`
        : diff.legacyMarker
          ? `legacy marker needs refresh: ${OVERRIDE_MARKER_FILE}`
          : undefined,
      diff.missing.length > 0 ? `missing: ${diff.missing.join(", ")}` : undefined,
      diff.changed.length > 0 ? `changed: ${diff.changed.join(", ")}` : undefined,
      diff.extra.length > 0 ? `extra: ${diff.extra.join(", ")}` : undefined,
    ].filter((part): part is string => part !== undefined)
    throw new Error(
      `Desktop context override at ${targetDir} is not up to date (${details.join("; ")}). Run: npm run context-gauge:install`,
    )
  }
  return `Desktop context override at ${targetDir} matches source (${formatVersionNote(versionResult)}).`
}

export function removeContextGauge(options: {
  targetDir?: string
  sourceDir?: string
  legacyMarkers?: readonly string[]
  allowLegacyChanges?: boolean
} = {}): string {
  const targetDir = options.targetDir ?? defaultOverrideTarget()
  if (!existsSync(targetDir)) {
    return `Desktop context override at ${targetDir} is already absent.`
  }
  assertManagedOrEmpty(targetDir, "remove", {
    legacyMarkers: options.legacyMarkers,
    sourceDir: options.sourceDir ?? overrideSourceDir,
    allowLegacyChanges: options.allowLegacyChanges,
  })
  rmSync(targetDir, { recursive: true, force: true })
  return `Removed Desktop context override at ${targetDir}. Restart Desktop to restore the built-in context ring.`
}

function parseArgs(args: string[]): { mode: "install" | "check" | "remove"; targetDir?: string } {
  let mode: "install" | "check" | "remove" = "install"
  let targetDir: string | undefined
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === "--check") {
      mode = "check"
    } else if (arg === "--remove") {
      mode = "remove"
    } else if (arg === "--target") {
      const value = args[i + 1]
      if (value === undefined || value === "") throw new Error("--target requires a directory path")
      targetDir = resolve(value)
      i += 1
    } else {
      throw new Error("Usage: node scripts/context-gauge-install.ts [--check | --remove] [--target <dir>]")
    }
  }
  return { mode, targetDir }
}

function isMainModule(): boolean {
  const invoked = process.argv[1]
  if (invoked === undefined || invoked === "") return false
  return resolve(invoked) === fileURLToPath(import.meta.url)
}

export function runContextGaugeCli(
  args: string[] = process.argv.slice(2),
  options: InstallMarkerOptions & { readonly repository?: string } = {},
): void {
  try {
    const { mode, targetDir } = parseArgs(args)
    if (mode === "check") console.log(checkContextGauge({ repository: options.repository, targetDir, legacyMarkers: options.legacyMarkers }))
    else if (mode === "remove") console.log(removeContextGauge({ targetDir, legacyMarkers: options.legacyMarkers }))
    else console.log(installContextGauge({ repository: options.repository, targetDir, legacyMarkers: options.legacyMarkers }))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

if (isMainModule()) runContextGaugeCli()
