// Generalized local window/offscreen capture library and OpenCode V2 plugin.
// On macOS, uses a prebuilt, integrity-verified ScreenCaptureKit helper; on
// Windows, uses a prebuilt, integrity-verified Windows Graphics Capture +
// Media Foundation helper. Lists and records individual windows (including
// occluded/background windows without bringing them to front or stealing focus)
// into standard .mp4 files.
// Decoupled from visual_diff and media_prep, which analyze recordings from any
// source cross-platform.

import type { Plugin } from "@opencode/plugin"
import { resolveHelperCacheDir } from "@opencode-kit/core/runtime"
import { Schema } from "effect"
import { execFile, spawn } from "node:child_process"
import { createHash, randomBytes, randomUUID } from "node:crypto"
import { chmod, constants, copyFile, lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export const toolName = "window_capture"
export const ACTIONS = ["list", "record"] as const
export type WindowCaptureAction = typeof ACTIONS[number]

export const MIN_DURATION_SECONDS = 0.5
export const DEFAULT_DURATION_SECONDS = 5
export const DEFAULT_MAX_DURATION_SECONDS = 60
export const MAX_ALLOWED_DURATION_SECONDS = 3600

export const MIN_FPS = 1
export const DEFAULT_FPS = 60
export const DEFAULT_MAX_FPS = 60
export const MAX_ALLOWED_FPS = 120

export const DARWIN_HELPER_SOURCE = fileURLToPath(new URL("./darwin-window-capture.swift", import.meta.url))
export const WIN32_HELPER_SOURCE = fileURLToPath(new URL("./win32-window-capture.cs", import.meta.url))
export const DARWIN_HELPER_CACHE_DIR = resolveHelperCacheDir(
  "window-capture",
  fileURLToPath(new URL("../../../.local/window-capture", import.meta.url)),
)
export const HELPER_CACHE_DIR = DARWIN_HELPER_CACHE_DIR

export const SCREEN_RECORDING_SETTINGS_PATH = "System Settings > Privacy & Security > Screen & System Audio Recording"

export const UNVERIFIED_MACOS_REASON =
  "macOS window-capture helper is not built or failed verification (install Xcode Command Line Tools and build the helper with `buildWindowCaptureHelper()`)."

export const UNVERIFIED_WIN32_REASON =
  "Windows window-capture helper is not built or failed verification (install the .NET SDK and build the helper with `buildWindowCaptureHelper()`)."

const MB = 1024 * 1024
const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_MANIFEST_BYTES = 16_384
const MAX_BINARY_BYTES = 32 * MB
const MAX_HELPER_OUTPUT_BYTES = 8 * MB
const XCODE_SELECT_TIMEOUT_MS = 5_000
const DOTNET_VERSION_TIMEOUT_MS = 10_000
const BUILD_TIMEOUT_MS = 120_000
const LIST_TIMEOUT_MS = 15_000
const PERMISSION_TIMEOUT_MS = 10_000
const RECORD_TIMEOUT_OVERHEAD_MS = 30_000
export const DEFAULT_KILL_GRACE_MS = 2_000

export type WindowCaptureErrorCode =
  | "UNSUPPORTED_PLATFORM"
  | "HELPER_UNVERIFIED"
  | "PERMISSION_DENIED"
  | "INVALID_ARGUMENT"
  | "WINDOW_NOT_FOUND"
  | "AMBIGUOUS_WINDOW"
  | "CAPTURE_FAILED"

export class WindowCaptureError extends Error {
  readonly code: WindowCaptureErrorCode

  constructor(code: WindowCaptureErrorCode, message: string) {
    super(message)
    this.name = "WindowCaptureError"
    this.code = code
  }
}

type WindowCaptureManifest = {
  version: 1
  arch: string
  sourceSha256: string
  binarySha256: string
}

export type DarwinWindowCaptureHelperOptions = {
  cacheDir?: string
  sourcePath?: string
  arch?: string
  uid?: number
}

export type Win32WindowCaptureHelperOptions = {
  cacheDir?: string
  sourcePath?: string
  arch?: string
}

export type VerifyDarwinWindowCaptureHelperResult =
  | { ok: true; path: string }
  | { ok: false; reason: string }

export type VerifyWindowCaptureHelperResult = VerifyDarwinWindowCaptureHelperResult

export type BuildDarwinWindowCaptureHelperResult =
  | { path: string; built: boolean }
  | { path: undefined; reason: string }

export type BuildWindowCaptureHelperResult = BuildDarwinWindowCaptureHelperResult

export type WindowCaptureOptions = {
  outputDir: string
  maxDurationSeconds: number
  maxFps: number
  helperCacheDir: string
}

export type CapturedWindowInfo = {
  windowID: number
  ownerName: string
  ownerPID: number
  title: string
  width: number
  height: number
  x: number
  y: number
  onScreen: boolean
  isActive: boolean
}

export type WindowCaptureSummary = {
  windowID: number
  ownerName: string
  title: string
  output: string
  width: number
  height: number
  fps: number
  requestedDuration: number
  actualDuration: number
  framesWritten: number
  bytes: number
}

export type WindowCaptureRequest = {
  readonly action: WindowCaptureAction
  readonly app?: string
  readonly title?: string
  readonly windowId?: number
  readonly duration?: number
  readonly fps?: number
  readonly scale?: number
  readonly showsCursor?: boolean
}

export type HelperExecResult = {
  stdout: string
  stderr: string
}

export type HelperExecError = Error & {
  code?: string | number | null
  stdout?: string
  stderr?: string
}

export type HelperExecFn = (
  binary: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number; killGraceMs?: number },
) => Promise<HelperExecResult>

