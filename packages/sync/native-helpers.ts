// Unified native helper registry, manifest-based integrity verifier, and
// delegating build orchestrator across machine-load, process-ownership, window-capture, and page-notifier.

import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { constants, lstat, open, readdir, readFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isInsideNodeModules, resolveHelperCacheDir } from "@opencode-kit/core/runtime"
import { buildFootprintHelper, verifyFootprintHelper } from "@opencode-kit/machine-guard/footprint"
import { buildDarwinHelper, verifyDarwinHelper } from "@opencode-kit/machine-guard/process-scan"
import { resolveSupportedPlatform, type SupportedPlatform } from "./cli-shims.ts"

export interface UpstreamTerminalNotifierInfo {
  readonly version: string | null
  readonly binarySha256: string
}

export type UpstreamTerminalNotifierProbe = () => Promise<UpstreamTerminalNotifierInfo | null>

export interface PageNotifierVerifyResult {
  readonly status: "up-to-date" | "missing" | "stale" | "corrupt"
  readonly sourceSha256: string | null
  readonly binarySha256: string | null
  readonly outputPath: string
  readonly manifestPath: string
  readonly detail: string
}

export interface PageNotifierBuildResult {
  readonly path: string
  readonly built: boolean
}

export interface SitePageNotifier {
  readonly verify: (options: {
    readonly checkoutDir: string
    readonly appPath?: string
    readonly manifestPath: string
    readonly probeUpstream?: UpstreamTerminalNotifierProbe
  }) => Promise<PageNotifierVerifyResult>
  readonly build: (options: {
    readonly checkoutDir: string
    readonly appPath?: string
    readonly force?: boolean
    readonly postSetupBanner?: boolean
    readonly probeUpstream?: UpstreamTerminalNotifierProbe
  }) => Promise<PageNotifierBuildResult>
}

const PAGE_NOTIFIER_MANIFEST_REL_PATH = ".local/page-notifier/manifest.json"

export const SUPPORTED_ARCHES = ["arm64", "x64", "ia32"] as const
export type SupportedArch = typeof SUPPORTED_ARCHES[number]

const SUPPORTED_ARCH_SET = new Set<string>(SUPPORTED_ARCHES)

export function resolveSupportedArch(arch: string = process.arch): SupportedArch {
  if (SUPPORTED_ARCH_SET.has(arch)) {
    return arch as SupportedArch
  }
  throw new Error(`Unsupported architecture ${JSON.stringify(arch)}. Supported architectures: ${SUPPORTED_ARCHES.join(", ")}.`)
}

export type NativeHelperId =
  | "machine-load"
  | "process-ownership"
  | "window-capture"
  | "page-notifier"

export type HostSurface = "desktop" | "headless"

export type NativeHelperStatus =
  | "up-to-date"
  | "missing"
  | "stale"
  | "corrupt"
  | "not-applicable"

export interface NativeHelperDefinition {
  readonly id: NativeHelperId
  readonly description: string
  readonly platforms: readonly SupportedPlatform[]
  readonly surfaces: readonly HostSurface[]
  readonly sourceFilesByPlatform: Readonly<Partial<Record<SupportedPlatform, readonly string[]>>>
  readonly requiredToolsByPlatform: Readonly<Partial<Record<SupportedPlatform, readonly string[]>>>
}

export interface ApplicableNativeHelper {
  readonly id: NativeHelperId
  readonly description: string
  readonly platforms: readonly SupportedPlatform[]
  readonly surfaces: readonly HostSurface[]
  readonly sourceFiles: readonly string[]
  readonly requiredTools: readonly string[]
}

export interface NativeHelperCheckEntry {
  readonly id: NativeHelperId
  readonly status: NativeHelperStatus
  readonly sourceSha256: string | null
  readonly binarySha256: string | null
  readonly outputPath: string | null
  readonly manifestPath: string | null
  readonly detail: string
}

export interface NativeHelperBuildEntry extends NativeHelperCheckEntry {
  readonly built: boolean
}

export interface NativeHelpersCheckResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly arch: SupportedArch
  readonly surface: HostSurface
  readonly checkoutDir: string
  readonly helpers: readonly NativeHelperCheckEntry[]
}

export interface NativeHelpersBuildResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly arch: SupportedArch
  readonly surface: HostSurface
  readonly checkoutDir: string
  readonly helpers: readonly NativeHelperBuildEntry[]
}

export interface NativeHelperBuildContext {
  readonly id: NativeHelperId
  readonly checkoutDir: string
  /** Root containing public `packages/` helper sources and caches (defaults to `checkoutDir`). */
  readonly toolkitDir?: string
  readonly platform: SupportedPlatform
  readonly arch: SupportedArch
  readonly surface: HostSurface
  readonly force: boolean
  readonly appPath?: string
  readonly probePageNotifierUpstream?: UpstreamTerminalNotifierProbe
  readonly pageNotifier?: SitePageNotifier
}

export type NativeHelperBuilderFn = (
  context: NativeHelperBuildContext,
) => Promise<{ readonly ok: true; readonly built: boolean; readonly outputPath: string } | { readonly ok: false; readonly reason: string }>

