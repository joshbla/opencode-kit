// Compatibility manifest, host detection and drift policy. Imports only Node built-ins.
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process"
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs"
import { join, posix, win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { isInsideNodeModules } from "./runtime.ts"

const PACKAGE_ROOT = fileURLToPath(new URL("./", import.meta.url))
const REPOSITORY_ROOT = fileURLToPath(new URL("../../", import.meta.url))
export const COMPAT_FILE = "opencode-compat.json"

// ---- Versions ----

export type Semver = { readonly major: number; readonly minor: number; readonly patch: number }

/** Release versions only: `X.Y.Z` without a prefix, prerelease or build suffix. */
export function parseSemver(value: string): Semver {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(value)
  if (match === null) throw new Error(`Invalid version "${value}": expected X.Y.Z`)
  const [major, minor, patch] = match.slice(1).map(Number)
  if (![major, minor, patch].every(Number.isSafeInteger)) throw new Error(`Invalid version "${value}": number too large`)
  return { major, minor, patch }
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  return left.patch - right.patch
}

type VersionRange = { readonly min: string; readonly max: string; readonly includeMax: boolean }

/** Accepts `>=X.Y.Z <A.B.C`, `>=X.Y.Z <=A.B.C` and exact `X.Y.Z`. */
function parseRange(range: string): VersionRange {
  const bounds = /^>=(\S+) (<=?)([^\s=]\S*)$/.exec(range)
  if (bounds === null) {
    try { parseSemver(range) }
    catch { throw new Error(`Invalid version range "${range}": expected ">=X.Y.Z <A.B.C", ">=X.Y.Z <=A.B.C" or "X.Y.Z"`) }
    return { min: range, max: range, includeMax: true }
  }
  const [, min, operator, max] = bounds
  const includeMax = operator === "<="
  const order = compareSemver(min, max)
  if (order > 0 || (order === 0 && !includeMax)) throw new Error(`Invalid version range "${range}": it contains no version`)
  return { min, max, includeMax }
}

export function satisfiesRange(version: string, range: string): boolean {
  const { min, max, includeMax } = parseRange(range)
  const upper = compareSemver(version, max)
  return compareSemver(version, min) >= 0 && (includeMax ? upper <= 0 : upper < 0)
}

// ---- Manifest ----

export const REQUIRED_COMPAT_PACKAGES = ["@opencode/plugin", "@opencode/schema", "effect"] as const
export type RequiredCompatPackage = (typeof REQUIRED_COMPAT_PACKAGES)[number]
export type CompatPackage = string

const NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/

function isValidNpmPackageName(name: string): boolean {
  return name.length > 0 && name.length <= 214 && NPM_PACKAGE_NAME.test(name) && !name.includes("..")
}

export type CompatOverride = { readonly pinnedVersion: string; readonly guiContract: string }

export type CompatManifest = {
  readonly schemaVersion: 1
  /** The OpenCode release this repository was certified against. */
  readonly pinnedVersion: string
  /** The `effect` version that release's plugin API was built with. */
  readonly effectAbi: string
  /** Releases that may run with a warning. */
  readonly supportedHostRange: string
  readonly guiContract: string
  /** The release whose vendor compaction caps are copied into `model-policy.ts`. */
  readonly compactionCapsVersion: string
  readonly overrides: Readonly<Record<string, CompatOverride>>
  readonly packages: Readonly<Record<RequiredCompatPackage, string>> & Readonly<Partial<Record<string, string>>>
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const missing = keys.filter(key => !Object.hasOwn(value, key))
  const unknown = Object.keys(value).filter(key => !keys.includes(key))
  if (missing.length > 0) throw new Error(`${label} is missing ${missing.join(", ")}`)
  if (unknown.length > 0) throw new Error(`${label} has unknown keys: ${unknown.join(", ")}`)
}

function text(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`)
  return value
}

function version(value: unknown, label: string): string {
  const found = text(value, label)
  try { parseSemver(found) }
  catch (error) { throw new Error(`${label}: ${(error as Error).message}`) }
  return found
}

/** GUI contracts are `X.Y`. */
export function parseGuiContract(value: unknown, label = "guiContract"): string {
  const found = text(value, label)
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(found)) throw new Error(`${label}: invalid GUI contract "${found}": expected X.Y`)
  return found
}

function validateManifest(value: unknown): CompatManifest {
  const input = record(value, "The manifest")
  exactKeys(input, ["schemaVersion", "pinnedVersion", "effectAbi", "supportedHostRange", "guiContract", "compactionCapsVersion", "overrides", "packages"], "The manifest")
  if (input.schemaVersion !== 1) throw new Error(`Unsupported schemaVersion ${JSON.stringify(input.schemaVersion)}: expected 1`)

  const packages = record(input.packages, "packages")
  const missingPackages = REQUIRED_COMPAT_PACKAGES.filter(key => !Object.hasOwn(packages, key))
  if (missingPackages.length > 0) throw new Error(`packages is missing ${missingPackages.join(", ")}`)
  const validatedPackages: Record<string, string> = {}
  for (const [name, rawVersion] of Object.entries(packages)) {
    if (!isValidNpmPackageName(name)) {
      throw new Error(`packages has invalid package name ${JSON.stringify(name)}`)
    }
    validatedPackages[name] = version(rawVersion, `packages.${name}`)
  }
  const overrides = Object.entries(record(input.overrides, "overrides")).map(([name, entry]): [string, CompatOverride] => {
    const label = `overrides.${name}`
    const override = record(entry, label)
    exactKeys(override, ["pinnedVersion", "guiContract"], label)
    return [name, {
      pinnedVersion: version(override.pinnedVersion, `${label}.pinnedVersion`),
      guiContract: parseGuiContract(override.guiContract, `${label}.guiContract`),
    }]
  })

  const manifest: CompatManifest = {
    schemaVersion: 1,
    pinnedVersion: version(input.pinnedVersion, "pinnedVersion"),
    effectAbi: version(input.effectAbi, "effectAbi"),
    supportedHostRange: text(input.supportedHostRange, "supportedHostRange"),
    guiContract: parseGuiContract(input.guiContract),
    compactionCapsVersion: version(input.compactionCapsVersion, "compactionCapsVersion"),
    overrides: Object.fromEntries(overrides),
    packages: validatedPackages as CompatManifest["packages"],
  }
  if (!satisfiesRange(manifest.pinnedVersion, manifest.supportedHostRange)) {
    throw new Error(`pinnedVersion ${manifest.pinnedVersion} is outside supportedHostRange ${manifest.supportedHostRange}`)
  }
  for (const name of ["@opencode/plugin", "@opencode/schema"] as const) {
    if (manifest.packages[name] !== manifest.pinnedVersion) throw new Error(`packages.${name} must equal pinnedVersion ${manifest.pinnedVersion}`)
  }
  if (manifest.packages.effect !== manifest.effectAbi) throw new Error(`packages.effect must equal effectAbi ${manifest.effectAbi}`)
  return manifest
}

export function parseCompatManifest(raw: string): CompatManifest {
  try { return validateManifest(JSON.parse(raw)) }
  catch (error) { throw new Error(`Invalid ${COMPAT_FILE}: ${(error as Error).message}`) }
}

export function resolveCompatManifestPath(
  root?: string,
  packageRoot: string = PACKAGE_ROOT,
  repoRoot: string = REPOSITORY_ROOT,
): string {
  if (root !== undefined) return join(root, COMPAT_FILE)
  const bundled = join(packageRoot, COMPAT_FILE)
  if (existsSync(bundled)) return bundled
  if (!isInsideNodeModules(packageRoot)) return join(repoRoot, COMPAT_FILE)
  return bundled
}

export function loadCompatManifest(root?: string): CompatManifest {
  return parseCompatManifest(readFileSync(resolveCompatManifestPath(root), "utf8"))
}

export function compatOverride(manifest: CompatManifest, name: string): CompatOverride {
  if (!Object.hasOwn(manifest.overrides, name)) throw new Error(`${COMPAT_FILE} has no override named ${name}`)
  return manifest.overrides[name]
}

export function compatPackage(manifest: CompatManifest, name: string): string {
  if (!Object.hasOwn(manifest.packages, name) || manifest.packages[name] === undefined) {
    throw new Error(`${COMPAT_FILE} has no pinned package named ${name}`)
  }
  return manifest.packages[name]
}

// ---- Host detection ----

export type HostBinary =
  | { readonly status: "found"; readonly path: string; readonly version: string }
  | { readonly status: "missing"; readonly reason: string }
  | { readonly status: "unreadable"; readonly path: string; readonly reason: string }

export type InstalledPackage =
  | { readonly status: "found"; readonly version: string }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly reason: string }

export type HostInfo = {
  readonly platform: NodeJS.Platform
  readonly surface: "desktop" | "headless"
  readonly binary: HostBinary
  readonly packages: Readonly<Record<RequiredCompatPackage, InstalledPackage>> & Readonly<Partial<Record<string, InstalledPackage>>>
  /** The `effect` version this repository's `@opencode/plugin` declares, if it declares exactly one. Says nothing about the host. */
  readonly repoEffectAbi: string | undefined
  /** The `effect` version bundled in the installed OpenCode, from evidence independent of this repository; undefined when unknown. */
  readonly hostEffectAbi: string | undefined
}

export type CompatFs = {
  isFile(path: string): boolean
  isDirectory(path: string): boolean
  isExecutable(path: string): boolean
  /** Undefined when the file does not exist; other failures throw. */
  readText(path: string): string | undefined
}

export type DetectHostOptions = {
  readonly binaryPath?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly fs?: CompatFs
  /** Runs the binary with `--version` and returns its standard output. */
  readonly exec?: (binary: string, args: readonly string[], env: NodeJS.ProcessEnv) => string
  /** Reads the `effect` version bundled in the binary. OpenCode does not report it, so there is no default probe. */
  readonly probeEffectAbi?: (binary: string) => string | undefined
  readonly root?: string
  /** Compatibility manifest whose declared `packages` should be inspected. */
  readonly manifest?: Pick<CompatManifest, "packages">
  /** Explicit package names to inspect (always includes `REQUIRED_COMPAT_PACKAGES`). */
  readonly packages?: readonly string[]
  /** Parent packages whose nested `node_modules` should be checked before hoisted copies. */
  readonly nestedParents?: Readonly<Record<string, readonly string[]>>
}

const MACOS_APP = "/Applications/OpenCode.app"
const MACOS_CLI = "Contents/Resources/opencode-cli"
const VERSION_TIMEOUT_MS = 15_000
const LOCAL_PACKAGE_BIN = /(?:^|[\\/])(?:node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/i
/** The only variables `--version` receives, so inherited OpenCode or Node overrides cannot change the answer. */
const VERSION_ENVIRONMENT = new Set(["PATH", "HOME", "TMPDIR", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TEMP", "TMP"])

function stat(path: string) {
  return statSync(path, { throwIfNoEntry: false })
}

const nodeFs: CompatFs = {
  isFile: path => stat(path)?.isFile() === true,
  isDirectory: path => stat(path)?.isDirectory() === true,
  isExecutable: path => {
    try {
      if (stat(path)?.isFile() !== true) return false
      accessSync(path, constants.X_OK)
      return true
    } catch { return false }
  },
  readText: path => {
    try { return readFileSync(path, "utf8") }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw error
    }
  },
}

export type CliLaunch = {
  readonly command: string
  readonly args: readonly string[]
  /** Set for `cmd.exe`, whose command line is already quoted. */
  readonly windowsVerbatimArguments: boolean
  /** False when `command` is an interpreter or shell, so the CLI may run as a descendant of the spawned process. */
  readonly direct: boolean
}

export type CliLaunchOptions = {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly fs?: Pick<CompatFs, "isFile" | "readText">
}

/** The final line of an npm command shim: an optional interpreter with flags, then the package's own entry point. */
const NPM_SHIM_TARGET = /(?:("%_prog%"|\bnode(?:\.exe)?)[ \t]+([^"\r\n]*?))?"%(?:~dp0|dp0%)\\?([^"%\r\n]+)"[ \t]+%\*/gi

function npmShimLaunch(script: string, args: readonly string[], fs: Pick<CompatFs, "isFile" | "readText">): CliLaunch | undefined {
  const source = fs.readText(script)
  if (source === undefined) return undefined
  const match = [...source.matchAll(NPM_SHIM_TARGET)].at(-1)
  if (match === undefined) return undefined
  const [, interpreter, flags, relativeTarget] = match
  const target = win32.join(win32.dirname(script), relativeTarget)
  if (!fs.isFile(target)) return undefined
  if (interpreter === undefined) {
    return /\.exe$/i.test(target) ? { command: target, args, windowsVerbatimArguments: false, direct: true } : undefined
  }
  if (interpreter === '"%_prog%"' && !/"_prog=(?:[^"\r\n]*\\)?node(?:\.exe)?"/i.test(source)) return undefined
  const nodeFlags = flags.split(/\s+/).filter(flag => flag !== "")
  return { command: process.execPath, args: [...nodeFlags, target, ...args], windowsVerbatimArguments: false, direct: false }
}

function quoteForCmd(value: string): string {
  // cmd.exe has no reliable escape for these inside a quoted /c command.
  if (/["%\r\n\0]/.test(value)) throw new Error(`Cannot pass ${JSON.stringify(value)} to a Windows command script`)
  return `"${value.replace(/\\+$/, "$&$&")}"`
}

/**
 * How to start a CLI without a shell. Node refuses to spawn Windows `.cmd` and `.bat` files directly (`EINVAL`), so an npm
 * shim is replaced by the program it starts and any other script runs through `cmd.exe`.
 */
export function resolveCliLaunch(binary: string, args: readonly string[], options: CliLaunchOptions = {}): CliLaunch {
  const { platform = process.platform, env = process.env, fs = nodeFs } = options
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(binary)) {
    return { command: binary, args, windowsVerbatimArguments: false, direct: true }
  }
  const shim = npmShimLaunch(binary, args, fs)
  if (shim !== undefined) return shim
  const comspec = setting(env, "COMSPEC", platform)
  return {
    command: comspec === undefined ? "cmd.exe" : comspec,
    args: ["/d", "/v:off", "/s", "/c", `"${[binary, ...args].map(quoteForCmd).join(" ")}"`],
    windowsVerbatimArguments: true,
    direct: false,
  }
}

/** Runs a CLI to completion and returns its standard output, handling Windows command scripts. */
export function execCliSync(binary: string, args: readonly string[], options: ExecFileSyncOptionsWithStringEncoding): string {
  const launch = resolveCliLaunch(binary, args, { env: options.env })
  const launchOptions = { ...options, windowsVerbatimArguments: launch.windowsVerbatimArguments }
  return execFileSync(launch.command, launch.args, launchOptions)
}

function nodeExec(binary: string, args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execCliSync(binary, args, { env, encoding: "utf8", timeout: VERSION_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] })
}

function setting(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  // Windows variable names ignore case, but a copied environment object does not.
  const key = platform === "win32" ? Object.keys(env).find(candidate => candidate.toUpperCase() === name) : name
  const value = key === undefined ? undefined : env[key]
  return value === "" ? undefined : value
}

export type StockCliSource = "binaryPath" | "V2_TEST_BINARY_PATH" | "V2_TEST_APP_PATH" | "app" | "PATH"

export type StockCliResolution =
  | { readonly status: "found"; readonly path: string; readonly source: StockCliSource }
  | {
      readonly status: "missing"
      /** The explicit setting that named a missing CLI; undefined when the default locations were searched. */
      readonly source: StockCliSource | undefined
      readonly checked: readonly string[]
      readonly reason: string
    }

export type ResolveStockCliOptions = {
  readonly binaryPath?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly isExecutable?: (path: string) => boolean
}

/** `V2_TEST_APP_PATH` may name an app bundle, an installation directory or the CLI itself. */
function appCandidates(app: string, platform: NodeJS.Platform): readonly string[] {
  const paths = platform === "win32" ? win32 : posix
  const bundled = paths.join(app, MACOS_CLI)
  if (platform === "darwin") return [bundled, paths.join(app, "opencode-cli"), app]
  return [paths.join(app, platform === "win32" ? "opencode-cli.exe" : "opencode-cli"), bundled, app]
}

/**
 * Finds the OpenCode CLI: `binaryPath`, `V2_TEST_BINARY_PATH`, `V2_TEST_APP_PATH`, the installed desktop app, then `PATH`.
 * An explicit setting that names no executable is reported missing instead of giving way to another CLI.
 */
export function resolveStockCli(options: ResolveStockCliOptions = {}): StockCliResolution {
  const { binaryPath, platform = process.platform, env = process.env, isExecutable = nodeFs.isExecutable } = options
  const paths = platform === "win32" ? win32 : posix
  const explicit = (candidates: readonly string[], source: StockCliSource): StockCliResolution => {
    const path = candidates.find(isExecutable)
    if (path !== undefined) return { status: "found", path, source }
    return { status: "missing", source, checked: candidates, reason: `No executable OpenCode CLI at ${candidates.join(" or ")} (from ${source})` }
  }

  if (binaryPath !== undefined) return explicit([binaryPath], "binaryPath")
  const testBinary = setting(env, "V2_TEST_BINARY_PATH", platform)
  if (testBinary !== undefined) return explicit([testBinary], "V2_TEST_BINARY_PATH")
  const testApp = setting(env, "V2_TEST_APP_PATH", platform)
  if (testApp !== undefined) return explicit(appCandidates(testApp, platform), "V2_TEST_APP_PATH")

  const checked: string[] = []
  const usable = (candidate: string): boolean => {
    checked.push(candidate)
    return isExecutable(candidate)
  }
  if (platform === "darwin") {
    const bundled = paths.join(MACOS_APP, MACOS_CLI)
    if (usable(bundled)) return { status: "found", path: bundled, source: "app" }
  }
  if (platform === "win32") {
    const local = setting(env, "LOCALAPPDATA", platform)
    if (local !== undefined && win32.isAbsolute(local)) {
      const bundled = win32.join(local, "Programs", "@opencode-aidesktop", "opencode-cli.exe")
      if (usable(bundled)) return { status: "found", path: bundled, source: "app" }
    }
  }
  const names = platform === "win32" ? ["opencode-cli.exe", "opencode.exe", "opencode-cli.cmd", "opencode.cmd"] : ["opencode-cli", "opencode"]
  const search = setting(env, "PATH", platform)
  const directories = search === undefined ? [] : search.split(paths.delimiter)
    .map(directory => platform === "win32" ? directory.trim().replace(/^"(.*)"$/, "$1") : directory)
    .filter(directory => paths.isAbsolute(directory) && !LOCAL_PACKAGE_BIN.test(directory))
  for (const directory of directories) {
    for (const name of names) {
      const candidate = paths.join(directory, name)
      if (usable(candidate)) return { status: "found", path: candidate, source: "PATH" }
    }
  }
  return {
    status: "missing", source: undefined, checked,
    reason: `No OpenCode CLI found${platform === "darwin" ? ` in ${MACOS_APP} or` : ""} on PATH; set V2_TEST_BINARY_PATH to name one`,
  }
}

function detectSurface(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, fs: CompatFs): HostInfo["surface"] {
  if (platform === "darwin") {
    const testApp = setting(env, "V2_TEST_APP_PATH", platform)
    return fs.isDirectory(testApp === undefined ? MACOS_APP : testApp) ? "desktop" : "headless"
  }
  if (platform === "win32") {
    const local = setting(env, "LOCALAPPDATA", platform)
    if (local === undefined || !win32.isAbsolute(local)) return "headless"
    const dir = win32.join(local, "Programs", "@opencode-aidesktop")
    return fs.isFile(win32.join(dir, "opencode-desktop.exe")) || fs.isFile(win32.join(dir, "OpenCode.exe")) ? "desktop" : "headless"
  }
  const home = setting(env, "HOME", platform)
  const entries = ["/usr/share/applications", "/usr/local/share/applications", ...(home === undefined ? [] : [posix.join(home, ".local/share/applications")])]
  return entries.some(directory => fs.isFile(posix.join(directory, "ai.opencode.desktop.desktop"))) ? "desktop" : "headless"
}

function readBinary(located: StockCliResolution, platform: NodeJS.Platform, env: NodeJS.ProcessEnv, exec: NonNullable<DetectHostOptions["exec"]>): HostBinary {
  if (located.status === "missing") return { status: "missing", reason: located.reason }
  const { path } = located
  const minimal = Object.fromEntries(Object.entries(env).filter(([name]) => VERSION_ENVIRONMENT.has(platform === "win32" ? name.toUpperCase() : name)))
  let output: string
  try { output = exec(path, ["--version"], minimal).trim() }
  catch (error) { return { status: "unreadable", path, reason: `--version failed: ${error instanceof Error ? error.message : String(error)}` } }
  const match = /^(?:opencode v)?(2\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/.exec(output)
  if (match === null) return { status: "unreadable", path, reason: `--version printed ${JSON.stringify(output.slice(0, 200))}, not a 2.x.y release` }
  return { status: "found", path, version: match[1] }
}

type PackageRead = { readonly installed: InstalledPackage; readonly data: Record<string, unknown> | undefined }

/**
 * The copy of a package that runs. Like Node, it takes the first existing folder, even a damaged one.
 * When `nestedParents` lists parent packages for `packageName`, each nested copy under
 * `node_modules/<parent>/node_modules/<packageName>` is checked in order before the hoisted copy.
 */
export function resolveInstalledPackageDir(
  root: string,
  packageName: string,
  { fs = nodeFs, platform = process.platform, nestedParents }: Pick<DetectHostOptions, "fs" | "platform" | "nestedParents"> = {},
): string | undefined {
  const paths = platform === "win32" ? win32 : posix
  const modules = paths.join(root, "node_modules")
  const hoisted = paths.join(modules, packageName)
  const parents = nestedParents !== undefined && Object.hasOwn(nestedParents, packageName) ? nestedParents[packageName]! : []
  const candidates = [
    ...parents.map(parent => paths.join(modules, parent, "node_modules", packageName)),
    hoisted,
  ]
  return candidates.find(directory => fs.isDirectory(directory))
}

function readPackage(fs: CompatFs, path: string | undefined): PackageRead {
  try {
    const raw = path === undefined ? undefined : fs.readText(path)
    if (raw === undefined) return { installed: { status: "missing" }, data: undefined }
    const data = record(JSON.parse(raw), "package.json")
    return { installed: { status: "found", version: text(data.version, "version") }, data }
  } catch (error) {
    return { installed: { status: "unreadable", reason: `${path}: ${(error as Error).message}` }, data: undefined }
  }
}

function declaredEffect(plugin: Record<string, unknown> | undefined): string | undefined {
  if (plugin === undefined) return undefined
  const declared = new Set<string>()
  for (const field of ["dependencies", "peerDependencies"]) {
    const dependencies = plugin[field]
    if (typeof dependencies !== "object" || dependencies === null) continue
    const effect = (dependencies as Record<string, unknown>).effect
    if (typeof effect === "string") declared.add(effect)
  }
  return declared.size === 1 ? [...declared][0] : undefined
}

function defaultDetectRoot(): string {
  return isInsideNodeModules(PACKAGE_ROOT)
    ? fileURLToPath(new URL("../../../", import.meta.url))
    : REPOSITORY_ROOT
}

function resolveDetectPackages(
  options: DetectHostOptions,
  root: string,
  paths: typeof posix | typeof win32,
  fs: CompatFs,
): readonly string[] {
  let requested: readonly string[]
  if (options.packages !== undefined) {
    requested = options.packages
  } else if (options.manifest !== undefined) {
    requested = Object.keys(options.manifest.packages)
  } else {
    const raw = fs.readText(paths.join(root, COMPAT_FILE))
    requested = raw === undefined ? REQUIRED_COMPAT_PACKAGES : Object.keys(parseCompatManifest(raw).packages)
  }
  const names = new Set<string>(REQUIRED_COMPAT_PACKAGES)
  for (const name of requested) {
    if (!isValidNpmPackageName(name)) {
      throw new Error(`Invalid compat package name ${JSON.stringify(name)}`)
    }
    names.add(name)
  }
  return [...names]
}

export function detectHost(options: DetectHostOptions = {}): HostInfo {
  const { platform = process.platform, env = process.env, fs = nodeFs, exec = nodeExec, root = defaultDetectRoot() } = options
  const paths = platform === "win32" ? win32 : posix
  const packageNames = resolveDetectPackages(options, root, paths, fs)
  const read = (name: string) => {
    const directory = resolveInstalledPackageDir(root, name, { fs, platform, nestedParents: options.nestedParents })
    return readPackage(fs, directory === undefined ? undefined : paths.join(directory, "package.json"))
  }
  const packages = Object.fromEntries(packageNames.map(name => [name, read(name)])) as Record<string, PackageRead>
  const binary = readBinary(resolveStockCli({ platform, env, binaryPath: options.binaryPath, isExecutable: path => fs.isExecutable(path) }), platform, env, exec)
  return {
    platform,
    surface: detectSurface(platform, env, fs),
    binary,
    packages: Object.fromEntries(packageNames.map(name => [name, packages[name].installed])) as HostInfo["packages"],
    repoEffectAbi: declaredEffect(packages["@opencode/plugin"].data),
    hostEffectAbi: binary.status === "found" ? options.probeEffectAbi?.(binary.path) : undefined,
  }
}

// ---- Drift policy ----

export type CompatIssue = {
  readonly code:
    | "host-missing"
    | "host-unreadable"
    | "host-out-of-range"
    | "host-drift"
    | "host-abi-unverified"
    | "host-abi-mismatch"
    | "effect-abi-mismatch"
    | "package-missing"
    | "package-unreadable"
    | "package-mismatch"
  readonly message: string
  /** The package concerned, for package issues. */
  readonly package?: CompatPackage
  readonly expected?: string
  readonly actual?: string
}

export type CompatResult = {
  readonly status: "ok" | "warn" | "fail"
  readonly warnings: readonly CompatIssue[]
  readonly errors: readonly CompatIssue[]
}

/** An unpinned release inside the supported range warns once its own `effect` version is known to match; every other difference fails. */
export function evaluateCompatibility(manifest: CompatManifest, host: HostInfo): CompatResult {
  const warnings: CompatIssue[] = []
  const errors: CompatIssue[] = []
  const { binary, repoEffectAbi, hostEffectAbi } = host

  if (binary.status === "missing") errors.push({ code: "host-missing", message: binary.reason })
  else if (binary.status === "unreadable") errors.push({ code: "host-unreadable", message: `${binary.path}: ${binary.reason}` })
  else if (!satisfiesRange(binary.version, manifest.supportedHostRange)) {
    errors.push({
      code: "host-out-of-range", expected: manifest.supportedHostRange, actual: binary.version,
      message: `OpenCode ${binary.version} is outside the supported range ${manifest.supportedHostRange}`,
    })
  } else if (hostEffectAbi !== undefined && hostEffectAbi !== manifest.effectAbi) {
    errors.push({
      code: "host-abi-mismatch", expected: manifest.effectAbi, actual: hostEffectAbi,
      message: `OpenCode ${binary.version} bundles effect ${hostEffectAbi}, but plugins are pinned to OpenCode ${manifest.pinnedVersion} with effect ${manifest.effectAbi}; run \`npm run opencode:bump -- ${binary.version} --effect ${hostEffectAbi}\` and certify it`,
    })
  } else if (binary.version !== manifest.pinnedVersion && hostEffectAbi === undefined) {
    errors.push({
      code: "host-abi-unverified", expected: manifest.pinnedVersion, actual: binary.version,
      message: `OpenCode ${binary.version} differs from the pinned ${manifest.pinnedVersion}, and its bundled effect version could not be verified against ${manifest.effectAbi}; run \`npm run opencode:bump -- ${binary.version}\` and certify it`,
    })
  } else if (binary.version !== manifest.pinnedVersion) {
    warnings.push({
      code: "host-drift", expected: manifest.pinnedVersion, actual: binary.version,
      message: `OpenCode ${binary.version} is supported and bundles the expected effect ${manifest.effectAbi}, but is not certified; plugins are pinned to ${manifest.pinnedVersion}`,
    })
  }

  for (const name of Object.keys(manifest.packages)) {
    const expected = manifest.packages[name]
    if (expected === undefined) continue
    const installed = Object.hasOwn(host.packages, name) ? host.packages[name] : undefined
    if (installed === undefined || installed.status === "missing") errors.push({ code: "package-missing", package: name, expected, message: `${name} is not installed; expected ${expected}` })
    else if (installed.status === "unreadable") errors.push({ code: "package-unreadable", package: name, expected, message: `${name} cannot be read: ${installed.reason}` })
    else if (installed.version !== expected) {
      errors.push({ code: "package-mismatch", package: name, expected, actual: installed.version, message: `${name} ${installed.version} is installed; expected ${expected}` })
    }
  }

  // Without a readable plugin package its own error already explains the unknown ABI.
  const pluginPackage = Object.hasOwn(host.packages, "@opencode/plugin") ? host.packages["@opencode/plugin"] : undefined
  if (pluginPackage !== undefined && pluginPackage.status === "found" && repoEffectAbi !== manifest.effectAbi) {
    errors.push({
      code: "effect-abi-mismatch", expected: manifest.effectAbi, ...(repoEffectAbi === undefined ? {} : { actual: repoEffectAbi }),
      message: `@opencode/plugin declares ${repoEffectAbi === undefined ? "no single effect version" : `effect ${repoEffectAbi}`}; expected ${manifest.effectAbi}`,
    })
  }

  return { status: errors.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "ok", warnings, errors }
}