export type WindowCaptureDeps = {
  platform?: NodeJS.Platform
  exec?: HelperExecFn
  verifyHelper?: (options?: DarwinWindowCaptureHelperOptions) => Promise<VerifyDarwinWindowCaptureHelperResult>
  randomId?: () => string
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

async function darwinHelperArtifacts(options: DarwinWindowCaptureHelperOptions = {}) {
  const sourcePath = options.sourcePath === undefined ? DARWIN_HELPER_SOURCE : options.sourcePath
  const cacheDir = options.cacheDir === undefined ? DARWIN_HELPER_CACHE_DIR : options.cacheDir
  const arch = options.arch === undefined ? process.arch : options.arch
  const source = await readFile(sourcePath)
  const sourceSha256 = sha256Hex(source)
  const binaryPath = join(cacheDir, `darwin-window-capture-${arch}-${sourceSha256.slice(0, 12)}`)
  const manifestPath = `${binaryPath}.manifest.json`
  return { sourcePath, cacheDir, arch, sourceSha256, binaryPath, manifestPath }
}

/** Verifies the prebuilt macOS ScreenCaptureKit helper and its manifest before
 * use: rejects missing artifacts, symlinks (via `lstat` and `O_NOFOLLOW`),
 * unexpected ownership or group/world write permissions on the cache directory
 * and its parent (such as `.local/`), source hash mismatch, and binary hash
 * mismatch. Never compiles at runtime.
 *
 * Trust boundary: Node.js spawns subprocesses by pathname (`execve`) rather than
 * by open file descriptor (`fexecve`). Checking parent and cache directory
 * ownership/permissions prevents other local users and accidental/stale/symlinked
 * artifacts from being executed, while assuming the current OS user's own
 * account (which already shares this process's UID and privileges) is not
 * concurrently replacing files between verification and `spawn`. */
export async function verifyDarwinWindowCaptureHelper(
  options: DarwinWindowCaptureHelperOptions = {},
): Promise<VerifyDarwinWindowCaptureHelperResult> {
  const expectedUid = options.uid !== undefined
    ? options.uid
    : (typeof process.getuid === "function" ? process.getuid() : undefined)

  let artifacts: Awaited<ReturnType<typeof darwinHelperArtifacts>>
  try {
    artifacts = await darwinHelperArtifacts(options)
  } catch {
    return { ok: false, reason: "macOS helper source file darwin-window-capture.swift could not be read." }
  }

  const parentDir = dirname(artifacts.cacheDir)
  if (parentDir !== artifacts.cacheDir) {
    try {
      const parentStat = await lstat(parentDir)
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return {
          ok: false,
          reason: "macOS window-capture helper parent directory is a symlink or not a directory (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      const isLocalParent = basename(parentDir) === ".local"
      const ownedByUser = expectedUid === undefined || parentStat.uid === expectedUid
      const groupOrWorldWritable = (parentStat.mode & 0o022) !== 0
      const rootStickySafe = !isLocalParent && parentStat.uid === 0 && (!groupOrWorldWritable || (parentStat.mode & 0o1000) !== 0)
      if (!((ownedByUser && !groupOrWorldWritable) || rootStickySafe)) {
        return {
          ok: false,
          reason: "macOS window-capture helper parent directory has unsafe ownership or permissions (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
      return {
        ok: false,
        reason: "macOS window-capture helper parent directory could not be inspected (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
  }

  try {
    const dirStat = await lstat(artifacts.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        ok: false,
        reason: "macOS window-capture helper directory is a symlink or not a directory (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
    if ((expectedUid !== undefined && dirStat.uid !== expectedUid) || (dirStat.mode & 0o022) !== 0) {
      return {
        ok: false,
        reason: "macOS window-capture helper directory has unsafe ownership or permissions (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    return {
      ok: false,
      reason: "macOS window-capture helper directory could not be inspected (build the helper with `buildWindowCaptureHelper()`).",
    }
  }

  let manifest: WindowCaptureManifest
  try {
    const handle = await open(artifacts.manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const fileStat = await handle.stat()
      if (!fileStat.isFile() || fileStat.size > MAX_MANIFEST_BYTES) {
        return {
          ok: false,
          reason: "macOS window-capture helper manifest is invalid (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      if ((expectedUid !== undefined && fileStat.uid !== expectedUid) || (fileStat.mode & 0o022) !== 0) {
        return {
          ok: false,
          reason: "macOS window-capture helper manifest has unsafe ownership or permissions (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      const parsed = JSON.parse(await handle.readFile({ encoding: "utf8" })) as Partial<WindowCaptureManifest> | null
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        parsed.arch !== artifacts.arch ||
        parsed.sourceSha256 !== artifacts.sourceSha256 ||
        typeof parsed.binarySha256 !== "string" ||
        !SHA256_HEX.test(parsed.binarySha256)
      ) {
        return {
          ok: false,
          reason: "macOS window-capture helper manifest does not match the current source (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      manifest = parsed as WindowCaptureManifest
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "macOS window-capture helper manifest is a symlink; refusing to use it (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
    return {
      ok: false,
      reason: "macOS window-capture helper manifest could not be verified (build the helper with `buildWindowCaptureHelper()`).",
    }
  }

  try {
    const handle = await open(artifacts.binaryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const fileStat = await handle.stat()
      if (!fileStat.isFile() || fileStat.size > MAX_BINARY_BYTES) {
        return {
          ok: false,
          reason: "macOS window-capture helper is not a valid regular file (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      if ((expectedUid !== undefined && fileStat.uid !== expectedUid) || (fileStat.mode & 0o022) !== 0 || (fileStat.mode & 0o100) === 0) {
        return {
          ok: false,
          reason: "macOS window-capture helper has unsafe ownership or permissions (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      const actualBinarySha256 = sha256Hex(await handle.readFile())
      if (actualBinarySha256 !== manifest.binarySha256) {
        return {
          ok: false,
          reason: "macOS window-capture helper failed integrity verification (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "macOS window-capture helper binary is a symlink; refusing to execute it (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
    return {
      ok: false,
      reason: "macOS window-capture helper binary could not be verified (build the helper with `buildWindowCaptureHelper()`).",
    }
  }

  // Return the verified pathname for spawn(); see the pathname-execution trust
  // boundary documented on verifyDarwinWindowCaptureHelper above.
  return { ok: true, path: artifacts.binaryPath }
}

/** Compiles the macOS ScreenCaptureKit helper and writes its integrity manifest
 * into `.local/window-capture/` when Xcode Command Line Tools are installed.
 * Checks `/usr/bin/xcode-select -p` first so macOS never shows the interactive
 * CLT installation dialog when absent. */
export async function buildDarwinWindowCaptureHelper(
  options: DarwinWindowCaptureHelperOptions & { force?: boolean } = {},
): Promise<BuildDarwinWindowCaptureHelperResult> {
  if (process.platform !== "darwin") {
    return { path: undefined, reason: `macOS window-capture helper is not used on ${process.platform}.` }
  }
  const expectedUid = options.uid !== undefined
    ? options.uid
    : (typeof process.getuid === "function" ? process.getuid() : undefined)

  let artifacts: Awaited<ReturnType<typeof darwinHelperArtifacts>>
  try {
    artifacts = await darwinHelperArtifacts(options)
  } catch {
    return { path: undefined, reason: "Helper source file darwin-window-capture.swift could not be read." }
  }
  if (!options.force) {
    const verified = await verifyDarwinWindowCaptureHelper(options)
    if (verified.ok) return { path: verified.path, built: false }
  }
  try {
    await execFileAsync("/usr/bin/xcode-select", ["-p"], { timeout: XCODE_SELECT_TIMEOUT_MS, encoding: "utf8" })
  } catch {
    return { path: undefined, reason: "Xcode Command Line Tools are not installed (/usr/bin/xcode-select -p failed)." }
  }

  await mkdir(artifacts.cacheDir, { recursive: true, mode: 0o700 })
  const parentDir = dirname(artifacts.cacheDir)
  if (parentDir !== artifacts.cacheDir && basename(parentDir) === ".local") {
    try {
      const parentStat = await lstat(parentDir)
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return { path: undefined, reason: `Helper parent path ${parentDir} is not a regular directory.` }
      }
      if (expectedUid !== undefined && parentStat.uid !== expectedUid) {
        return { path: undefined, reason: `Helper parent directory ${parentDir} is not owned by the current user.` }
      }
      if ((parentStat.mode & 0o022) !== 0) await chmod(parentDir, 0o700)
    } catch {
      return { path: undefined, reason: `Helper parent directory ${parentDir} could not be prepared.` }
    }
  }
  try {
    const dirStat = await lstat(artifacts.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { path: undefined, reason: `Helper cache path ${artifacts.cacheDir} is not a regular directory.` }
    }
    if (expectedUid !== undefined && dirStat.uid !== expectedUid) {
      return { path: undefined, reason: `Helper cache directory ${artifacts.cacheDir} is not owned by the current user.` }
    }
    if ((dirStat.mode & 0o022) !== 0) await chmod(artifacts.cacheDir, 0o700)
  } catch {
    return { path: undefined, reason: `Helper cache directory ${artifacts.cacheDir} could not be prepared.` }
  }

  const suffix = `${process.pid}.${randomBytes(4).toString("hex")}`
  const tmpBinary = `${artifacts.binaryPath}.tmp.${suffix}`
  const tmpManifest = `${artifacts.manifestPath}.tmp.${suffix}`
  const swiftArch = artifacts.arch === "x64" ? "x86_64" : artifacts.arch
  const targetTriple = `${swiftArch}-apple-macosx14.0`
  try {
    await execFileAsync(
      "/usr/bin/swiftc",
      [
        "-O",
        "-parse-as-library",
        "-target", targetTriple,
        "-framework", "ScreenCaptureKit",
        "-framework", "AVFoundation",
        "-framework", "CoreMedia",
        "-framework", "CoreGraphics",
        "-framework", "CoreVideo",
        "-o", tmpBinary,
        artifacts.sourcePath,
      ],
      { timeout: BUILD_TIMEOUT_MS, encoding: "utf8", maxBuffer: MAX_HELPER_OUTPUT_BYTES },
    )
    await chmod(tmpBinary, 0o700)
    const binarySha256 = sha256Hex(await readFile(tmpBinary))
    const manifest: WindowCaptureManifest = {
      version: 1,
      arch: artifacts.arch,
      sourceSha256: artifacts.sourceSha256,
      binarySha256,
    }
    await writeFile(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmpManifest, 0o600)
    await rename(tmpBinary, artifacts.binaryPath)
    await rename(tmpManifest, artifacts.manifestPath)
    return { path: artifacts.binaryPath, built: true }
  } catch (error) {
    await rm(tmpBinary, { force: true }).catch(() => {})
    await rm(tmpManifest, { force: true }).catch(() => {})
    const stderr = typeof error === "object" && error !== null && "stderr" in error && typeof (error as { stderr?: unknown }).stderr === "string"
      ? (error as { stderr: string }).stderr.trim()
      : ""
    const detail = stderr === "" ? "" : `: ${stderr.slice(-800)}`
    return { path: undefined, reason: `Compiling darwin-window-capture.swift with /usr/bin/swiftc failed${detail}` }
  }
}

async function win32HelperArtifacts(options: Win32WindowCaptureHelperOptions = {}) {
  const sourcePath = options.sourcePath === undefined ? WIN32_HELPER_SOURCE : options.sourcePath
  const cacheDir = options.cacheDir === undefined ? HELPER_CACHE_DIR : options.cacheDir
  const arch = options.arch === undefined ? process.arch : options.arch
  const source = await readFile(sourcePath)
  const sourceSha256 = sha256Hex(source)
  const binaryPath = join(cacheDir, `win32-window-capture-${arch}-${sourceSha256.slice(0, 12)}.exe`)
  const manifestPath = `${binaryPath}.manifest.json`
  return { sourcePath, source, cacheDir, arch, sourceSha256, binaryPath, manifestPath }
}

function win32RuntimeIdentifier(arch: string): string | undefined {
  if (arch === "x64") return "win-x64"
  if (arch === "arm64") return "win-arm64"
  if (arch === "ia32") return "win-x86"
  return undefined
}

/** Verifies the prebuilt Windows Graphics Capture helper and its manifest before
 * use: rejects missing artifacts, symlinks/junctions (via `lstat` and post-open
 * inode consistency where available), oversized or empty files, source hash
 * mismatch, and binary hash mismatch. Never compiles at runtime.
 *
 * Trust boundary: Windows lacks POSIX UID/mode bits, and this check does not
 * inspect Windows NTFS ACLs. Rejecting symlinks/junctions on parent, cache,
 * manifest, and binary paths and checking SHA-256 integrity protects against
 * accidental, stale, or redirected artifacts, while `.local/window-capture/`
 * relies on living inside a private user-owned directory and assumes another
 * process under the same account is not concurrently swapping files between
 * verification and `spawn`. */
export async function verifyWin32WindowCaptureHelper(
  options: Win32WindowCaptureHelperOptions = {},
): Promise<VerifyWindowCaptureHelperResult> {
  let artifacts: Awaited<ReturnType<typeof win32HelperArtifacts>>
  try {
    artifacts = await win32HelperArtifacts(options)
  } catch {
    return { ok: false, reason: "Windows helper source file win32-window-capture.cs could not be read." }
  }

  const parentDir = dirname(artifacts.cacheDir)
  if (parentDir !== artifacts.cacheDir) {
    try {
      const parentStat = await lstat(parentDir)
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return {
          ok: false,
          reason: "Windows window-capture helper parent directory is a symlink or not a directory (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_WIN32_REASON }
      return {
        ok: false,
        reason: "Windows window-capture helper parent directory could not be inspected (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
  }

  try {
    const dirStat = await lstat(artifacts.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        ok: false,
        reason: "Windows window-capture helper directory is a symlink or not a directory (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_WIN32_REASON }
    return {
      ok: false,
      reason: "Windows window-capture helper directory could not be inspected (build the helper with `buildWindowCaptureHelper()`).",
    }
  }

  let manifest: WindowCaptureManifest
  try {
    const manifestLinkStat = await lstat(artifacts.manifestPath)
    if (manifestLinkStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "Windows window-capture helper manifest is a symlink; refusing to use it (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
    if (!manifestLinkStat.isFile() || manifestLinkStat.size > MAX_MANIFEST_BYTES) {
      return {
        ok: false,
        reason: "Windows window-capture helper manifest is invalid (build the helper with `buildWindowCaptureHelper()`).",
      }
    }

    const handle = await open(artifacts.manifestPath, constants.O_RDONLY)
    try {
      const fileStat = await handle.stat()
      if (
        !fileStat.isFile() ||
        fileStat.size > MAX_MANIFEST_BYTES ||
        (manifestLinkStat.ino !== 0 && fileStat.ino !== 0 && (fileStat.ino !== manifestLinkStat.ino || fileStat.dev !== manifestLinkStat.dev))
      ) {
        return {
          ok: false,
          reason: "Windows window-capture helper manifest is invalid (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      const parsed = JSON.parse(await handle.readFile({ encoding: "utf8" })) as Partial<WindowCaptureManifest> | null
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        parsed.arch !== artifacts.arch ||
        parsed.sourceSha256 !== artifacts.sourceSha256 ||
        typeof parsed.binarySha256 !== "string" ||
        !SHA256_HEX.test(parsed.binarySha256)
      ) {
        return {
          ok: false,
          reason: "Windows window-capture helper manifest does not match the current source (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      manifest = parsed as WindowCaptureManifest
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_WIN32_REASON }
    return {
      ok: false,
      reason: "Windows window-capture helper manifest could not be verified (build the helper with `buildWindowCaptureHelper()`).",
    }
  }

  try {
    const binaryLinkStat = await lstat(artifacts.binaryPath)
    if (binaryLinkStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "Windows window-capture helper binary is a symlink; refusing to execute it (build the helper with `buildWindowCaptureHelper()`).",
      }
    }
    if (!binaryLinkStat.isFile() || binaryLinkStat.size <= 0 || binaryLinkStat.size > MAX_BINARY_BYTES) {
      return {
        ok: false,
        reason: "Windows window-capture helper is not a valid regular file (build the helper with `buildWindowCaptureHelper()`).",
      }
    }

    const handle = await open(artifacts.binaryPath, constants.O_RDONLY)
    try {
      const fileStat = await handle.stat()
      if (
        !fileStat.isFile() ||
        fileStat.size <= 0 ||
        fileStat.size > MAX_BINARY_BYTES ||
        (binaryLinkStat.ino !== 0 && fileStat.ino !== 0 && (fileStat.ino !== binaryLinkStat.ino || fileStat.dev !== binaryLinkStat.dev))
      ) {
        return {
          ok: false,
          reason: "Windows window-capture helper is not a valid regular file (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
      const actualBinarySha256 = sha256Hex(await handle.readFile())
      if (actualBinarySha256 !== manifest.binarySha256) {
        return {
          ok: false,
          reason: "Windows window-capture helper failed integrity verification (build the helper with `buildWindowCaptureHelper()`).",
        }
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_WIN32_REASON }
    return {
      ok: false,
      reason: "Windows window-capture helper binary could not be verified (build the helper with `buildWindowCaptureHelper()`).",
    }
  }

  return { ok: true, path: artifacts.binaryPath }
}

/** Compiles the Windows Graphics Capture helper ahead of time using the installed
 * .NET SDK (framework-dependent single-file .exe, no NuGet dependencies) and
 * writes its integrity manifest into `.local/window-capture/`. */
export async function buildWin32WindowCaptureHelper(
  options: Win32WindowCaptureHelperOptions & { force?: boolean } = {},
): Promise<BuildWindowCaptureHelperResult> {
  if (process.platform !== "win32") {
    return { path: undefined, reason: `Windows window-capture helper is not used on ${process.platform}.` }
  }

  let artifacts: Awaited<ReturnType<typeof win32HelperArtifacts>>
  try {
    artifacts = await win32HelperArtifacts(options)
  } catch {
    return { path: undefined, reason: "Helper source file win32-window-capture.cs could not be read." }
  }

  if (!options.force) {
    const verified = await verifyWin32WindowCaptureHelper(options)
    if (verified.ok) return { path: verified.path, built: false }
  }

  const rid = win32RuntimeIdentifier(artifacts.arch)
  if (rid === undefined) {
    return { path: undefined, reason: `Unsupported Windows architecture for window-capture helper: ${artifacts.arch}.` }
  }

  let targetFramework: string
  try {
    const { stdout } = await execFileAsync("dotnet", ["--version"], {
      timeout: DOTNET_VERSION_TIMEOUT_MS,
      encoding: "utf8",
      windowsHide: true,
    })
    const trimmedVersion = stdout.trim()
    const match = trimmedVersion.match(/^(\d+)\./)
    const major = match !== null ? Number(match[1]) : Number.NaN
    if (!Number.isSafeInteger(major) || major < 8) {
      const foundVersion = trimmedVersion === "" ? "unknown" : trimmedVersion
      return {
        path: undefined,
        reason: `.NET SDK 8.0 or newer is required to build the Windows window-capture helper (found: ${foundVersion}).`,
      }
    }
    targetFramework = `net${major}.0`
  } catch {
    return { path: undefined, reason: ".NET SDK (`dotnet`) is not installed or not on PATH." }
  }

  await mkdir(artifacts.cacheDir, { recursive: true })
  const parentDir = dirname(artifacts.cacheDir)
  if (parentDir !== artifacts.cacheDir) {
    try {
      const parentStat = await lstat(parentDir)
      if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
        return { path: undefined, reason: `Helper parent path ${parentDir} is not a regular directory.` }
      }
    } catch {
      return { path: undefined, reason: `Helper parent directory ${parentDir} could not be prepared.` }
    }
  }
  try {
    const dirStat = await lstat(artifacts.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { path: undefined, reason: `Helper cache path ${artifacts.cacheDir} is not a regular directory.` }
    }
  } catch {
    return { path: undefined, reason: `Helper cache directory ${artifacts.cacheDir} could not be prepared.` }
  }

  const suffix = `${process.pid}.${randomBytes(4).toString("hex")}`
  const tmpBinary = `${artifacts.binaryPath}.tmp.${suffix}`
  const tmpManifest = `${artifacts.manifestPath}.tmp.${suffix}`
  const buildDir = await mkdtemp(join(tmpdir(), "win32-window-capture-build-"))

  try {
    const projectFile = join(buildDir, "win32-window-capture.csproj")
    const nugetConfigFile = join(buildDir, "nuget.config")
    const sourceCopy = join(buildDir, "Program.cs")
    const publishDir = join(buildDir, "publish")
    // Clear all NuGet package sources so the build stays strictly offline using
    // only the locally installed .NET SDK targeting and apphost packs.
    const nugetConfig = [
      "<?xml version=\"1.0\" encoding=\"utf-8\"?>",
      "<configuration>",
      "  <packageSources>",
      "    <clear />",
      "  </packageSources>",
      "</configuration>",
      "",
    ].join("\n")
    const csproj = [
      "<Project Sdk=\"Microsoft.NET.Sdk\">",
      "  <PropertyGroup>",
      "    <OutputType>Exe</OutputType>",
      `    <TargetFramework>${targetFramework}</TargetFramework>`,
      "    <AssemblyName>win32-window-capture</AssemblyName>",
      "    <AllowUnsafeBlocks>true</AllowUnsafeBlocks>",
      "    <Nullable>enable</Nullable>",
      "    <ImplicitUsings>disable</ImplicitUsings>",
      `    <RuntimeIdentifier>${rid}</RuntimeIdentifier>`,
      "    <SelfContained>false</SelfContained>",
      "    <PublishSingleFile>true</PublishSingleFile>",
      "    <EnableSingleFileAnalyzer>false</EnableSingleFileAnalyzer>",
      "    <NuGetAudit>false</NuGetAudit>",
      "    <RollForward>Major</RollForward>",
      "    <DebugType>none</DebugType>",
      "    <DebugSymbols>false</DebugSymbols>",
      "    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>",
      "  </PropertyGroup>",
      "  <ItemGroup>",
      "    <Compile Include=\"Program.cs\" />",
      "  </ItemGroup>",
      "</Project>",
      "",
    ].join("\n")

    await writeFile(nugetConfigFile, nugetConfig, "utf8")
    await writeFile(sourceCopy, artifacts.source)
    await writeFile(projectFile, csproj, "utf8")

    await execFileAsync(
      "dotnet",
      [
        "publish",
        projectFile,
        "-c", "Release",
        "-r", rid,
        "--no-self-contained",
        "-o", publishDir,
        "--nologo",
        "-v", "minimal",
        "-p:PublishSingleFile=true",
      ],
      {
        timeout: BUILD_TIMEOUT_MS,
        encoding: "utf8",
        maxBuffer: MAX_HELPER_OUTPUT_BYTES,
        windowsHide: true,
      },
    )

    const publishedExe = join(publishDir, "win32-window-capture.exe")
    await copyFile(publishedExe, tmpBinary)
    const binarySha256 = sha256Hex(await readFile(tmpBinary))
    const manifest: WindowCaptureManifest = {
      version: 1,
      arch: artifacts.arch,
      sourceSha256: artifacts.sourceSha256,
      binarySha256,
    }
    await writeFile(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
    await rename(tmpBinary, artifacts.binaryPath)
    await rename(tmpManifest, artifacts.manifestPath)
    return { path: artifacts.binaryPath, built: true }
  } catch (error) {
    await rm(tmpBinary, { force: true }).catch(() => {})
    await rm(tmpManifest, { force: true }).catch(() => {})
    const errObj = error as { stdout?: unknown; stderr?: unknown; message?: unknown } | null
    const stderr = typeof errObj?.stderr === "string" ? errObj.stderr.trim() : ""
    const stdout = typeof errObj?.stdout === "string" ? errObj.stdout.trim() : ""
    const rawDetail = stderr !== "" ? stderr : (stdout !== "" ? stdout : (typeof errObj?.message === "string" ? errObj.message : ""))
    const detail = rawDetail === "" ? "" : `: ${rawDetail.slice(-800)}`
    return { path: undefined, reason: `Compiling win32-window-capture.cs with dotnet failed${detail}` }
  } finally {
    await rm(buildDir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function verifyWindowCaptureHelper(
  options: DarwinWindowCaptureHelperOptions & { platform?: NodeJS.Platform } = {},
): Promise<VerifyWindowCaptureHelperResult> {
  const platform = options.platform === undefined ? process.platform : options.platform
  if (platform === "darwin") return verifyDarwinWindowCaptureHelper(options)
  if (platform === "win32") return verifyWin32WindowCaptureHelper(options)
  return { ok: false, reason: `window_capture helper is not supported on ${platform}.` }
}

export async function buildWindowCaptureHelper(
  options: DarwinWindowCaptureHelperOptions & { force?: boolean; platform?: NodeJS.Platform } = {},
): Promise<BuildWindowCaptureHelperResult> {
  const platform = options.platform === undefined ? process.platform : options.platform
  if (platform === "darwin") return buildDarwinWindowCaptureHelper(options)
  if (platform === "win32") return buildWin32WindowCaptureHelper(options)
  return { path: undefined, reason: `window_capture helper is not used on ${platform}.` }
}

export function windowCaptureOptions(options: Readonly<Record<string, unknown>>): WindowCaptureOptions {
  const o = options as Partial<Record<keyof WindowCaptureOptions, unknown>>

  if (typeof o.outputDir !== "string" || o.outputDir.trim() === "" || !isAbsolute(o.outputDir)) {
    throw new WindowCaptureError("INVALID_ARGUMENT", "Window capture needs an absolute outputDir path.")
  }

  let maxDurationSeconds = DEFAULT_MAX_DURATION_SECONDS
  if (o.maxDurationSeconds !== undefined) {
    if (
      typeof o.maxDurationSeconds !== "number" ||
      !Number.isFinite(o.maxDurationSeconds) ||
      o.maxDurationSeconds < MIN_DURATION_SECONDS ||
      o.maxDurationSeconds > MAX_ALLOWED_DURATION_SECONDS
    ) {
      throw new WindowCaptureError(
        "INVALID_ARGUMENT",
        `Window capture maxDurationSeconds must be a finite number between ${MIN_DURATION_SECONDS} and ${MAX_ALLOWED_DURATION_SECONDS}.`,
      )
    }
    maxDurationSeconds = o.maxDurationSeconds
  }

  let maxFps = DEFAULT_MAX_FPS
  if (o.maxFps !== undefined) {
    if (
      typeof o.maxFps !== "number" ||
      !Number.isSafeInteger(o.maxFps) ||
      o.maxFps < MIN_FPS ||
      o.maxFps > MAX_ALLOWED_FPS
    ) {
      throw new WindowCaptureError(
        "INVALID_ARGUMENT",
        `Window capture maxFps must be a whole number between ${MIN_FPS} and ${MAX_ALLOWED_FPS}.`,
      )
    }
    maxFps = o.maxFps
  }

  let helperCacheDir = DARWIN_HELPER_CACHE_DIR
  if (o.helperCacheDir !== undefined) {
    if (typeof o.helperCacheDir !== "string" || o.helperCacheDir.trim() === "" || !isAbsolute(o.helperCacheDir)) {
      throw new WindowCaptureError("INVALID_ARGUMENT", "Window capture helperCacheDir must be an absolute path when provided.")
    }
    helperCacheDir = o.helperCacheDir
  }

  return {
    outputDir: o.outputDir,
    maxDurationSeconds,
    maxFps,
    helperCacheDir,
  }
}

/** Runs the verified helper via `spawn` and settles only once the child has
 * closed (or failed to spawn), so callers can safely clean up capture files
 * even after an abort or timeout. On abort or timeout, sends `SIGTERM` first so
 * the Swift helper can stop ScreenCaptureKit cleanly, then escalates to
 * `SIGKILL` after `killGraceMs` (default 2000ms) if the child does not exit. */
export function defaultExec(
  binary: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number; killGraceMs?: number },
): Promise<HelperExecResult> {
  if (options.signal?.aborted) {
    const abortError = new Error("The operation was aborted")
    abortError.name = "AbortError"
    return Promise.reject(abortError)
  }

  const killGraceMs = options.killGraceMs === undefined ? DEFAULT_KILL_GRACE_MS : options.killGraceMs

  return new Promise((resolve, reject) => {
    const child = spawn(binary, [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let terminated = false
    let closed = false
    let settled = false
    let terminationError: Error | undefined
    let spawnError: Error | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    let killTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimersAndListeners = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
      if (options.signal !== undefined) {
        options.signal.removeEventListener("abort", onAbort)
      }
    }

    const safeKill = (sig: NodeJS.Signals) => {
      if (closed || child.pid === undefined) return
      try {
        child.kill(sig)
      } catch {
        // Child may have already exited before signal delivery.
      }
    }

    const terminate = (err: Error, immediateKill = false) => {
      if (terminated) return
      terminated = true
      terminationError = err
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      child.stdout.resume()
      child.stderr.resume()
      if (immediateKill) {
        safeKill("SIGKILL")
        return
      }
      safeKill("SIGTERM")
      killTimer = setTimeout(() => {
        killTimer = undefined
        safeKill("SIGKILL")
      }, killGraceMs)
    }

    const onAbort = () => {
      const abortError = new Error("The operation was aborted")
      abortError.name = "AbortError"
      terminate(abortError)
    }

    if (options.signal !== undefined) {
      options.signal.addEventListener("abort", onAbort, { once: true })
    }

    if (options.timeoutMs > 0 && Number.isFinite(options.timeoutMs)) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined
        terminate(new Error(`Helper timed out after ${options.timeoutMs}ms`))
      }, options.timeoutMs)
    }

    child.stdout.on("data", (chunk: Buffer) => {
      if (terminated) return
      stdoutBytes += chunk.length
      if (stdoutBytes > MAX_HELPER_OUTPUT_BYTES) {
        const overflow = Object.assign(
          new Error(`Helper stdout exceeded ${MAX_HELPER_OUTPUT_BYTES} bytes`),
          { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
        )
        terminate(overflow, true)
        return
      }
      stdoutChunks.push(chunk)
    })

    child.stderr.on("data", (chunk: Buffer) => {
      if (terminated) return
      stderrBytes += chunk.length
      if (stderrBytes > MAX_HELPER_OUTPUT_BYTES) {
        const overflow = Object.assign(
          new Error(`Helper stderr exceeded ${MAX_HELPER_OUTPUT_BYTES} bytes`),
          { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" },
        )
        terminate(overflow, true)
        return
      }
      stderrChunks.push(chunk)
    })

    child.on("error", err => {
      spawnError = err
      if (child.pid === undefined && !settled) {
        settled = true
        closed = true
        clearTimersAndListeners()
        reject(err)
      }
    })

    child.on("close", (code, signal) => {
      closed = true
      clearTimersAndListeners()
      if (settled) return
      settled = true

      const stdout = Buffer.concat(stdoutChunks).toString("utf8")
      const stderr = Buffer.concat(stderrChunks).toString("utf8")

      if (terminationError !== undefined) {
        if (terminationError.name === "AbortError") {
          reject(terminationError)
          return
        }
        const termCode = errorCode(terminationError)
        const enriched = Object.assign(new Error(terminationError.message), {
          code: termCode !== undefined ? termCode : (code !== null ? code : signal),
          stdout,
          stderr,
        }) as HelperExecError
        reject(enriched)
        return
      }

      if (spawnError !== undefined) {
        const errCode = errorCode(spawnError)
        const enriched = Object.assign(new Error(spawnError.message), {
          code: errCode !== undefined ? errCode : (code !== null ? code : signal),
          stdout,
          stderr,
        }) as HelperExecError
        reject(enriched)
        return
      }

      if (code === 0 && signal === null) {
        resolve({ stdout, stderr })
        return
      }

      const detail = code !== null ? `exit code ${code}` : `signal ${signal !== null ? signal : "unknown"}`
      const enriched = Object.assign(new Error(`Helper process exited with ${detail}`), {
        code: code !== null ? code : signal,
        stdout,
        stderr,
      }) as HelperExecError
      reject(enriched)
    })
  })
}

function resolvePlatform(deps: WindowCaptureDeps): NodeJS.Platform {
  return deps.platform === undefined ? process.platform : deps.platform
}

function assertSupportedPlatform(deps: WindowCaptureDeps): NodeJS.Platform {
  const platform = resolvePlatform(deps)
  if (platform !== "darwin" && platform !== "win32") {
    throw new WindowCaptureError(
      "UNSUPPORTED_PLATFORM",
      `window_capture is not supported on ${platform}: it currently supports macOS (ScreenCaptureKit) and Windows (Windows Graphics Capture) for per-window and occluded capture. visual_diff and media_prep work cross-platform on recordings from any capture source (such as Playwright video recording, ffmpeg, or OBS).`,
    )
  }
  return platform
}

async function resolveVerifiedHelper(options: WindowCaptureOptions, deps: WindowCaptureDeps): Promise<string> {
  const platform = resolvePlatform(deps)
  const verify = deps.verifyHelper === undefined
    ? (platform === "win32" ? verifyWin32WindowCaptureHelper : verifyDarwinWindowCaptureHelper)
    : deps.verifyHelper
  const result = await verify({ cacheDir: options.helperCacheDir })
  if (!result.ok) {
    throw new WindowCaptureError("HELPER_UNVERIFIED", result.reason)
  }
  return result.path
}

function translateHelperError(error: unknown, platform: NodeJS.Platform): never {
  if (error instanceof WindowCaptureError) throw error
  if (error instanceof Error && error.name === "AbortError") throw error

  const err = error as Partial<HelperExecError>
  const stderr = typeof err.stderr === "string" ? err.stderr.trim() : ""
  const numericCode = typeof err.code === "number" ? err.code : undefined

  if (numericCode === 2 || stderr.includes("PERMISSION_DENIED:")) {
    const cleaned = stderr.replace(/^PERMISSION_DENIED:\s*/m, "").trim()
    if (platform === "win32") {
      const message = cleaned !== ""
        ? cleaned
        : "Windows denied capture access to the target window (for example, an elevated/administrator window cannot be captured from a non-elevated process due to Windows UIPI)."
      throw new WindowCaptureError("PERMISSION_DENIED", message)
    }
    const message = cleaned.includes(SCREEN_RECORDING_SETTINGS_PATH)
      ? cleaned
      : `macOS Screen Recording permission is not granted. Enable access in ${SCREEN_RECORDING_SETTINGS_PATH} and restart the host app if needed.`
    throw new WindowCaptureError("PERMISSION_DENIED", message)
  }

  if (stderr.includes("WINDOW_NOT_FOUND:")) {
    const cleaned = stderr.replace(/^WINDOW_NOT_FOUND:\s*/m, "").trim()
    throw new WindowCaptureError("WINDOW_NOT_FOUND", cleaned === "" ? "Target window was not found." : cleaned)
  }

  if (stderr.includes("INVALID_ARGUMENT:")) {
    const cleaned = stderr.replace(/^INVALID_ARGUMENT:\s*/m, "").trim()
    throw new WindowCaptureError("INVALID_ARGUMENT", cleaned === "" ? "Invalid window capture arguments." : cleaned)
  }

  if (stderr !== "") {
    const cleaned = stderr.replace(/^CAPTURE_FAILED:\s*/m, "").trim()
    throw new WindowCaptureError("CAPTURE_FAILED", `window_capture helper failed: ${cleaned.slice(-800)}`)
  }

  const fallbackMsg = error instanceof Error ? error.message : String(error)
  throw new WindowCaptureError("CAPTURE_FAILED", `window_capture helper failed: ${fallbackMsg.slice(0, 800)}`)
}

async function runHelper(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  deps: WindowCaptureDeps,
): Promise<string> {
  const exec = deps.exec === undefined ? defaultExec : deps.exec
  try {
    const { stdout } = await exec(binary, args, { signal, timeoutMs })
    return stdout
  } catch (error) {
    translateHelperError(error, resolvePlatform(deps))
  }
}

function validateOptionalFilter(name: "app" | "title", value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || value.trim() === "") {
    throw new WindowCaptureError("INVALID_ARGUMENT", `${name} filter must be a non-empty string when provided.`)
  }
  return value.trim()
}

function parseWindowInfo(raw: unknown): CapturedWindowInfo {
  if (typeof raw !== "object" || raw === null) {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned an invalid window entry.")
  }
  const r = raw as Record<string, unknown>
  if (
    typeof r.windowID !== "number" || !Number.isSafeInteger(r.windowID) || r.windowID <= 0 ||
    typeof r.ownerName !== "string" ||
    typeof r.ownerPID !== "number" || !Number.isSafeInteger(r.ownerPID) ||
    typeof r.title !== "string" ||
    typeof r.width !== "number" || !Number.isFinite(r.width) ||
    typeof r.height !== "number" || !Number.isFinite(r.height) ||
    typeof r.x !== "number" || !Number.isFinite(r.x) ||
    typeof r.y !== "number" || !Number.isFinite(r.y) ||
    typeof r.onScreen !== "boolean" ||
    typeof r.isActive !== "boolean"
  ) {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned a malformed window record.")
  }
  return {
    windowID: r.windowID,
    ownerName: r.ownerName,
    ownerPID: r.ownerPID,
    title: r.title,
    width: r.width,
    height: r.height,
    x: r.x,
    y: r.y,
    onScreen: r.onScreen,
    isActive: r.isActive,
  }
}

function parseRecordSummary(stdout: string): WindowCaptureSummary {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned invalid JSON for recording summary.")
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned an invalid recording summary.")
  }
  const r = parsed as Record<string, unknown>
  if (
    typeof r.windowID !== "number" || !Number.isSafeInteger(r.windowID) || r.windowID <= 0 ||
    typeof r.ownerName !== "string" ||
    typeof r.title !== "string" ||
    typeof r.output !== "string" || !isAbsolute(r.output) ||
    typeof r.width !== "number" || !Number.isSafeInteger(r.width) || r.width <= 0 ||
    typeof r.height !== "number" || !Number.isSafeInteger(r.height) || r.height <= 0 ||
    typeof r.fps !== "number" || !Number.isSafeInteger(r.fps) || r.fps <= 0 ||
    typeof r.requestedDuration !== "number" || !Number.isFinite(r.requestedDuration) || r.requestedDuration <= 0 ||
    typeof r.actualDuration !== "number" || !Number.isFinite(r.actualDuration) || r.actualDuration <= 0 ||
    typeof r.framesWritten !== "number" || !Number.isSafeInteger(r.framesWritten) || r.framesWritten <= 0 ||
    typeof r.bytes !== "number" || !Number.isSafeInteger(r.bytes) || r.bytes <= 0
  ) {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned a malformed recording summary.")
  }
  return {
    windowID: r.windowID,
    ownerName: r.ownerName,
    title: r.title,
    output: r.output,
    width: r.width,
    height: r.height,
    fps: r.fps,
    requestedDuration: r.requestedDuration,
    actualDuration: r.actualDuration,
    framesWritten: r.framesWritten,
    bytes: r.bytes,
  }
}

export async function checkWindowCapturePermission(
  options: WindowCaptureOptions,
  signal?: AbortSignal,
  deps: WindowCaptureDeps = {},
): Promise<{ granted: boolean }> {
  assertSupportedPlatform(deps)
  const helper = await resolveVerifiedHelper(options, deps)
  const stdout = await runHelper(helper, ["--check-permission"], PERMISSION_TIMEOUT_MS, signal, deps)
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned invalid JSON for permission check.")
  }
  if (typeof parsed !== "object" || parsed === null || typeof (parsed as { granted?: unknown }).granted !== "boolean") {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned malformed permission check output.")
  }
  return { granted: (parsed as { granted: boolean }).granted }
}

export async function listWindows(
  filters: { readonly app?: string; readonly title?: string },
  options: WindowCaptureOptions,
  signal?: AbortSignal,
  deps: WindowCaptureDeps = {},
): Promise<CapturedWindowInfo[]> {
  assertSupportedPlatform(deps)
  const appFilter = validateOptionalFilter("app", filters.app)
  const titleFilter = validateOptionalFilter("title", filters.title)

  const helper = await resolveVerifiedHelper(options, deps)
  const stdout = await runHelper(helper, ["--list"], LIST_TIMEOUT_MS, signal, deps)

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned invalid JSON for window list.")
  }
  if (!Array.isArray(parsed)) {
    throw new WindowCaptureError("CAPTURE_FAILED", "Helper returned a non-array window list.")
  }

  const all = parsed.map(parseWindowInfo)
  const appLower = appFilter === undefined ? undefined : appFilter.toLowerCase()
  const titleLower = titleFilter === undefined ? undefined : titleFilter.toLowerCase()

  return all.filter(win => {
    if (appLower !== undefined && !win.ownerName.toLowerCase().includes(appLower)) return false
    if (titleLower !== undefined && !win.title.toLowerCase().includes(titleLower)) return false
    return true
  })
}

function formatWindowLine(win: CapturedWindowInfo): string {
  const titlePart = win.title === "" ? "(untitled)" : JSON.stringify(win.title)
  const visibility = win.onScreen ? "current-space (visible or occluded)" : "off-space (minimized/hidden/other Space)"
  const active = win.isActive ? ", active" : ""
  return `- windowId=${win.windowID} | app=${win.ownerName} | title=${titlePart} | ${win.width}x${win.height} at (${win.x}, ${win.y}) | ${visibility}${active}`
}

export function formatWindowList(windows: readonly CapturedWindowInfo[], filters?: { app?: string; title?: string }): string {
  if (windows.length === 0) {
    const filterParts: string[] = []
    if (filters?.app !== undefined) filterParts.push(`app=${JSON.stringify(filters.app)}`)
    if (filters?.title !== undefined) filterParts.push(`title=${JSON.stringify(filters.title)}`)
    const suffix = filterParts.length === 0 ? "" : ` matching ${filterParts.join(" and ")}`
    return `No capturable windows found${suffix}.`
  }
  return [
    `Found ${windows.length} capturable ${windows.length === 1 ? "window" : "windows"}:`,
    ...windows.map(formatWindowLine),
  ].join("\n")
}

export async function recordWindow(
  request: Omit<WindowCaptureRequest, "action">,
  options: WindowCaptureOptions,
  signal?: AbortSignal,
  deps: WindowCaptureDeps = {},
): Promise<WindowCaptureSummary> {
  assertSupportedPlatform(deps)

  const appFilter = validateOptionalFilter("app", request.app)
  const titleFilter = validateOptionalFilter("title", request.title)
  const hasWindowId = request.windowId !== undefined
  const hasSelector = appFilter !== undefined || titleFilter !== undefined

  if (hasWindowId && hasSelector) {
    throw new WindowCaptureError("INVALID_ARGUMENT", "Specify either windowId or app/title filters, not both.")
  }
  if (!hasWindowId && !hasSelector) {
    throw new WindowCaptureError("INVALID_ARGUMENT", "record requires either windowId or an app/title filter.")
  }

  let targetWindowId: number
  if (hasWindowId) {
    if (typeof request.windowId !== "number" || !Number.isSafeInteger(request.windowId) || request.windowId <= 0) {
      throw new WindowCaptureError("INVALID_ARGUMENT", "windowId must be a positive whole number.")
    }
    targetWindowId = request.windowId
  } else {
    const matches = await listWindows({ app: appFilter, title: titleFilter }, options, signal, deps)
    if (matches.length === 0) {
      const parts: string[] = []
      if (appFilter !== undefined) parts.push(`app=${JSON.stringify(appFilter)}`)
      if (titleFilter !== undefined) parts.push(`title=${JSON.stringify(titleFilter)}`)
      throw new WindowCaptureError(
        "WINDOW_NOT_FOUND",
        `No capturable window matched ${parts.join(" and ")}. Run window_capture with action="list" to see available windows.`,
      )
    }
    if (matches.length > 1) {
      const candidates = matches.map(formatWindowLine).join("\n")
      throw new WindowCaptureError(
        "AMBIGUOUS_WINDOW",
        `Matched ${matches.length} windows; pass an explicit windowId (or narrow app/title) to record one:\n${candidates}`,
      )
    }
    targetWindowId = matches[0].windowID
  }

  const duration = request.duration === undefined ? DEFAULT_DURATION_SECONDS : request.duration
  if (typeof duration !== "number" || !Number.isFinite(duration) || duration < MIN_DURATION_SECONDS || duration > options.maxDurationSeconds) {
    throw new WindowCaptureError(
      "INVALID_ARGUMENT",
      `duration must be a number between ${MIN_DURATION_SECONDS} and ${options.maxDurationSeconds} seconds.`,
    )
  }

  const defaultTargetFps = Math.min(DEFAULT_FPS, options.maxFps)
  const fps = request.fps === undefined ? defaultTargetFps : request.fps
  if (typeof fps !== "number" || !Number.isSafeInteger(fps) || fps < MIN_FPS || fps > options.maxFps) {
    throw new WindowCaptureError(
      "INVALID_ARGUMENT",
      `fps must be a whole number between ${MIN_FPS} and ${options.maxFps}.`,
    )
  }

  const scale = request.scale === undefined ? 1 : request.scale
  if (scale !== 1 && scale !== 2) {
    throw new WindowCaptureError("INVALID_ARGUMENT", "scale must be 1 or 2.")
  }

  const showsCursor = request.showsCursor === undefined ? false : request.showsCursor
  if (typeof showsCursor !== "boolean") {
    throw new WindowCaptureError("INVALID_ARGUMENT", "showsCursor must be a boolean.")
  }

  // Execute the verified helper pathname (see verifyDarwinWindowCaptureHelper
  // for the single-user pathname-execution trust boundary).
  const helper = await resolveVerifiedHelper(options, deps)
  await mkdir(options.outputDir, { recursive: true })

  // Create a private per-call directory so cleanup on failure/abort removes
  // only this call's directory and can never delete a pre-existing recording.
  const captureDir = await mkdtemp(join(options.outputDir, "capture-"))
  const id = (deps.randomId === undefined ? randomUUID : deps.randomId)().replace(/[^A-Za-z0-9_-]/g, "")
  const filename = id === "" ? `window-${targetWindowId}.mp4` : `window-${targetWindowId}-${id.slice(0, 12)}.mp4`
  const outputPath = join(captureDir, filename)
  const timeoutMs = Math.ceil(duration * 1000) + RECORD_TIMEOUT_OVERHEAD_MS

  const args = [
    "--record",
    "--window-id", String(targetWindowId),
    "--output", outputPath,
    "--duration", String(duration),
    "--fps", String(fps),
    "--scale", String(scale),
    "--cursor", showsCursor ? "true" : "false",
  ]

  try {
    const stdout = await runHelper(helper, args, timeoutMs, signal, deps)
    const summary = parseRecordSummary(stdout)
    const fileInfo = await stat(outputPath)
    if (!fileInfo.isFile() || fileInfo.size <= 0) {
      throw new WindowCaptureError("CAPTURE_FAILED", "Recorded MP4 output file is missing or empty.")
    }
    return { ...summary, output: outputPath, bytes: fileInfo.size }
  } catch (error) {
    await rm(captureDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

export function formatCaptureSummary(summary: WindowCaptureSummary): string {
  const titlePart = summary.title === "" ? "(untitled)" : JSON.stringify(summary.title)
  const kb = (summary.bytes / 1024).toFixed(1)
  return [
    `Recorded window ${summary.windowID} (${summary.ownerName}: ${titlePart}) without activating it.`,
    `Output: ${summary.output}`,
    `Video: ${summary.width}x${summary.height}, ${summary.fps} FPS target, ${summary.actualDuration.toFixed(2)}s (${summary.framesWritten} frames), ${summary.bytes.toLocaleString("en-US")} bytes (${kb} KiB).`,
    "Next: inspect this .mp4 with visual_diff (for change/flash detection) or media_prep (for compact overview/zoom/burst preparation).",
  ].join("\n")
}

export async function executeWindowCapture(
  request: WindowCaptureRequest,
  options: WindowCaptureOptions,
  signal?: AbortSignal,
  deps: WindowCaptureDeps = {},
): Promise<string> {
  if (request.action === "list") {
    for (const disallowed of ["windowId", "duration", "fps", "scale", "showsCursor"] as const) {
      if (request[disallowed] !== undefined) {
        throw new WindowCaptureError("INVALID_ARGUMENT", `${disallowed} is only valid for action="record", not action="list".`)
      }
    }
    const windows = await listWindows({ app: request.app, title: request.title }, options, signal, deps)
    return formatWindowList(windows, { app: request.app, title: request.title })
  }

  if (request.action === "record") {
    const summary = await recordWindow(request, options, signal, deps)
    return formatCaptureSummary(summary)
  }

  throw new WindowCaptureError("INVALID_ARGUMENT", `Unknown action: ${String(request.action)}. Expected "list" or "record".`)
}

export function description(options: WindowCaptureOptions): string {
  const defaultTargetFps = Math.min(DEFAULT_FPS, options.maxFps)
  return (
    "List or record a specific desktop application window into a standard .mp4 file on macOS (ScreenCaptureKit) and Windows (Windows Graphics Capture), " +
    "including windows behind other windows without bringing them to front or stealing focus. " +
    `Recordings are saved under ${options.outputDir} and can be analyzed by visual_diff or media_prep. ` +
    "Actions:\n" +
    "- list: list capturable windows (optional case-insensitive app and title substring filters).\n" +
    `- record: capture one window by explicit windowId, or by app/title filters (fails if 0 or multiple windows match). ` +
    `duration defaults to ${DEFAULT_DURATION_SECONDS}s (${MIN_DURATION_SECONDS}..${options.maxDurationSeconds}s), ` +
    `fps defaults to ${defaultTargetFps} (${MIN_FPS}..${options.maxFps}), scale is 1 or 2 (default 1), showsCursor defaults to false.`
  )
}

export function createWindowCapturePlugin(deps: WindowCaptureDeps = {}): Plugin.Plugin {
  return {
    id: "local.window-capture",
    async setup(ctx) {
      const options = windowCaptureOptions(ctx.options)
      const defaultTargetFps = Math.min(DEFAULT_FPS, options.maxFps)
      await ctx.tool.transform(tools => {
        tools.add({
          name: toolName,
          description: description(options),
          input: Schema.Struct({
            action: Schema.Literals(ACTIONS).annotate({ description: "Operation to perform: list or record" }),
            app: Schema.optional(Schema.String.annotate({ description: "Case-insensitive substring filter on application name" })),
            title: Schema.optional(Schema.String.annotate({ description: "Case-insensitive substring filter on window title" })),
            windowId: Schema.optional(Schema.Number.annotate({ description: "record: explicit window ID to capture (cannot be combined with app/title)" })),
            duration: Schema.optional(Schema.Number.annotate({ description: `record: capture duration in seconds (default ${DEFAULT_DURATION_SECONDS}, ${MIN_DURATION_SECONDS}..${options.maxDurationSeconds})` })),
            fps: Schema.optional(Schema.Number.annotate({ description: `record: target frames per second (default ${defaultTargetFps}, ${MIN_FPS}..${options.maxFps})` })),
            scale: Schema.optional(Schema.Number.annotate({ description: "record: pixel scale factor, 1 or 2 (default 1)" })),
            showsCursor: Schema.optional(Schema.Boolean.annotate({ description: "record: include mouse cursor in the recording (default false)" })),
          }),
          options: { codemode: false },
          async execute(input, context) {
            return { content: await executeWindowCapture(input, options, context.signal, deps) }
          },
        })
      })
    },
  }
}