export interface CheckNativeHelpersOptions {
  readonly checkoutDir: string
  /** Root containing public `packages/` helper sources and caches (defaults to `checkoutDir`). */
  readonly toolkitDir?: string
  readonly platform?: SupportedPlatform
  readonly arch?: string
  readonly surface?: HostSurface
  readonly ids?: readonly NativeHelperId[]
  readonly appPath?: string
  readonly uid?: number
  readonly probePageNotifierUpstream?: UpstreamTerminalNotifierProbe
  readonly pageNotifier?: SitePageNotifier
}

export interface BuildNativeHelpersOptions extends CheckNativeHelpersOptions {
  readonly force?: boolean
  readonly builders?: Readonly<Partial<Record<NativeHelperId, NativeHelperBuilderFn>>>
}

const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_MANIFEST_BYTES = 16_384
const MAX_BINARY_BYTES = 32 * 1024 * 1024
const MODULE_FILE = fileURLToPath(import.meta.url)
const REPO_ROOT = isInsideNodeModules(MODULE_FILE) ? undefined : resolve(dirname(MODULE_FILE), "../..")

export const NATIVE_HELPERS: readonly NativeHelperDefinition[] = [
  {
    id: "machine-load",
    description: "macOS per-process physical footprint helper (darwin-footprint.c).",
    platforms: ["darwin"],
    surfaces: ["desktop", "headless"],
    sourceFilesByPlatform: {
      darwin: ["packages/machine-guard/darwin-footprint.c"],
    },
    requiredToolsByPlatform: {
      darwin: ["/usr/bin/xcode-select", "/usr/bin/cc"],
    },
  },
  {
    id: "process-ownership",
    description: "macOS KERN_PROCARGS2 session environment helper (darwin-procargs.c).",
    platforms: ["darwin"],
    surfaces: ["desktop", "headless"],
    sourceFilesByPlatform: {
      darwin: ["packages/machine-guard/darwin-procargs.c"],
    },
    requiredToolsByPlatform: {
      darwin: ["/usr/bin/xcode-select", "/usr/bin/cc"],
    },
  },
  {
    id: "window-capture",
    description: "Native offscreen window capture helper (ScreenCaptureKit on macOS, WGC on Windows).",
    platforms: ["darwin", "win32"],
    surfaces: ["desktop"],
    sourceFilesByPlatform: {
      darwin: ["packages/media/window-capture/darwin-window-capture.swift"],
      win32: ["packages/media/window-capture/win32-window-capture.cs"],
    },
    requiredToolsByPlatform: {
      darwin: ["/usr/bin/xcode-select", "/usr/bin/swiftc"],
      win32: ["dotnet"],
    },
  },
  {
    id: "page-notifier",
    description: "macOS Notification Center app bundle (site-provided).",
    platforms: ["darwin"],
    surfaces: ["desktop"],
    sourceFilesByPlatform: {
      darwin: [],
    },
    requiredToolsByPlatform: {
      darwin: ["brew", "ditto", "plutil", "codesign"],
    },
  },
] as const

export const NATIVE_HELPER_IDS: readonly NativeHelperId[] = NATIVE_HELPERS.map((entry) => entry.id)

const HELPER_BY_ID = new Map<string, NativeHelperDefinition>(NATIVE_HELPERS.map((entry) => [entry.id, entry]))

export function getNativeHelper(id: string): NativeHelperDefinition {
  const helper = HELPER_BY_ID.get(id)
  if (helper === undefined) {
    throw new Error(`Unknown native helper id ${JSON.stringify(id)}. Valid ids: ${NATIVE_HELPER_IDS.join(", ")}.`)
  }
  return helper
}

function resolveRequestedHelpers(requestedIds?: readonly NativeHelperId[]): readonly NativeHelperDefinition[] {
  if (requestedIds === undefined) return NATIVE_HELPERS
  const seen = new Set<NativeHelperId>()
  const list: NativeHelperDefinition[] = []
  for (const id of requestedIds) {
    const helper = getNativeHelper(id)
    if (!seen.has(helper.id)) {
      seen.add(helper.id)
      list.push(helper)
    }
  }
  return list
}

export function listApplicableHelpers(
  platform: SupportedPlatform,
  surface: HostSurface,
  requestedIds?: readonly NativeHelperId[],
): readonly ApplicableNativeHelper[] {
  const candidates = resolveRequestedHelpers(requestedIds)
  const applicable: ApplicableNativeHelper[] = []
  for (const helper of candidates) {
    if (!helper.platforms.includes(platform) || !helper.surfaces.includes(surface)) continue
    const sourceFiles = helper.sourceFilesByPlatform[platform]
    const requiredTools = helper.requiredToolsByPlatform[platform]
    if (sourceFiles === undefined || requiredTools === undefined) continue
    applicable.push({
      id: helper.id,
      description: helper.description,
      platforms: helper.platforms,
      surfaces: helper.surfaces,
      sourceFiles,
      requiredTools,
    })
  }
  return applicable
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function assertAbsolutePath(dir: string, label: string): void {
  if (dir === "" || /[\0\r\n]/.test(dir) || !isAbsolute(dir)) {
    throw new Error(`${label} must be an absolute path: ${JSON.stringify(dir)}`)
  }
}

function assertAbsoluteCheckoutDir(checkoutDir: string): void {
  assertAbsolutePath(checkoutDir, "checkoutDir")
}

function resolveHelperToolkitDir(checkoutDir: string, toolkitDir?: string): string {
  if (toolkitDir === undefined) return checkoutDir
  assertAbsolutePath(toolkitDir, "toolkitDir")
  return toolkitDir
}

function sameResolvedPath(a: string, b: string): boolean {
  const resolvedA = resolve(a)
  const resolvedB = resolve(b)
  if (resolvedA === resolvedB) return true
  try {
    return realpathSync(resolvedA) === realpathSync(resolvedB)
  } catch {
    return false
  }
}

interface CompiledHelperLayout {
  readonly sourcePath: string
  readonly cacheDir: string
  readonly prefix: string
  readonly ext: string
}

function compiledHelperLayout(
  id: Exclude<NativeHelperId, "page-notifier">,
  toolkitDir: string,
  platform: SupportedPlatform,
  arch: SupportedArch,
): CompiledHelperLayout {
  const safeArch = resolveSupportedArch(arch)
  if (id === "machine-load") {
    return {
      sourcePath: join(toolkitDir, "packages/machine-guard/darwin-footprint.c"),
      cacheDir: resolveHelperCacheDir("machine-load", join(toolkitDir, ".local/machine-load")),
      prefix: `darwin-footprint-${safeArch}-`,
      ext: "",
    }
  }
  if (id === "process-ownership") {
    return {
      sourcePath: join(toolkitDir, "packages/machine-guard/darwin-procargs.c"),
      cacheDir: resolveHelperCacheDir("process-ownership", join(toolkitDir, ".local/process-ownership")),
      prefix: `darwin-procargs-${safeArch}-`,
      ext: "",
    }
  }
  if (platform === "win32") {
    return {
      sourcePath: join(toolkitDir, "packages/media/window-capture/win32-window-capture.cs"),
      cacheDir: resolveHelperCacheDir("window-capture", join(toolkitDir, ".local/window-capture")),
      prefix: `win32-window-capture-${safeArch}-`,
      ext: ".exe",
    }
  }
  return {
    sourcePath: join(toolkitDir, "packages/media/window-capture/darwin-window-capture.swift"),
    cacheDir: resolveHelperCacheDir("window-capture", join(toolkitDir, ".local/window-capture")),
    prefix: `darwin-window-capture-${safeArch}-`,
    ext: "",
  }
}

interface CompiledHelperManifest {
  readonly version: 1
  readonly arch: string
  readonly sourceSha256: string
  readonly binarySha256: string
}

async function readFileWithoutSymlink(
  filePath: string,
  maxBytes: number,
  checkPosixPermissions: boolean,
  requireExecutable: boolean,
  expectedUid: number | undefined,
): Promise<{ ok: true; data: Buffer } | { ok: false; code: "ENOENT" | "INVALID"; reason: string }> {
  try {
    const linkStat = await lstat(filePath)
    if (linkStat.isSymbolicLink()) {
      return { ok: false, code: "INVALID", reason: `${filePath} is a symlink.` }
    }
    if (!linkStat.isFile() || linkStat.size > maxBytes) {
      return { ok: false, code: "INVALID", reason: `${filePath} is not a valid regular file.` }
    }

    const openFlags = process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const handle = await open(filePath, openFlags)
    try {
      const st = await handle.stat()
      if (!st.isFile() || st.size > maxBytes) {
        return { ok: false, code: "INVALID", reason: `${filePath} is not a valid regular file.` }
      }
      if (checkPosixPermissions) {
        if (expectedUid !== undefined && st.uid !== expectedUid) {
          return { ok: false, code: "INVALID", reason: `${filePath} has unexpected owner UID ${st.uid}.` }
        }
        if ((st.mode & 0o022) !== 0) {
          return { ok: false, code: "INVALID", reason: `${filePath} is group- or world-writable.` }
        }
        if (requireExecutable && (st.mode & 0o100) === 0) {
          return { ok: false, code: "INVALID", reason: `${filePath} is not executable.` }
        }
      }
      return { ok: true, data: await handle.readFile() }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return { ok: false, code: "ENOENT", reason: `${filePath} does not exist.` }
    }
    return { ok: false, code: "INVALID", reason: `${filePath} could not be read.` }
  }
}

async function hasOlderManifest(cacheDir: string, prefix: string, expectedManifestName: string): Promise<boolean> {
  try {
    const entries = await readdir(cacheDir)
    return entries.some((entry) => entry.startsWith(prefix) && entry.endsWith(".manifest.json") && entry !== expectedManifestName)
  } catch {
    return false
  }
}

async function runAuthoritativeVerifier(
  id: Exclude<NativeHelperId, "page-notifier">,
  toolkitDir: string,
  layout: CompiledHelperLayout,
  platform: SupportedPlatform,
  arch: SupportedArch,
  expectedUid: number | undefined,
): Promise<{ readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string } | undefined> {
  if (id === "machine-load") {
    if (platform === "darwin" && process.platform === "darwin" && arch === process.arch && REPO_ROOT !== undefined && sameResolvedPath(toolkitDir, REPO_ROOT)) {
      return verifyFootprintHelper(layout.cacheDir)
    }
    return undefined
  }
  if (id === "process-ownership") {
    if (platform === "darwin" && process.platform !== "win32") {
      return verifyDarwinHelper({ cacheDir: layout.cacheDir, sourcePath: layout.sourcePath, arch, uid: expectedUid })
    }
    return undefined
  }
  if (platform === "win32" || process.platform !== "win32") {
    const { verifyWindowCaptureHelper } = await import(
      /* workspace-dynamic: lazy-load effect-dependent window-capture helper */ "@opencode-kit/media/window-capture"
    )
    return verifyWindowCaptureHelper({ cacheDir: layout.cacheDir, sourcePath: layout.sourcePath, arch, platform, uid: expectedUid })
  }
  return undefined
}

async function classifyAuthoritativeFailure(
  id: Exclude<NativeHelperId, "page-notifier">,
  layout: CompiledHelperLayout,
  arch: SupportedArch,
  sourceSha256: string,
  binaryPath: string,
  manifestPath: string,
  reason: string,
): Promise<NativeHelperCheckEntry> {
  try {
    const dirStat = await lstat(layout.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        id,
        status: "corrupt",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: reason,
      }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        id,
        status: "missing",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: `Helper ${id} is not built (${layout.cacheDir} does not exist).`,
      }
    }
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: null,
      outputPath: binaryPath,
      manifestPath,
      detail: reason,
    }
  }

  try {
    const manifestStat = await lstat(manifestPath)
    if (!manifestStat.isSymbolicLink() && manifestStat.isFile() && manifestStat.size <= MAX_MANIFEST_BYTES) {
      const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as Partial<CompiledHelperManifest> | null
      if (
        parsed !== null &&
        typeof parsed === "object" &&
        parsed.version === 1 &&
        parsed.arch === arch &&
        typeof parsed.sourceSha256 === "string" &&
        SHA256_HEX.test(parsed.sourceSha256) &&
        parsed.sourceSha256 !== sourceSha256
      ) {
        return {
          id,
          status: "stale",
          sourceSha256,
          binarySha256: typeof parsed.binarySha256 === "string" && SHA256_HEX.test(parsed.binarySha256) ? parsed.binarySha256 : null,
          outputPath: binaryPath,
          manifestPath,
          detail: `Helper ${id} manifest sourceSha256 does not match current source.`,
        }
      }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      const older = await hasOlderManifest(layout.cacheDir, layout.prefix, basename(manifestPath))
      return {
        id,
        status: older ? "stale" : "missing",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: older
          ? `Helper ${id} build is stale for current source hash ${sourceSha256.slice(0, 12)}.`
          : `Helper ${id} is not built.`,
      }
    }
  }

  return {
    id,
    status: "corrupt",
    sourceSha256,
    binarySha256: null,
    outputPath: binaryPath,
    manifestPath,
    detail: reason,
  }
}

async function checkCompiledHelper(
  id: Exclude<NativeHelperId, "page-notifier">,
  toolkitDir: string,
  platform: SupportedPlatform,
  arch: SupportedArch,
  uid: number | undefined,
): Promise<NativeHelperCheckEntry> {
  const layout = compiledHelperLayout(id, toolkitDir, platform, arch)
  let sourceSha256: string
  try {
    sourceSha256 = sha256Hex(await readFile(layout.sourcePath))
  } catch {
    return {
      id,
      status: "corrupt",
      sourceSha256: null,
      binarySha256: null,
      outputPath: null,
      manifestPath: null,
      detail: `Helper source file could not be read: ${layout.sourcePath}`,
    }
  }

  const binaryName = `${layout.prefix}${sourceSha256.slice(0, 12)}${layout.ext}`
  const binaryPath = join(layout.cacheDir, binaryName)
  const manifestPath = `${binaryPath}.manifest.json`
  const checkPosixPermissions = platform !== "win32" && process.platform !== "win32"
  const expectedUid = uid !== undefined
    ? uid
    : (typeof process.getuid === "function" ? process.getuid() : undefined)

  // Delegate directly to the authoritative runtime verifier whenever the host and
  // helper library support the requested target, avoiding duplicated trust logic.
  const authoritative = await runAuthoritativeVerifier(id, toolkitDir, layout, platform, arch, expectedUid)
  if (authoritative !== undefined) {
    if (!authoritative.ok) {
      return classifyAuthoritativeFailure(id, layout, arch, sourceSha256, binaryPath, manifestPath, authoritative.reason)
    }
    const verifiedManifestPath = `${authoritative.path}.manifest.json`
    const manifestRead = await readFileWithoutSymlink(verifiedManifestPath, MAX_MANIFEST_BYTES, checkPosixPermissions, false, expectedUid)
    if (!manifestRead.ok) {
      return {
        id,
        status: "corrupt",
        sourceSha256,
        binarySha256: null,
        outputPath: authoritative.path,
        manifestPath: verifiedManifestPath,
        detail: `Helper ${id} manifest could not be read after verification: ${manifestRead.reason}`,
      }
    }
    let binarySha256: string | null = null
    try {
      const parsed = JSON.parse(manifestRead.data.toString("utf8")) as Partial<CompiledHelperManifest> | null
      if (parsed !== null && typeof parsed === "object" && typeof parsed.binarySha256 === "string" && SHA256_HEX.test(parsed.binarySha256)) {
        binarySha256 = parsed.binarySha256
      }
    } catch {
      binarySha256 = null
    }
    if (binarySha256 === null) {
      return {
        id,
        status: "corrupt",
        sourceSha256,
        binarySha256: null,
        outputPath: authoritative.path,
        manifestPath: verifiedManifestPath,
        detail: `Helper ${id} manifest is missing a valid binarySha256: ${verifiedManifestPath}`,
      }
    }
    return {
      id,
      status: "up-to-date",
      sourceSha256,
      binarySha256,
      outputPath: authoritative.path,
      manifestPath: verifiedManifestPath,
      detail: `Helper ${id} is up to date (${authoritative.path}).`,
    }
  }

  // Portable fallback when the runtime verifier cannot target this checkout/arch/platform
  // directly (for example, machine-load against a non-current checkout or cross-OS check).
  try {
    const dirStat = await lstat(layout.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        id,
        status: "corrupt",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: `Helper cache directory is a symlink or not a directory: ${layout.cacheDir}`,
      }
    }
    if (checkPosixPermissions && ((expectedUid !== undefined && dirStat.uid !== expectedUid) || (dirStat.mode & 0o022) !== 0)) {
      return {
        id,
        status: "corrupt",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: `Helper cache directory has unsafe ownership or permissions: ${layout.cacheDir}`,
      }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return {
        id,
        status: "missing",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: `Helper ${id} is not built (${layout.cacheDir} does not exist).`,
      }
    }
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: null,
      outputPath: binaryPath,
      manifestPath,
      detail: `Helper cache directory could not be inspected: ${layout.cacheDir}`,
    }
  }

  const manifestRead = await readFileWithoutSymlink(manifestPath, MAX_MANIFEST_BYTES, checkPosixPermissions, false, expectedUid)
  if (!manifestRead.ok) {
    if (manifestRead.code === "ENOENT") {
      const older = await hasOlderManifest(layout.cacheDir, layout.prefix, basename(manifestPath))
      return {
        id,
        status: older ? "stale" : "missing",
        sourceSha256,
        binarySha256: null,
        outputPath: binaryPath,
        manifestPath,
        detail: older
          ? `Helper ${id} build is stale for current source hash ${sourceSha256.slice(0, 12)}.`
          : `Helper ${id} is not built.`,
      }
    }
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: null,
      outputPath: binaryPath,
      manifestPath,
      detail: `Helper ${id} manifest is invalid: ${manifestRead.reason}`,
    }
  }

  let parsed: Partial<CompiledHelperManifest> | null
  try {
    parsed = JSON.parse(manifestRead.data.toString("utf8")) as Partial<CompiledHelperManifest> | null
  } catch {
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: null,
      outputPath: binaryPath,
      manifestPath,
      detail: `Helper ${id} manifest contains invalid JSON: ${manifestPath}`,
    }
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    parsed.version !== 1 ||
    parsed.arch !== arch ||
    typeof parsed.sourceSha256 !== "string" ||
    !SHA256_HEX.test(parsed.sourceSha256) ||
    typeof parsed.binarySha256 !== "string" ||
    !SHA256_HEX.test(parsed.binarySha256)
  ) {
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: null,
      outputPath: binaryPath,
      manifestPath,
      detail: `Helper ${id} manifest schema or arch does not match ${arch}.`,
    }
  }

  if (parsed.sourceSha256 !== sourceSha256) {
    return {
      id,
      status: "stale",
      sourceSha256,
      binarySha256: parsed.binarySha256,
      outputPath: binaryPath,
      manifestPath,
      detail: `Helper ${id} manifest sourceSha256 does not match current source.`,
    }
  }

  const binaryRead = await readFileWithoutSymlink(binaryPath, MAX_BINARY_BYTES, checkPosixPermissions, true, expectedUid)
  if (!binaryRead.ok || binaryRead.data.length === 0) {
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: null,
      outputPath: binaryPath,
      manifestPath,
      detail: binaryRead.ok
        ? `Helper ${id} binary is empty: ${binaryPath}`
        : `Helper ${id} binary failed verification: ${binaryRead.reason}`,
    }
  }

  const actualBinarySha256 = sha256Hex(binaryRead.data)
  if (actualBinarySha256 !== parsed.binarySha256) {
    return {
      id,
      status: "corrupt",
      sourceSha256,
      binarySha256: actualBinarySha256,
      outputPath: binaryPath,
      manifestPath,
      detail: `Helper ${id} binary SHA-256 does not match manifest.`,
    }
  }

  return {
    id,
    status: "up-to-date",
    sourceSha256,
    binarySha256: actualBinarySha256,
    outputPath: binaryPath,
    manifestPath,
    detail: `Helper ${id} is up to date (${binaryPath}).`,
  }
}

async function checkSingleHelper(
  helper: NativeHelperDefinition,
  checkoutDir: string,
  toolkitDir: string,
  platform: SupportedPlatform,
  arch: SupportedArch,
  surface: HostSurface,
  appPath: string | undefined,
  uid: number | undefined,
  probePageNotifierUpstream: UpstreamTerminalNotifierProbe | undefined,
  pageNotifier: SitePageNotifier | undefined,
  explicitlyRequested: boolean,
): Promise<NativeHelperCheckEntry> {
  if (!helper.platforms.includes(platform) || !helper.surfaces.includes(surface)) {
    return {
      id: helper.id,
      status: "not-applicable",
      sourceSha256: null,
      binarySha256: null,
      outputPath: null,
      manifestPath: null,
      detail: `Helper ${helper.id} is not applicable on ${platform}/${surface}.`,
    }
  }

  if (helper.id === "page-notifier") {
    if (pageNotifier === undefined) {
      if (explicitlyRequested) {
        throw new Error('Helper "page-notifier" requires site.pageNotifier, which is not configured.')
      }
      return {
        id: "page-notifier",
        status: "not-applicable",
        sourceSha256: null,
        binarySha256: null,
        outputPath: null,
        manifestPath: null,
        detail: "Helper page-notifier is not configured for this site.",
      }
    }
    const verified = await pageNotifier.verify({
      checkoutDir,
      appPath,
      manifestPath: join(checkoutDir, PAGE_NOTIFIER_MANIFEST_REL_PATH),
      probeUpstream: probePageNotifierUpstream,
    })
    return {
      id: "page-notifier",
      status: verified.status,
      sourceSha256: verified.sourceSha256,
      binarySha256: verified.binarySha256,
      outputPath: verified.outputPath,
      manifestPath: verified.manifestPath,
      detail: verified.detail,
    }
  }

  return checkCompiledHelper(helper.id, toolkitDir, platform, arch, uid)
}

export async function checkNativeHelpers(options: CheckNativeHelpersOptions): Promise<NativeHelpersCheckResult> {
  assertAbsoluteCheckoutDir(options.checkoutDir)
  const toolkitDir = resolveHelperToolkitDir(options.checkoutDir, options.toolkitDir)
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  const arch = resolveSupportedArch(options.arch)
  const surface: HostSurface = options.surface === undefined ? "desktop" : options.surface
  const requested = resolveRequestedHelpers(options.ids)
  const explicitlyRequested = options.ids !== undefined

  const helpers = await Promise.all(
    requested.map((helper) =>
      checkSingleHelper(
        helper,
        options.checkoutDir,
        toolkitDir,
        platform,
        arch,
        surface,
        options.appPath,
        options.uid,
        options.probePageNotifierUpstream,
        options.pageNotifier,
        explicitlyRequested,
      ),
    ),
  )
  const ok = helpers.every((entry) => entry.status === "up-to-date" || entry.status === "not-applicable")

  return {
    ok,
    platform,
    arch,
    surface,
    checkoutDir: options.checkoutDir,
    helpers,
  }
}

async function defaultBuildHelper(context: NativeHelperBuildContext): Promise<{ readonly ok: true; readonly built: boolean; readonly outputPath: string } | { readonly ok: false; readonly reason: string }> {
  const toolkitDir = resolveHelperToolkitDir(context.checkoutDir, context.toolkitDir)
  if (context.platform !== process.platform) {
    return {
      ok: false,
      reason: `Cannot build ${context.id} for platform ${context.platform} on host platform ${process.platform}.`,
    }
  }

  if (context.id === "machine-load") {
    if (REPO_ROOT === undefined || !sameResolvedPath(toolkitDir, REPO_ROOT)) {
      const origin = REPO_ROOT === undefined ? "installed package @opencode-kit/sync" : REPO_ROOT
      return {
        ok: false,
        reason: `Cannot build machine-load for toolkit ${toolkitDir} from ${origin} (darwin-footprint compiles only against the executing checkout's source).`,
      }
    }
    if (context.arch !== process.arch) {
      return {
        ok: false,
        reason: `Cannot build machine-load for arch ${context.arch} on host arch ${process.arch} (darwin-footprint compiles only for the executing host architecture).`,
      }
    }
    try {
      const result = await buildFootprintHelper({
        cacheDir: resolveHelperCacheDir("machine-load", join(toolkitDir, ".local/machine-load")),
        force: context.force,
      })
      return { ok: true, built: result.built, outputPath: result.path }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  if (context.id === "process-ownership") {
    if (context.arch !== process.arch) {
      return {
        ok: false,
        reason: `Cannot build process-ownership for arch ${context.arch} on host arch ${process.arch} (darwin-procargs compiles only for the executing host architecture).`,
      }
    }
    const result = await buildDarwinHelper({
      cacheDir: resolveHelperCacheDir("process-ownership", join(toolkitDir, ".local/process-ownership")),
      sourcePath: join(toolkitDir, "packages/machine-guard/darwin-procargs.c"),
      arch: context.arch,
      force: context.force,
    })
    if (result.path === undefined) return { ok: false, reason: result.reason }
    return { ok: true, built: result.built, outputPath: result.path }
  }

  if (context.id === "window-capture") {
    if (context.platform === "darwin" && context.arch !== "arm64" && context.arch !== "x64") {
      return {
        ok: false,
        reason: `Cannot build macOS window-capture helper for unsupported architecture ${context.arch}.`,
      }
    }
    const sourceRel = context.platform === "win32"
      ? "packages/media/window-capture/win32-window-capture.cs"
      : "packages/media/window-capture/darwin-window-capture.swift"
    const { buildWindowCaptureHelper } = await import(
      /* workspace-dynamic: lazy-load effect-dependent window-capture helper */ "@opencode-kit/media/window-capture"
    )
    const result = await buildWindowCaptureHelper({
      cacheDir: resolveHelperCacheDir("window-capture", join(toolkitDir, ".local/window-capture")),
      sourcePath: join(toolkitDir, sourceRel),
      arch: context.arch,
      platform: context.platform,
      force: context.force,
    })
    if (result.path === undefined) return { ok: false, reason: result.reason }
    return { ok: true, built: result.built, outputPath: result.path }
  }

  if (context.pageNotifier === undefined) {
    return { ok: false, reason: 'Helper "page-notifier" requires site.pageNotifier, which is not configured.' }
  }
  try {
    const result = await context.pageNotifier.build({
      checkoutDir: context.checkoutDir,
      appPath: context.appPath,
      force: context.force,
      postSetupBanner: false,
      probeUpstream: context.probePageNotifierUpstream,
    })
    return { ok: true, built: result.built, outputPath: result.path }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

export async function buildNativeHelpers(options: BuildNativeHelpersOptions): Promise<NativeHelpersBuildResult> {
  assertAbsoluteCheckoutDir(options.checkoutDir)
  const toolkitDir = resolveHelperToolkitDir(options.checkoutDir, options.toolkitDir)
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  const arch = resolveSupportedArch(options.arch)
  const surface: HostSurface = options.surface === undefined ? "desktop" : options.surface
  const force = options.force === true
  const requested = resolveRequestedHelpers(options.ids)
  const explicitlyRequested = options.ids !== undefined

  const initialCheck = await checkNativeHelpers({
    checkoutDir: options.checkoutDir,
    ...(options.toolkitDir !== undefined ? { toolkitDir } : {}),
    platform,
    arch,
    surface,
    ...(options.ids !== undefined ? { ids: requested.map((h) => h.id) } : {}),
    appPath: options.appPath,
    uid: options.uid,
    probePageNotifierUpstream: options.probePageNotifierUpstream,
    pageNotifier: options.pageNotifier,
  })

  const results: NativeHelperBuildEntry[] = []
  let ok = true

  for (let i = 0; i < requested.length; i += 1) {
    const helper = requested[i]
    const current = initialCheck.helpers[i]

    if (current.status === "not-applicable") {
      results.push({ ...current, built: false })
      continue
    }

    if (current.status === "up-to-date" && !force) {
      results.push({ ...current, built: false })
      continue
    }

    const customBuilder = options.builders?.[helper.id]
    const builder = customBuilder === undefined ? defaultBuildHelper : customBuilder
    const buildResult = await builder({
      id: helper.id,
      checkoutDir: options.checkoutDir,
      ...(options.toolkitDir !== undefined ? { toolkitDir } : {}),
      platform,
      arch,
      surface,
      force,
      appPath: options.appPath,
      probePageNotifierUpstream: options.probePageNotifierUpstream,
      pageNotifier: options.pageNotifier,
    })

    if (!buildResult.ok) {
      ok = false
      results.push({
        ...current,
        built: false,
        detail: `Build failed for ${helper.id}: ${buildResult.reason}`,
      })
      continue
    }

    const postCheck = await checkSingleHelper(
      helper,
      options.checkoutDir,
      toolkitDir,
      platform,
      arch,
      surface,
      options.appPath,
      options.uid,
      options.probePageNotifierUpstream,
      options.pageNotifier,
      explicitlyRequested,
    )
    if (postCheck.status !== "up-to-date") {
      ok = false
      results.push({
        ...postCheck,
        built: buildResult.built,
        detail: `Post-build verification failed for ${helper.id}: ${postCheck.detail}`,
      })
      continue
    }

    results.push({
      ...postCheck,
      built: buildResult.built,
    })
  }

  return {
    ok,
    platform,
    arch,
    surface,
    checkoutDir: options.checkoutDir,
    helpers: results,
  }
}

const NATIVE_HELPERS_USAGE = [
  "Usage: native-helpers.ts <--list | --check | --build> [options]",
  "",
  "Options:",
  `  --only <ids>           Comma-separated helper IDs (${NATIVE_HELPER_IDS.join(", ")})`,
  "  --force                Rebuild even when already up to date (--build only)",
  "  --surface <kind>       Host surface: desktop or headless (default: desktop)",
  "  --platform <os>        Override platform (darwin, linux, win32)",
  `  --arch <arch>          Override CPU architecture (${SUPPORTED_ARCHES.join(", ")}; default: process.arch)`,
  "  --checkout-dir <dir>   Checkout root directory (default: repository root)",
  "  --json                 Print machine-readable JSON result",
  "  --help                 Show this help message",
].join("\n")

type NativeHelpersAction = "list" | "check" | "build"

export interface ParsedNativeHelpersArgs {
  readonly action: NativeHelpersAction
  readonly ids: readonly NativeHelperId[] | undefined
  readonly force: boolean
  readonly surface: HostSurface
  readonly platform: SupportedPlatform
  readonly arch: SupportedArch
  readonly checkoutDir: string
  readonly json: boolean
}

function takeNativeHelpersValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = argv[index]
  const eq = arg.indexOf("=")
  if (eq !== -1) {
    const value = arg.slice(eq + 1)
    if (value === "") throw new Error(`${flag} requires a value.`)
    return { value, nextIndex: index }
  }
  const value = argv[index + 1]
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error(`${flag} requires a value.`)
  }
  return { value, nextIndex: index + 1 }
}

export function parseNativeHelpersArgs(
  argv: readonly string[],
  defaults: { checkoutDir: string; platform: SupportedPlatform; arch: string },
): ParsedNativeHelpersArgs | "help" {
  let action: NativeHelpersAction | undefined
  let ids: NativeHelperId[] | undefined
  let force = false
  let surface: HostSurface = "desktop"
  let platform = defaults.platform
  let arch: SupportedArch = resolveSupportedArch(defaults.arch)
  let checkoutDir = defaults.checkoutDir
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") return "help"
    if (arg === "--list" || arg === "--check" || arg === "--build") {
      const chosen: NativeHelpersAction = arg === "--list" ? "list" : arg === "--check" ? "check" : "build"
      if (action !== undefined && action !== chosen) {
        throw new Error("Specify only one of --list, --check, or --build.")
      }
      action = chosen
      continue
    }
    if (arg === "--force") {
      force = true
      continue
    }
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--only" || arg.startsWith("--only=")) {
      const taken = takeNativeHelpersValue(argv, i, "--only")
      i = taken.nextIndex
      const parsed = taken.value.split(",").map((part) => part.trim()).filter((part) => part !== "")
      if (parsed.length === 0) throw new Error("--only requires at least one helper ID.")
      ids = parsed.map((id) => getNativeHelper(id).id)
      continue
    }
    if (arg === "--surface" || arg.startsWith("--surface=")) {
      const taken = takeNativeHelpersValue(argv, i, "--surface")
      i = taken.nextIndex
      if (taken.value !== "desktop" && taken.value !== "headless") {
        throw new Error(`Invalid --surface ${JSON.stringify(taken.value)}. Expected desktop or headless.`)
      }
      surface = taken.value
      continue
    }
    if (arg === "--platform" || arg.startsWith("--platform=")) {
      const taken = takeNativeHelpersValue(argv, i, "--platform")
      i = taken.nextIndex
      platform = resolveSupportedPlatform(taken.value as NodeJS.Platform)
      continue
    }
    if (arg === "--arch" || arg.startsWith("--arch=")) {
      const taken = takeNativeHelpersValue(argv, i, "--arch")
      i = taken.nextIndex
      arch = resolveSupportedArch(taken.value)
      continue
    }
    if (arg === "--checkout-dir" || arg.startsWith("--checkout-dir=")) {
      const taken = takeNativeHelpersValue(argv, i, "--checkout-dir")
      i = taken.nextIndex
      checkoutDir = taken.value
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }

  if (action === undefined) {
    throw new Error("Missing action: specify one of --list, --check, or --build.")
  }
  if (force && action !== "build") {
    throw new Error("--force is only valid with --build.")
  }

  return { action, ids, force, surface, platform, arch, checkoutDir, json }
}

export async function runNativeHelpersCli(
  argv: readonly string[],
  defaultCheckoutDir: string,
  options: { readonly pageNotifier?: SitePageNotifier; readonly toolkitDir?: string } = {},
): Promise<number> {
  let parsed: ParsedNativeHelpersArgs | "help"
  try {
    parsed = parseNativeHelpersArgs(argv, {
      checkoutDir: defaultCheckoutDir,
      platform: resolveSupportedPlatform(),
      arch: process.arch,
    })
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${NATIVE_HELPERS_USAGE}`)
    return 2
  }

  if (parsed === "help") {
    console.log(NATIVE_HELPERS_USAGE)
    return 0
  }

  if (parsed.action === "list") {
    const applicable = listApplicableHelpers(parsed.platform, parsed.surface, parsed.ids)
    if (parsed.json) {
      console.log(JSON.stringify({ platform: parsed.platform, surface: parsed.surface, helpers: applicable }, null, 2))
    } else if (applicable.length === 0) {
      console.log(`No native helpers apply on ${parsed.platform}/${parsed.surface}.`)
    } else {
      for (const helper of applicable) {
        console.log(`${helper.id}: ${helper.description} (tools: ${helper.requiredTools.join(", ")})`)
      }
    }
    return 0
  }

  if (parsed.action === "check") {
    const result = await checkNativeHelpers({
      checkoutDir: parsed.checkoutDir,
      ...(options.toolkitDir !== undefined ? { toolkitDir: options.toolkitDir } : {}),
      platform: parsed.platform,
      arch: parsed.arch,
      surface: parsed.surface,
      ids: parsed.ids,
      pageNotifier: options.pageNotifier,
    })
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      for (const helper of result.helpers) {
        console.log(`[${helper.status}] ${helper.id}: ${helper.detail}`)
      }
    }
    return result.ok ? 0 : 1
  }

  const result = await buildNativeHelpers({
    checkoutDir: parsed.checkoutDir,
    ...(options.toolkitDir !== undefined ? { toolkitDir: options.toolkitDir } : {}),
    platform: parsed.platform,
    arch: parsed.arch,
    surface: parsed.surface,
    ids: parsed.ids,
    force: parsed.force,
    pageNotifier: options.pageNotifier,
  })
  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const helper of result.helpers) {
      const verb = helper.built ? "built" : helper.status
      console.log(`[${verb}] ${helper.id}: ${helper.detail}`)
    }
  }
  return result.ok ? 0 : 1
}
