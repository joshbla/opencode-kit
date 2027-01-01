// 7-step fail-closed declarative machine reconciler for oc-sync.
// Handles git preflight (+ post-FF CLI re-entry), schema migrations, host validation,
// pure compilation, staged validation + isolated non-secret model-load check, automatic
// private pre-cutover backups, content-hashed reconciliation (including removed-artifact
// cleanup via shared removeManagedArtifact), atomic private swaps, and direct-HTTP
// busy-session-safe activation.

import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import {
  defaultOverrideTarget,
  diffOverride,
  installContextGauge,
  OVERRIDE_MARKER_FILE,
  removeContextGauge,
  type InstallMarkerOptions,
} from "@opencode-kit/context-gauge/installer"
import { detectHost as defaultDetectHost, type HostInfo } from "@opencode-kit/core/compat"
import {
  extendPluginPaths,
  pluginDir,
  type PluginPathMap,
} from "@opencode-kit/core/plugin-paths"
import {
  CompileError,
  compileMachineConfig,
  machinePaths,
  parseJsonc,
  type CompiledMachine,
  type CompileProbes,
  type MachineManifest,
} from "./engine/index.ts"
import { isolatedEnvironment } from "@opencode-kit/v2-harness/isolation"
import {
  checkCliShims,
  defaultBinDir,
  installCliShims,
  listCliShims,
  SHIM_MARKER_SUFFIX,
  uninstallCliShims,
  type CliShimDefinition,
  type CliShimId,
} from "./cli-shims.ts"
import {
  isActionPatternDenied,
  isAgentDisabled,
  readAgents,
  readPermissionRules,
  readPluginEntries,
  readPolicies,
  readProviders,
} from "./config-layout.ts"
import {
  backupUnmanagedInstructionFiles,
  buildSyncInstructions,
  reconcileInstructions,
  renderInstructionReceipt,
  type ReconcileInstructionsResult,
  type SyncInstructionsBuild,
} from "./instructions.ts"
import {
  buildNativeHelpers,
  checkNativeHelpers,
  NATIVE_HELPER_IDS,
  type NativeHelperId,
} from "./native-helpers.ts"
import {
  checkSkills,
  hashDirectory,
  syncSkills,
  uninstallSkills,
} from "./skills.ts"
import {
  verifyWorkspaceLinks as defaultVerifyWorkspaceLinks,
  type WorkspaceLinksVerification,
} from "./workspace-links.ts"
import {
  EXIT_ERROR,
  EXIT_MIGRATION_REQUIRED,
  EXIT_OK,
  isOverrideDriftError,
  migrateMachineManifest,
} from "./migrations.ts"
import {
  createHostProbes,
  isPidAlive as defaultIsPidAlive,
  probeLiveService,
  redactDiagnosticText,
  type LiveServiceStatus,
  type ProbeLiveServiceOptions,
} from "./probes.ts"
import {
  inspectSyncHandoff,
  removeSyncHandoff,
  scheduleDetachedHandoff,
  stripSessionEnv,
  type HandoffRequiredActivation,
  type SyncHandoffState,
} from "./handoff.ts"
import {
  assertPathOutsideSecrets,
  assertSafeBackupDir,
  atomicWriteFile,
  createPrivateBackup,
  hostPathKey,
  isInsideOrEqual,
  machineManifestPath,
  quotePowerShellLiteral,
  readSafeTextFile,
  readSyncState,
  renameWithRetrySync,
  sameHostPath,
  sha256SafeFile,
  sha256Text,
  SYNC_STATE_SCHEMA_VERSION,
  SyncStateSchemaVersionError,
  writeSyncState,
  type ActivationLevel,
  type BackupRecord,
  type ManagedArtifact,
  type PendingRestart,
  type SyncHashes,
  type SyncState,
} from "./state.ts"
import {
  parseSitePluginLocation,
  patchesOf,
  resolveLegacySkillSourceDirs,
  resolveSitePluginPaths,
  resolveToolkitDir,
  type PatchApplyResult,
  type PatchCheckResult,
  type SiteStockLauncher,
  type SyncSite,
} from "./site.ts"
import { removeManagedArtifact, type RemoveArtifactContext } from "./uninstall.ts"

export type GitCommandResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type CommandOutcome = {
  readonly ok: boolean
  readonly detail: string
}

export type NativeBinaryResolution =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: string }

export type ApplyDependencies = {
  readonly runGit?: (args: readonly string[], cwd: string) => GitCommandResult | Promise<GitCommandResult>
  readonly reexecUpdatedCli?: (options: {
    readonly checkoutDir: string
    readonly argv: readonly string[]
    readonly env: NodeJS.ProcessEnv
  }) => Promise<ApplyResult> | ApplyResult
  readonly runNpmInstall?: (checkoutDir: string) => CommandOutcome | Promise<CommandOutcome>
  readonly verifyWorkspaceLinks?: (checkoutDir: string) => WorkspaceLinksVerification
  readonly applyPatches?: (root: string) => PatchApplyResult
  readonly checkPatches?: (root: string) => PatchCheckResult
  readonly buildHelpers?: typeof buildNativeHelpers
  readonly checkHelpers?: typeof checkNativeHelpers
  readonly installShims?: typeof installCliShims
  readonly uninstallShims?: typeof uninstallCliShims
  readonly syncSkills?: typeof syncSkills
  readonly uninstallSkills?: typeof uninstallSkills
  readonly diffDesktopOverride?: (
    sourceDir: string,
    targetDir: string,
    options?: InstallMarkerOptions,
  ) => Omit<ReturnType<typeof diffOverride>, "legacyMarker"> & { readonly legacyMarker?: boolean }
  readonly installDesktopOverride?: (options: {
    repository: string
    sourceDir: string
    targetDir: string
    allowWorktree?: boolean
    openCodeVersion?: string
    legacyMarkers?: readonly string[]
    allowLegacyChanges?: boolean
  }) => string
  readonly removeDesktopOverride?: typeof removeContextGauge
  readonly verifyModelLoad?: (options: {
    configPath: string
    configDir: string
    opencodeBin: string
  }) => CommandOutcome | Promise<CommandOutcome>
  readonly probeService?: (options: ProbeLiveServiceOptions) => Promise<LiveServiceStatus>
  readonly restartService?: (options: {
    checkoutDir: string
    opencodeBin?: string
    env?: NodeJS.ProcessEnv
    service: LiveServiceStatus
  }) => CommandOutcome | Promise<CommandOutcome>
  readonly touchConfig?: (configPath: string) => void
  readonly detectHost?: typeof defaultDetectHost
  readonly detectOpencodeVersion?: (checkoutDir: string) => string | null
  readonly scheduleHandoff?: typeof scheduleDetachedHandoff
  readonly isPidAlive?: (pid: number) => boolean
}

export type ApplyOptions = {
  readonly site: SyncSite
  readonly checkoutDir: string
  readonly configDir: string
  readonly hostHomeDir?: string
  readonly dryRun?: boolean
  readonly hotOnly?: boolean
  readonly restart?: boolean
  readonly nonInteractive?: boolean
  readonly noGit?: boolean
  readonly skipModelCheck?: boolean
  /** Strictly for synthetic cross-platform unit tests. */
  readonly allowCrossHost?: boolean
  /** True when `scripts/oc-sync.ts` already ran `npm install --ignore-scripts` during workspace-link bootstrap. */
  readonly bootstrapNpmInstalled?: boolean
  /** Pre-bootstrap `package-lock.json` sha256 passed by `scripts/oc-sync.ts` for drift verification. */
  readonly bootstrapLockfileHash?: string | null
  /** Explicit CLI entrypoint script for spawning a detached idle-wait handoff worker. */
  readonly workerEntrypoint?: string
  /** Internal flag set when invoked by the detached idle-wait handoff worker itself. */
  readonly fromHandoffWorker?: boolean
  /** Activation obligations carried forward from the parent apply before detached handoff. */
  readonly requiredActivation?: HandoffRequiredActivation
  readonly binDir?: string
  readonly env?: NodeJS.ProcessEnv
  readonly probes?: CompileProbes
  readonly deps?: ApplyDependencies
}

export type ApplyStep = {
  readonly name: string
  readonly status: "ok" | "changed" | "planned" | "skipped" | "failed"
  readonly detail: string
}

export type ApplyBackup = BackupRecord

export type ApplyResult = {
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly dryRun: boolean
  readonly activation: ActivationLevel
  readonly pendingRestart: PendingRestart | null
  readonly backups: readonly ApplyBackup[]
  readonly steps: readonly ApplyStep[]
  readonly errors: readonly string[]
  readonly guidance: readonly string[]
  readonly newOptionalPacks: readonly string[]
  readonly state: SyncState | null
  readonly handoffScheduled?: boolean
  readonly handoff?: SyncHandoffState
}

const EXPECTED_SCHEMA_URL = "https://opencode.ai/config.json"
const EXPECTED_FIRST_POLICY = { action: "provider.use", resource: "*", effect: "deny" } as const
const SECRET_OPTION_KEYS = new Set(["secretFile", "apiKeyFile", "appTokenFile", "userKeyFile"])
const SERVICE_RESTART_TIMEOUT_MS = 30_000
const MODEL_CHECK_TIMEOUT_MS = 30_000
const MODEL_CHECK_MAX_OUTPUT_BYTES = 32 * 1024 * 1024
/** Plugin options naming files or directories a plugin writes, or a running service or account login it would reach. */
const LIVE_STATE_OPTION_KEYS = new Set([
  "bridgeDirectory",
  "directory",
  "log",
  "logDirectory",
  "outputDir",
  "registrationFile",
  "stateDir",
  "stateFile",
  "transcripts",
])
const MAX_DIAGNOSTIC_SUMMARY_CHARS = 240
const MAX_MODEL_CHECK_DETAIL_CHARS = 800
const MAX_SHIM_INSPECT_BYTES = 64 * 1024
const MACOS_STOCK_APP = "/Applications/OpenCode.app"
const LOCAL_PACKAGE_BIN = /(?:^|[\\/])(?:node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/i
const BUSY_DEFER_SEGMENT_RE = /^Deferred because \d+ active session\(s\) are busy\.$/

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRegularFile(filePath: string): boolean {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  return st !== undefined && !st.isSymbolicLink() && st.isFile()
}

function isInsideSecretsDir(candidatePath: string, configDir: string): boolean {
  const lexicalSecrets = resolve(configDir, "secrets")
  const resolvedCandidate = resolve(candidatePath)
  if (isInsideOrEqual(lexicalSecrets, resolvedCandidate)) return true
  try {
    const realSecrets = existsSync(lexicalSecrets) ? realpathSync.native(lexicalSecrets) : lexicalSecrets
    if (isInsideOrEqual(realSecrets, resolvedCandidate)) return true
    if (existsSync(resolvedCandidate)) {
      const realCandidate = realpathSync.native(resolvedCandidate)
      if (isInsideOrEqual(lexicalSecrets, realCandidate) || isInsideOrEqual(realSecrets, realCandidate)) {
        return true
      }
    }
  } catch {
    // Fall back to lexical check above.
  }
  return false
}

function capRedactedSingleLine(text: string, maxChars: number = MAX_DIAGNOSTIC_SUMMARY_CHARS): string {
  const redacted = redactDiagnosticText(text)
  const singleLine = redacted.replace(/\s+/g, " ").trim()
  if (singleLine.length <= maxChars) return singleLine
  return `${singleLine.slice(0, Math.max(0, maxChars - 3))}...`
}

function summarizeSubprocessFailure(result: {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stderr: string | null | undefined
  readonly stdout: string | null | undefined
}): string {
  const codeLabel =
    result.signal !== null
      ? `signal ${result.signal}`
      : `exit ${result.status !== null ? result.status : "unknown"}`
  const rawStderr = (result.stderr ?? "").trim()
  const rawStdout = (result.stdout ?? "").trim()
  const rawSource = rawStderr.length > 0 ? rawStderr : rawStdout
  if (rawSource.length === 0) return codeLabel
  const summary = capRedactedSingleLine(rawSource, MAX_DIAGNOSTIC_SUMMARY_CHARS)
  return summary.length > 0 ? `${codeLabel}: ${summary}` : codeLabel
}

function readEnvVar(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  const key =
    platform === "win32"
      ? Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase())
      : name
  const value = key === undefined ? undefined : env[key]
  return value !== undefined && value.trim().length > 0 ? value : undefined
}

function readSmallTextFileForBinaryCheck(filePath: string, size: number): string | null {
  if (size <= 0 || size >= MAX_SHIM_INSPECT_BYTES) return null
  let fd: number | undefined
  try {
    fd = openSync(filePath, constants.O_RDONLY)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size >= MAX_SHIM_INSPECT_BYTES) return null
    const buf = Buffer.alloc(st.size)
    let offset = 0
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset)
      if (n === 0) break
      offset += n
    }
    const slice = buf.subarray(0, offset)
    // Native ELF/Mach-O/PE binaries contain NUL bytes; shell/batch wrappers are text.
    if (slice.includes(0)) return null
    return slice.toString("utf8")
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function isStockLauncherPath(
  filePath: string,
  checkoutDir: string,
  stockLauncher?: SiteStockLauncher,
): boolean {
  const relPath = stockLauncher?.scriptRelPath
  if (relPath === undefined || relPath.trim() === "") return false
  const normalizedRel = relPath.replaceAll("\\", "/").replace(/^\/+/, "")
  const normalized = filePath.replaceAll("\\", "/")
  if (process.platform === "win32" ? normalized.toLowerCase().endsWith(`/${normalizedRel.toLowerCase()}`) : normalized.endsWith(`/${normalizedRel}`)) return true
  const checkoutLauncher = resolve(checkoutDir, ...normalizedRel.split("/"))
  return sameHostPath(filePath, checkoutLauncher)
}

function isXdgStrippingShimText(
  text: string,
  checkoutDir: string,
  stockLauncher?: SiteStockLauncher,
): boolean {
  const relPath = stockLauncher?.scriptRelPath?.replaceAll("\\", "/").replace(/^\/+/, "")
  const matchesStockLauncher =
    stockLauncher?.isKnown(text, checkoutDir) === true ||
    stockLauncher?.matchesScriptContent?.(text, checkoutDir) === true ||
    (relPath !== undefined && relPath.length > 0 && text.replaceAll("\\", "/").includes(relPath))
  return (
    matchesStockLauncher ||
    text.includes("opencode-cli-shim") ||
    text.includes("stockEnvironment") ||
    text.includes(SHIM_MARKER_SUFFIX)
  )
}

function inspectNativeBinaryCandidate(
  candidatePath: string,
  checkoutDir: string,
  platform: NodeJS.Platform,
  stockLauncher?: SiteStockLauncher,
): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly isShim: boolean; readonly reason: string } {
  const trimmed = candidatePath.trim()
  if (trimmed.length === 0) {
    return { ok: false, isShim: false, reason: "Candidate OpenCode binary path is empty." }
  }

  const lst = lstatSync(trimmed, { throwIfNoEntry: false })
  if (lst === undefined) {
    return { ok: false, isShim: false, reason: `OpenCode binary not found at ${trimmed}.` }
  }

  if (/\.(?:cmd|bat|ps1)$/i.test(trimmed)) {
    const st = statSync(trimmed, { throwIfNoEntry: false })
    const text = st !== undefined && st.isFile() ? readSmallTextFileForBinaryCheck(trimmed, st.size) : null
    const knownShim = text !== null && isXdgStrippingShimText(text, checkoutDir, stockLauncher)
    return {
      ok: false,
      isShim: knownShim,
      reason: knownShim
        ? `Refusing XDG-stripping launcher or CLI shim at ${trimmed}; a real native opencode binary is required (not the XDG-stripping shim).`
        : `Refusing script wrapper ${trimmed} (.cmd/.bat/.ps1); a real native opencode executable is required.`,
    }
  }

  if (lst.isSymbolicLink()) {
    let resolvedLink: string | undefined
    try {
      const rawTarget = readlinkSync(trimmed)
      resolvedLink = resolve(dirname(trimmed), rawTarget)
    } catch {
      resolvedLink = undefined
    }
    let realTarget: string | undefined
    try {
      realTarget = realpathSync.native(trimmed)
    } catch {
      realTarget = undefined
    }
    for (const target of [resolvedLink, realTarget]) {
      if (target === undefined) continue
      if (/\.(?:cmd|bat|ps1)$/i.test(target) || isStockLauncherPath(target, checkoutDir, stockLauncher)) {
        return {
          ok: false,
          isShim: true,
          reason: `Refusing symlink ${trimmed} pointing to launcher/wrapper ${target}; a real native opencode binary is required (not the XDG-stripping shim).`,
        }
      }
    }
  }

  const st = statSync(trimmed, { throwIfNoEntry: false })
  if (st === undefined || !st.isFile()) {
    return { ok: false, isShim: false, reason: `Candidate OpenCode binary at ${trimmed} is not a regular file.` }
  }

  if (platform !== "win32") {
    try {
      accessSync(trimmed, constants.X_OK)
    } catch {
      return { ok: false, isShim: false, reason: `Candidate OpenCode binary at ${trimmed} is not executable.` }
    }
  }

  if (st.size < MAX_SHIM_INSPECT_BYTES) {
    const text = readSmallTextFileForBinaryCheck(trimmed, st.size)
    if (text !== null && isXdgStrippingShimText(text, checkoutDir, stockLauncher)) {
      return {
        ok: false,
        isShim: true,
        reason: `Refusing XDG-stripping launcher or CLI shim at ${trimmed}; a real native opencode binary is required (not the XDG-stripping shim).`,
      }
    }
  }

  return { ok: true, path: trimmed }
}

/**
 * Resolves a real native `opencode` binary (never accepting XDG-stripping launchers or CLI shims).
 * Shared by `verifyIsolatedModelLoad`, `defaultRestartService`, `applyMachine`, and `doctor --smoke`.
 */
export function resolveNativeOpencodeBinary(
  checkoutDir: string,
  options?: {
    readonly platform?: NodeJS.Platform
    readonly env?: NodeJS.ProcessEnv
    readonly probePath?: string
    readonly detectHost?: typeof defaultDetectHost
    readonly stockLauncher?: SiteStockLauncher
  },
): NativeBinaryResolution {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const resolvedCheckout = resolve(checkoutDir)
  const stockLauncher = options?.stockLauncher

  if (options?.probePath !== undefined) {
    const verdict = inspectNativeBinaryCandidate(options.probePath, resolvedCheckout, platform, stockLauncher)
    return verdict.ok ? { ok: true, path: verdict.path } : { ok: false, reason: verdict.reason }
  }

  if (options?.detectHost !== undefined) {
    let hostInfo: HostInfo
    try {
      hostInfo = options.detectHost({ root: resolvedCheckout, platform, env })
    } catch (error) {
      return { ok: false, reason: `Host binary detection failed: ${messageOf(error)}` }
    }
    if (hostInfo.binary.status !== "found") {
      return { ok: false, reason: hostInfo.binary.reason }
    }
    const verdict = inspectNativeBinaryCandidate(hostInfo.binary.path, resolvedCheckout, platform, stockLauncher)
    return verdict.ok ? { ok: true, path: verdict.path } : { ok: false, reason: verdict.reason }
  }

  const testBinary = readEnvVar(env, "V2_TEST_BINARY_PATH", platform)
  if (testBinary !== undefined) {
    const verdict = inspectNativeBinaryCandidate(testBinary, resolvedCheckout, platform, stockLauncher)
    return verdict.ok ? { ok: true, path: verdict.path } : { ok: false, reason: verdict.reason }
  }

  // Honor explicit V2_TEST_APP_PATH on every platform, failing closed if it does not resolve to a valid native binary
  // (matching resolveStockCli instead of silently falling through to default app locations or PATH).
  const testApp = readEnvVar(env, "V2_TEST_APP_PATH", platform)
  if (testApp !== undefined) {
    if (platform === "win32") {
      const testAppStat = statSync(testApp, { throwIfNoEntry: false })
      const target =
        testAppStat?.isDirectory() === true
          ? /^[A-Za-z]:[\\/]/.test(testApp) || testApp.startsWith("\\\\")
            ? win32.join(testApp, "opencode-cli.exe")
            : join(testApp, "opencode-cli.exe")
          : testApp
      const verdict = inspectNativeBinaryCandidate(target, resolvedCheckout, platform, stockLauncher)
      return verdict.ok ? { ok: true, path: verdict.path } : { ok: false, reason: verdict.reason }
    }
    const candidates =
      platform === "darwin"
        ? [
            join(testApp, "Contents", "MacOS", "opencode-cli"),
            join(testApp, "Contents", "Resources", "opencode-cli"),
            join(testApp, "opencode-cli"),
            testApp,
          ]
        : [
            join(testApp, "opencode-cli"),
            join(testApp, "Contents", "Resources", "opencode-cli"),
            testApp,
          ]
    let shimReason: string | undefined
    for (const candidate of candidates) {
      const verdict = inspectNativeBinaryCandidate(candidate, resolvedCheckout, platform, stockLauncher)
      if (verdict.ok) return { ok: true, path: verdict.path }
      if (verdict.isShim && shimReason === undefined) shimReason = verdict.reason
    }
    return {
      ok: false,
      reason:
        shimReason ??
        `Explicit V2_TEST_APP_PATH (${testApp}) does not contain a valid native OpenCode binary.`,
    }
  }

  const rejectedShims: string[] = []
  const seenCandidates = new Set<string>()
  const tryCandidate = (candidate: string): NativeBinaryResolution | null => {
    const key = hostPathKey(candidate, platform)
    if (seenCandidates.has(key)) return null
    seenCandidates.add(key)
    const verdict = inspectNativeBinaryCandidate(candidate, resolvedCheckout, platform, stockLauncher)
    if (verdict.ok) return { ok: true, path: verdict.path }
    if (verdict.isShim) rejectedShims.push(candidate)
    return null
  }

  // On macOS, check the stock Desktop app's native CLI binary FIRST before detectHost()/PATH.
  if (platform === "darwin") {
    for (const relBinary of [
      join("Contents", "MacOS", "opencode-cli"),
      join("Contents", "Resources", "opencode-cli"),
    ]) {
      const found = tryCandidate(join(MACOS_STOCK_APP, relBinary))
      if (found !== null) return found
    }
  }

  // On Windows, check the Desktop app's bundled CLI before detectHost()/PATH.
  if (platform === "win32") {
    const localAppData = readEnvVar(env, "LOCALAPPDATA", platform)
    if (localAppData !== undefined && win32.isAbsolute(localAppData)) {
      const found = tryCandidate(win32.join(localAppData, "Programs", "@opencode-aidesktop", "opencode-cli.exe"))
      if (found !== null) return found
    }
  }

  // Next consult host detection (still validating it is not an XDG-stripping shim).
  try {
    const hostInfo = defaultDetectHost({ root: resolvedCheckout, platform, env })
    if (hostInfo.binary.status === "found") {
      const found = tryCandidate(hostInfo.binary.path)
      if (found !== null) return found
    }
  } catch {
    // Continue to PATH scan below.
  }

  // Walk PATH entries for native executables only (do not list .cmd wrappers on Windows only to reject them).
  const pathOps = platform === "win32" ? win32 : posix
  const pathValue = readEnvVar(env, "PATH", platform)
  const names =
    platform === "win32"
      ? ["opencode-cli.exe", "opencode.exe"]
      : ["opencode-cli", "opencode"]
  if (pathValue !== undefined) {
    const dirs = pathValue
      .split(pathOps.delimiter)
      .map((dir) => (platform === "win32" ? dir.trim().replace(/^"(.*)"$/, "$1") : dir))
      .filter((dir) => pathOps.isAbsolute(dir) && !LOCAL_PACKAGE_BIN.test(dir))
    for (const dir of dirs) {
      for (const name of names) {
        const found = tryCandidate(pathOps.join(dir, name))
        if (found !== null) return found
      }
    }
  }

  if (rejectedShims.length > 0) {
    return {
      ok: false,
      reason: `Only XDG-stripping launcher/CLI shim found (${rejectedShims.join(", ")}); a real native opencode binary is required (not the XDG-stripping shim).`,
    }
  }
  return {
    ok: false,
    reason: "Native OpenCode binary not found on this host.",
  }
}

/** Validates and deduplicates required CLI shim IDs, throwing on unknown IDs. */
export function validateRequiredCliShimIds(
  ids: readonly string[],
  extraShims?: readonly CliShimDefinition[],
): CliShimId[] {
  const validIds = listCliShims(extraShims).map((entry) => entry.id)
  const validSet = new Set<string>(validIds)
  const unknown: string[] = []
  const out: CliShimId[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    if (!validSet.has(raw)) {
      if (!unknown.includes(raw)) unknown.push(raw)
      continue
    }
    if (!seen.has(raw)) {
      seen.add(raw)
      out.push(raw as CliShimId)
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown required CLI shim id(s): ${unknown.join(", ")}. Valid ids: ${validIds.join(", ")}.`,
    )
  }
  return out
}

/** Validates and deduplicates required native helper IDs, throwing on unknown IDs. */
export function validateRequiredHelperIds(ids: readonly string[]): NativeHelperId[] {
  const validSet = new Set<string>(NATIVE_HELPER_IDS)
  const unknown: string[] = []
  const out: NativeHelperId[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    if (!validSet.has(raw)) {
      if (!unknown.includes(raw)) unknown.push(raw)
      continue
    }
    if (!seen.has(raw)) {
      seen.add(raw)
      out.push(raw as NativeHelperId)
    }
  }
  if (unknown.length > 0) {
    throw new Error(
      `Unknown required native helper id(s): ${unknown.join(", ")}. Valid ids: ${NATIVE_HELPER_IDS.join(", ")}.`,
    )
  }
  return out
}

function defaultRunGit(args: readonly string[], cwd: string): GitCommandResult {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (result.error !== undefined) {
    return { exitCode: 1, stdout: "", stderr: result.error.message }
  }
  return {
    exitCode: result.status === null ? 1 : result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  }
}

async function defaultReexecUpdatedCli(options: {
  readonly checkoutDir: string
  readonly argv: readonly string[]
  readonly env: NodeJS.ProcessEnv
}): Promise<ApplyResult> {
  const { stdout, stderr, exitCode, spawnError } = await new Promise<{
    stdout: string
    stderr: string
    exitCode: number
    spawnError?: string
  }>((resolvePromise) => {
    const child = spawn(process.execPath, [...options.argv], {
      cwd: options.checkoutDir,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    let err = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      out += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      err += chunk
    })
    child.on("error", (error) => {
      resolvePromise({ stdout: out, stderr: err, exitCode: 1, spawnError: error.message })
    })
    child.on("close", (code, signal) => {
      const resolvedCode = typeof code === "number" ? code : 1
      const sigNote = signal !== null ? `terminated by signal ${signal}` : ""
      resolvePromise({
        stdout: out,
        stderr: sigNote.length > 0 ? `${err}\n${sigNote}`.trim() : err,
        exitCode: resolvedCode,
      })
    })
  })

  if (spawnError !== undefined) {
    throw new Error(`Failed to re-execute updated oc-sync CLI: ${capRedactedSingleLine(spawnError)}`)
  }
  const trimmed = stdout.trim()
  if (trimmed.length === 0) {
    const detail = capRedactedSingleLine(stderr.trim() || `exit ${exitCode}`)
    throw new Error(`Updated oc-sync CLI produced empty stdout (${detail}).`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    throw new Error("Updated oc-sync CLI returned invalid JSON.")
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>).ok !== "boolean" ||
    !Array.isArray((parsed as Record<string, unknown>).steps)
  ) {
    throw new Error("Updated oc-sync CLI returned an unexpected ApplyResult shape.")
  }
  return parsed as ApplyResult
}

function defaultRunNpmInstall(checkoutDir: string): CommandOutcome {
  // Never run `npm ci`: it deletes node_modules (including active runtime dependencies and local patches) mid-session.
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm"
  const result = spawnSync(npmBin, ["install", "--ignore-scripts"], {
    cwd: checkoutDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  })
  if (result.error !== undefined) {
    return {
      ok: false,
      detail: capRedactedSingleLine(`npm install --ignore-scripts failed to start: ${result.error.message}`),
    }
  }
  if (result.status !== 0) {
    return {
      ok: false,
      detail: `npm install --ignore-scripts failed (${summarizeSubprocessFailure(result)})`,
    }
  }
  return { ok: true, detail: "Ran in-place npm install --ignore-scripts." }
}

function isFilePathUnderSecrets(raw: string, configDir: string): boolean {
  if (raw.startsWith("file://")) {
    try {
      const fsPath = fileURLToPath(raw)
      return isInsideSecretsDir(fsPath, configDir)
    } catch {
      return false
    }
  }
  if (isAbsolute(raw)) {
    return isInsideSecretsDir(raw, configDir)
  }
  const normalized = raw.replaceAll("\\", "/")
  return normalized.startsWith("secrets/") || normalized.includes("/secrets/")
}

/**
 * Recursively sanitizes a parsed opencode.jsonc object so isolated validation never
 * opens real secret files under `<configDir>/secrets/`, never touches live plugin state,
 * a provider bridge or account logins, and never starts an MCP server.
 */
export function sanitizeConfigForIsolatedCheck(
  value: unknown,
  options: {
    readonly configDir: string
    readonly sandboxRoot: string
    readonly dummySecretPath: string
  },
): unknown {
  const { configDir, sandboxRoot, dummySecretPath } = options
  const resolvedSandbox = resolve(sandboxRoot)
  const fileRefDummySecretPath =
    process.platform === "win32" || /^[A-Za-z]:\\/.test(dummySecretPath) || dummySecretPath.startsWith("\\\\")
      ? dummySecretPath.replaceAll("\\", "/")
      : dummySecretPath

  const rewriteString = (text: string, key?: string): string => {
    let rewritten = text.replace(/\{file:[^}]*\}/g, `{file:${fileRefDummySecretPath}}`)
    if (key !== undefined && SECRET_OPTION_KEYS.has(key)) {
      if (!isAbsolute(rewritten) || !isInsideOrEqual(resolvedSandbox, resolve(rewritten))) {
        return dummySecretPath
      }
      return rewritten
    }
    if (isFilePathUnderSecrets(rewritten, configDir)) {
      return dummySecretPath
    }
    return rewritten
  }

  // One live path always maps to one sandbox path, so plugins that share a file still share it.
  const redirected = new Map<string, string>()
  const redirect = (livePath: string): string => {
    const known = redirected.get(livePath)
    if (known !== undefined) return known
    const target = join(resolvedSandbox, "redirected", String(redirected.size), basename(livePath))
    redirected.set(livePath, target)
    return target
  }

  const walk = (node: unknown, inPlugins: boolean, key?: string): unknown => {
    if (typeof node === "string") {
      if (inPlugins && key !== undefined && LIVE_STATE_OPTION_KEYS.has(key) && isAbsolute(node)) return redirect(node)
      return rewriteString(node, key)
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, inPlugins))
    }
    if (isJsonObject(node)) {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, inPlugins, k)]))
    }
    return node
  }

  if (!isJsonObject(value)) return walk(value, false)
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      const sanitized = walk(item, key === "plugin" || key === "plugins", key)
      return [key, key === "mcp" ? disableMcpServers(sanitized) : sanitized]
    }),
  )
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Direct `mcp` entries switch off with `enabled: false` (omitting `disabled`); entries under `mcp.servers` with `disabled: true` (omitting `enabled`). */
function disableMcpServers(mcp: unknown): unknown {
  if (!isJsonObject(mcp)) return mcp
  const isMcpServerDef = (value: unknown): boolean =>
    isJsonObject(value) && (value.type === "local" || value.type === "remote")
  const withFlag = (
    servers: Record<string, unknown>,
    flag: Record<string, boolean>,
    omitKey: "disabled" | "enabled",
    preserveTimeout = false,
  ) =>
    Object.fromEntries(
      Object.entries(servers).map(([id, server]) => {
        if (preserveTimeout && id === "timeout" && !isMcpServerDef(server)) return [id, server]
        if (!isJsonObject(server)) return [id, server]
        const { [omitKey]: _omitted, ...rest } = server
        return [id, { ...rest, ...flag }]
      }),
    )
  const { servers, ...direct } = mcp
  return {
    ...withFlag(direct, { enabled: false }, "disabled", true),
    ...(servers === undefined ? {} : { servers: isJsonObject(servers) ? withFlag(servers, { disabled: true }, "enabled") : servers }),
  }
}

const MODEL_CHECK_ALLOWED_ENV = new Set([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "SHELL",
  "USER",
  "LOGNAME",
  "USERNAME",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "PATHEXT",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "COMMONPROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
  "OS",
  "PROCESSOR_ARCHITECTURE",
])

/**
 * A complete disposable OpenCode runtime under `sandboxRoot`, in the layout the plugins' runtime-path checks
 * require, with its own home and temp directories (and isolated Windows AppData/LocalAppData, setting empty
 * HOMEDRIVE/HOMEPATH on Windows so libuv does not restore host profile paths) and only safe OS runtime variables
 * inherited (no provider credentials, tokens, or session variables).
 */
export function modelCheckEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  sandboxRoot: string,
  options: { readonly platform?: NodeJS.Platform; readonly tempDir?: string } = {},
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform
  const inherited = Object.fromEntries(
    Object.entries(baseEnv).filter(([key]) => MODEL_CHECK_ALLOWED_ENV.has(key.toUpperCase())),
  )
  const home = join(sandboxRoot, "home")
  const temp = options.tempDir ?? join(sandboxRoot, "tmp")
  const env: NodeJS.ProcessEnv = {
    ...isolatedEnvironment(inherited, sandboxRoot),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_PROJECT_CONFIG: "1",
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase()
    if (upper === "HOMEDRIVE" || upper === "HOMEPATH") delete env[key]
  }
  if (platform === "win32") {
    // Empty rather than omitted: on Windows, libuv restores omitted HOMEDRIVE/HOMEPATH from the parent process.
    env.HOMEDRIVE = ""
    env.HOMEPATH = ""
  }
  return env
}

/** Links what the site's plugins read from the home directory while loading. */
export function linkHomePrerequisites(
  liveHome: string,
  sandboxHome: string,
  links: NonNullable<SyncSite["sandboxHomeLinks"]>,
  options: {
    readonly platform?: NodeJS.Platform
    readonly symlink?: typeof symlinkSync
  } = {},
): void {
  const platform = options.platform ?? process.platform
  const createLink = options.symlink ?? symlinkSync
  for (const { segments, type } of links) {
    const source = resolve(join(liveHome, ...segments))
    // File symlinks need extra rights on Windows; directory junctions work for standard users.
    if (!existsSync(source) || (type === "file" && platform === "win32")) continue
    const target = join(sandboxHome, ...segments)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    createLink(source, target, type === "directory" ? (platform === "win32" ? "junction" : "dir") : "file")
  }
}

function configuredPlugins(config: unknown): readonly { readonly spec: string; readonly options: unknown }[] {
  return readPluginEntries(config)
}

/** The environment of this machine's own service, without any configuration override or session identity inherited from the caller. */
export function buildServiceEnv(baseEnv: NodeJS.ProcessEnv, xdg: {
  readonly configHome: string
  readonly dataHome: string
  readonly stateHome: string
  readonly cacheHome: string
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = stripSessionEnv(baseEnv)
  delete env.OPENCODE_CONFIG
  delete env.OPENCODE_CONFIG_DIR
  delete env.OPENCODE_CONFIG_CONTENT
  env.XDG_CONFIG_HOME = xdg.configHome
  env.XDG_DATA_HOME = xdg.dataHome
  env.XDG_STATE_HOME = xdg.stateHome
  env.XDG_CACHE_HOME = xdg.cacheHome
  return env
}

function canonicalizePluginEntrypoint(raw: string, platform: NodeJS.Platform = process.platform): string {
  const stripped =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1).replace(/\\(["\\])/g, "$1")
      : raw
  let fsPath = stripped
  let isWindowsPath = platform === "win32"
  if (stripped.startsWith("file:")) {
    const isWinUrl = /^file:\/\/\/[A-Za-z]:/i.test(stripped)
    if (isWinUrl) isWindowsPath = true
    try {
      fsPath = fileURLToPath(stripped, { windows: isWindowsPath })
    } catch {
      fsPath = stripped
    }
  } else if (/^[A-Za-z]:[\\/]/.test(stripped) || stripped.startsWith("\\\\")) {
    isWindowsPath = true
  }
  let normalized = fsPath.replaceAll("\\", "/").replace(/\/+$/, "")
  if (isWindowsPath ? /\/index\.ts$/i.test(normalized) : normalized.endsWith("/index.ts")) {
    normalized = normalized.slice(0, -"/index.ts".length).replace(/\/+$/, "")
  }
  return isWindowsPath ? normalized.toLowerCase() : normalized
}

/** What `opencode models --standalone --print-logs` shows went wrong; OpenCode itself exits 0 when a plugin fails. */
export function inspectModelCheckOutput(
  config: unknown,
  stdout: string,
  stderr: string,
  site: SyncSite,
  options: { readonly checkoutDir?: string; readonly platform?: NodeJS.Platform } = {},
): { readonly problems: readonly string[]; readonly pluginCount: number; readonly modelCount: number } {
  const platform = options.platform ?? process.platform
  const problems: string[] = []
  const lines = stderr.split(/\r?\n/)
  const failures = new Set<string>()
  for (const line of lines) {
    if (!line.includes('"failed to load plugin"')) continue
    const [, id = "unknown plugin"] = / (?:plugin\.id|target)=("[^"]*"|\S+)/.exec(line) ?? []
    const [, cause = ""] = /cause="((?:[^"\\]|\\.)*)"/.exec(line) ?? []
    failures.add(cause === "" ? `plugin ${id} failed to load` : `plugin ${id} failed to load: ${cause}`)
  }
  problems.push(...failures)

  const plugins = configuredPlugins(config)
  const startedEntrypoints = new Set<string>()
  for (const line of lines) {
    if (!line.includes('"loading plugin"')) continue
    const match = /(?:^|\s)entrypoint=("(?:[^"\\]|\\.)*"|\S+)/.exec(line)
    if (match?.[1] !== undefined) {
      startedEntrypoints.add(canonicalizePluginEntrypoint(match[1], platform))
    }
  }
  for (const { spec } of plugins) {
    if (!spec.startsWith("file:")) continue
    const expected = canonicalizePluginEntrypoint(spec, platform)
    if (!startedEntrypoints.has(expected)) problems.push(`plugin ${spec} was not loaded`)
  }

  const models = stdout.split(/\r?\n/).filter((line) => /^[^\s/]+\/\S+$/.test(line))
  const expected = expectedModels(plugins, site, options.checkoutDir)
  for (const id of expected.providers) {
    if (!models.some((model) => model.startsWith(`${id}/`))) problems.push(`provider ${id} has no models`)
  }
  const missing = expected.models.filter((model) => !models.includes(model))
  if (missing.length > 0) problems.push(`missing model(s): ${missing.join(", ")}`)
  return { problems, pluginCount: plugins.length, modelCount: models.length }
}

function expectedModels(
  plugins: ReturnType<typeof configuredPlugins>,
  site: SyncSite,
  checkoutDir?: string,
): {
  readonly providers: readonly string[]
  readonly models: readonly string[]
} {
  if (site.accounts?.expectedModels === undefined) return { providers: [], models: [] }
  const splitPluginPaths = resolveSitePluginPaths(site, checkoutDir)
  const basePluginPaths = extendPluginPaths(site.pluginPaths)
  const options = new Map<string, unknown>()
  for (const plugin of plugins) {
    const id = parseSitePluginLocation(plugin.spec, splitPluginPaths, basePluginPaths)?.pluginId
    if (id !== undefined && !options.has(id)) options.set(id, plugin.options)
  }
  return site.accounts.expectedModels(options)
}

/**
 * Validates a staged or live `opencode.jsonc` against the real native OpenCode binary
 * inside a private `0700` temp sandbox with isolated XDG dirs, isolated `cwd`, and
 * sanitized dummy secrets.
 */
export function verifyIsolatedModelLoad(options: {
  readonly site: SyncSite
  readonly configPath: string
  readonly configDir: string
  readonly opencodeBin: string
  readonly checkoutDir?: string
}): CommandOutcome {
  const resolvedBin = resolveNativeOpencodeBinary(options.checkoutDir ?? dirname(options.configDir), {
    probePath: options.opencodeBin,
    stockLauncher: options.site.stockLauncher,
  })
  if (!resolvedBin.ok) {
    return {
      ok: false,
      detail: redactDiagnosticText(`Isolated model load check refused binary: ${resolvedBin.reason}`),
    }
  }

  // Account routing accepts a disposable runtime only under `<tmpdir>/opencode/`, by its real path.
  // Place `sandboxRoot` inside `<sandboxTmp>/opencode/` so redirecting TEMP/TMP/TMPDIR to `sandboxTmp`
  // isolates temp files away from the host profile while keeping the runtime under the child's `<tmpdir>/opencode/`.
  const sandboxParent = join(realpathSync(tmpdir()), "opencode")
  mkdirSync(sandboxParent, { recursive: true, mode: 0o700 })
  const sandboxOuter = mkdtempSync(join(sandboxParent, "oc-sync-model-check-"))
  if (process.platform !== "win32") {
    chmodSync(sandboxOuter, 0o700)
  }
  const sandboxTmp = join(sandboxOuter, "tmp")
  const sandboxRoot = join(sandboxTmp, "opencode", "runtime")
  const scratchConfigDir = join(sandboxRoot, "config", "opencode")
  const sandboxHome = join(sandboxRoot, "home")
  const dummySecretPath = join(sandboxRoot, "dummy-secret")

  try {
    for (const directory of [
      sandboxTmp,
      scratchConfigDir,
      sandboxHome,
      join(sandboxHome, "AppData", "Roaming"),
      join(sandboxHome, "AppData", "Local"),
      ...["data", "state", "cache"].map((name) => join(sandboxRoot, name, "opencode")),
    ]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
    }
    if (options.site.sandboxHomeLinks !== undefined) linkHomePrerequisites(homedir(), sandboxHome, options.site.sandboxHomeLinks)

    writeFileSync(dummySecretPath, "validation-placeholder\n", { encoding: "utf8", mode: 0o600, flag: "wx" })
    if (process.platform !== "win32") {
      chmodSync(dummySecretPath, 0o600)
    }

    const rawText = readSafeTextFile(options.configPath, options.configDir)
    let parsed: unknown
    try {
      parsed = parseJsonc(rawText)
    } catch {
      return {
        ok: false,
        detail: `Isolated model load check failed: ${options.configPath} contains invalid JSON/JSONC syntax.`,
      }
    }
    const sanitized = sanitizeConfigForIsolatedCheck(parsed, {
      configDir: options.configDir,
      sandboxRoot,
      dummySecretPath,
    })
    const sandboxConfigPath = join(scratchConfigDir, "opencode.jsonc")
    writeFileSync(sandboxConfigPath, `${JSON.stringify(sanitized, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    })
    if (process.platform !== "win32") {
      chmodSync(sandboxConfigPath, 0o600)
    }

    // Plugin failures are only logged, and only a private server's log reaches stderr.
    const result = spawnSync(resolvedBin.path, ["models", "--standalone", "--print-logs", "--log-level", "info"], {
      cwd: sandboxRoot,
      env: modelCheckEnvironment(process.env, sandboxRoot, { tempDir: sandboxTmp }),
      encoding: "utf8",
      timeout: MODEL_CHECK_TIMEOUT_MS,
      maxBuffer: MODEL_CHECK_MAX_OUTPUT_BYTES,
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (result.error !== undefined) {
      return {
        ok: false,
        detail: capRedactedSingleLine(
          `Model load check failed to execute ${resolvedBin.path}: ${result.error.message}`,
        ),
      }
    }
    if (result.status !== 0) {
      const summary = summarizeSubprocessFailure(result)
      return {
        ok: false,
        detail: `Staged config failed non-secret \`opencode models\` check (${summary})`,
      }
    }
    const inspected = inspectModelCheckOutput(parsed, result.stdout, result.stderr, options.site, {
      checkoutDir: options.checkoutDir,
    })
    if (inspected.problems.length > 0) {
      return {
        ok: false,
        detail: capRedactedSingleLine(
          `Staged config failed non-secret \`opencode models\` check: ${inspected.problems.join("; ")}`,
          MAX_MODEL_CHECK_DETAIL_CHARS,
        ),
      }
    }
    return {
      ok: true,
      detail: `Staged config passed isolated non-secret \`opencode models\` load check (${inspected.pluginCount} plugin(s), ${inspected.modelCount} model(s)).`,
    }
  } catch (error) {
    return {
      ok: false,
      detail: capRedactedSingleLine(`Isolated model load check failed: ${messageOf(error)}`),
    }
  } finally {
    rmSync(sandboxOuter, { recursive: true, force: true })
  }
}

function defaultRestartService(options: {
  checkoutDir: string
  opencodeBin?: string
  env?: NodeJS.ProcessEnv
  service: LiveServiceStatus
  stockLauncher?: SiteStockLauncher
}): CommandOutcome {
  if (options.service.state === "not-running") {
    return { ok: true, detail: "OpenCode service is not currently running; no restart required." }
  }
  const resolvedBin = resolveNativeOpencodeBinary(
    options.checkoutDir,
    options.opencodeBin !== undefined
      ? { probePath: options.opencodeBin, env: options.env, stockLauncher: options.stockLauncher }
      : { env: options.env, stockLauncher: options.stockLauncher },
  )
  if (!resolvedBin.ok) {
    return {
      ok: false,
      detail: `Cannot restart OpenCode service: ${resolvedBin.reason}`,
    }
  }
  const bin = resolvedBin.path
  try {
    const result = spawnSync(bin, ["service", "restart"], {
      cwd: options.checkoutDir,
      env: options.env ?? process.env,
      encoding: "utf8",
      timeout: SERVICE_RESTART_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    })
    if (result.error !== undefined) {
      return {
        ok: false,
        detail: capRedactedSingleLine(`Failed to run \`${bin} service restart\`: ${result.error.message}`),
      }
    }
    if (result.status !== 0) {
      return {
        ok: false,
        detail: `\`${bin} service restart\` failed (${summarizeSubprocessFailure(result)}).`,
      }
    }
    return { ok: true, detail: `Restarted OpenCode service via \`${bin} service restart\`.` }
  } catch (error) {
    return {
      ok: false,
      detail: capRedactedSingleLine(`Failed to restart OpenCode service: ${messageOf(error)}`),
    }
  }
}

function defaultTouchConfig(configPath: string): void {
  if (!existsSync(configPath)) return
  const now = new Date()
  utimesSync(configPath, now, now)
}

/**
 * The absolute Node program CLI shims start, so they work where PATH lacks it (macOS apps, non-login shells):
 * `binaries.node` from machine.json, else the first on PATH. Undefined leaves the shim to find `node` itself.
 */
export function resolveShimNodePath(manifest: MachineManifest, probes: CompileProbes): string | undefined {
  if (Object.hasOwn(manifest.binaries, "node")) {
    const configured = manifest.binaries.node
    if (!probes.hasBinary(configured)) {
      throw new Error(`There is no Node program at ${configured}; correct binaries.node in machine.json.`)
    }
    return configured
  }
  const found = probes.resolveBinary("node")
  const native = manifest.platform === "win32" ? win32 : posix
  return found !== undefined && native.isAbsolute(found) ? found : undefined
}

function checkDiscoveryConfigGuard(checkoutDir: string): string | null {
  for (const forbidden of ["opencode.json", "opencode.jsonc"]) {
    const forbiddenPath = join(checkoutDir, forbidden)
    if (lstatSync(forbiddenPath, { throwIfNoEntry: false }) !== undefined) {
      return forbiddenPath
    }
  }
  return null
}

export function validateStagedConfigText(stagedText: string, mcpDeniedAgents: readonly string[]): readonly string[] {
  const problems: string[] = []
  let parsed: unknown
  try {
    parsed = parseJsonc(stagedText)
  } catch {
    return ["Staged opencode.jsonc failed JSONC parse: invalid JSON/JSONC syntax."]
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return ["Staged opencode.jsonc root must be a JSON object."]
  }
  const root = parsed as Record<string, unknown>

  if (root.$schema !== EXPECTED_SCHEMA_URL) {
    problems.push(`Staged opencode.jsonc $schema must equal ${EXPECTED_SCHEMA_URL}.`)
  }

  const policies = readPolicies(root)
  if (policies.length === 0 || !isDeepStrictEqual(policies[0], EXPECTED_FIRST_POLICY)) {
    problems.push(
      `Staged opencode.jsonc experimental.policies[0] must be ${JSON.stringify(EXPECTED_FIRST_POLICY)}.`,
    )
  }

  const isMcpServerDef = (value: unknown): boolean =>
    isJsonObject(value) && (value.type === "local" || value.type === "remote")
  const agents = readAgents(root)
  const { servers, ...direct } = isJsonObject(root.mcp) ? root.mcp : {}
  const mcpIds = [
    ...(isJsonObject(servers) ? Object.keys(servers) : []),
    ...Object.entries(direct)
      .filter(([id, val]) => !(id === "timeout" && !isMcpServerDef(val)))
      .map(([id]) => id),
  ]
  for (const name of mcpDeniedAgents) {
    const agent = Object.hasOwn(agents, name) ? agents[name] : {}
    if (isAgentDisabled(agent)) continue
    const { rules, invalid } = readPermissionRules(agent, `agent.${name}`)
    for (const entry of invalid) {
      problems.push(`Staged opencode.jsonc agent.${name}: ${entry.detail}.`)
    }
    for (const id of mcpIds) {
      const denyKey = `${id}_*`
      if (!isActionPatternDenied(rules, denyKey)) {
        problems.push(`Staged opencode.jsonc does not effectively deny agent.${name} permission "${denyKey}".`)
      }
    }
  }

  return problems
}

function servicePackConfigChanged(
  previousConfigText: string | null,
  compiled: CompiledMachine,
  previousState: SyncState | null,
  site: SyncSite,
  checkoutDir?: string,
): boolean {
  const activeServicePacks = compiled.activePacks.filter((id) => compiled.restartClasses[id] === "service")
  if (activeServicePacks.length === 0) return false
  if (previousState === null || previousConfigText === null) return true

  let previousParsed: unknown
  try {
    previousParsed = parseJsonc(previousConfigText)
  } catch {
    return true
  }
  if (typeof previousParsed !== "object" || previousParsed === null || Array.isArray(previousParsed)) {
    return true
  }
  const prevPlugins = configuredPlugins(previousParsed)
  const nextPlugins = configuredPlugins(compiled.config)

  // Map service-class pack IDs to plugin directory names they own.
  const servicePluginNames = new Set<string>()
  for (const id of activeServicePacks) servicePluginNames.add(id)
  for (const id of site.accounts?.servicePlugins ?? []) servicePluginNames.add(id)

  const splitPluginPaths = resolveSitePluginPaths(site, checkoutDir)
  const basePluginPaths = extendPluginPaths(site.pluginPaths)
  const extractServiceEntries = (plugins: readonly { readonly spec: string; readonly options: unknown }[]) =>
    plugins
      .filter(({ spec: url }) => {
        const parsed = parseSitePluginLocation(url, splitPluginPaths, basePluginPaths)
        if (parsed !== null && servicePluginNames.has(parsed.pluginId)) return true
        for (const name of servicePluginNames) {
          if (url.endsWith(`/plugins/v2/${name}`) || url.endsWith(`/${name}`)) return true
        }
        return false
      })
      .map(({ spec, options }) => ({ spec, options: options === undefined ? {} : options }))

  return !isDeepStrictEqual(extractServiceEntries(prevPlugins), extractServiceEntries(nextPlugins))
}

function legacyPluginUrlsMigrated(
  previousConfigText: string | null,
  compiled: CompiledMachine,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): boolean {
  if (previousConfigText === null) return false
  let previousParsed: unknown
  try {
    previousParsed = parseJsonc(previousConfigText)
  } catch {
    return false
  }
  if (typeof previousParsed !== "object" || previousParsed === null || Array.isArray(previousParsed)) {
    return false
  }
  const prevHasLegacy = configuredPlugins(previousParsed).some(
    ({ spec }) => parseSitePluginLocation(spec, pluginPaths, fallbackPluginPaths)?.layout === "legacy",
  )
  if (!prevHasLegacy) return false
  return configuredPlugins(compiled.config).some(
    ({ spec }) => parseSitePluginLocation(spec, pluginPaths, fallbackPluginPaths)?.layout === "workspace",
  )
}

export type ProviderPolicyStatement = {
  readonly action: "provider.use"
  readonly resource: string
  readonly effect: "allow" | "deny"
}

export type AffectedBusySession =
  | { readonly sessionID: string; readonly reason: "denied"; readonly providerID: string; readonly modelID?: string }
  | { readonly sessionID: string; readonly reason: "unreadable"; readonly detail: string }

function policyWildcardMatch(input: string, pattern: string, ignoreCase: boolean): boolean {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")
  if (escaped.endsWith(" .*")) escaped = `${escaped.slice(0, -3)}( .*)?`
  return new RegExp(`^${escaped}$`, ignoreCase ? "si" : "s").test(normalized)
}

/**
 * Extracts normalized `provider.use` policy statements from a parsed OpenCode config
 * (supporting V1 `enabled_providers`/`disabled_providers`, `experimental.policies`, and top-level `policies`).
 * Returns `null` if the config or any policy statement is malformed.
 */
export function extractProviderPolicies(config: unknown): readonly ProviderPolicyStatement[] | null {
  if (!isJsonObject(config)) return null
  const out: ProviderPolicyStatement[] = []

  if (config.enabled_providers !== undefined) {
    if (!Array.isArray(config.enabled_providers)) return null
    const values: string[] = []
    for (const item of config.enabled_providers) {
      if (typeof item !== "string" || item.trim() === "") return null
      values.push(item.trim())
    }
    if (values.length > 0 || config.enabled_providers.length === 0) {
      out.push({ action: "provider.use", resource: "*", effect: "deny" })
      for (const resource of values) {
        out.push({ action: "provider.use", resource, effect: "allow" })
      }
    }
  }

  if (config.disabled_providers !== undefined) {
    if (!Array.isArray(config.disabled_providers)) return null
    for (const item of config.disabled_providers) {
      if (typeof item !== "string" || item.trim() === "") return null
      out.push({ action: "provider.use", resource: item.trim(), effect: "deny" })
    }
  }

  if (config.experimental !== undefined && !isJsonObject(config.experimental)) return null
  const expPolicies = isJsonObject(config.experimental) ? config.experimental.policies : undefined
  if (expPolicies !== undefined && !Array.isArray(expPolicies)) return null
  if (config.policies !== undefined && !Array.isArray(config.policies)) return null

  for (const raw of readPolicies(config)) {
    if (!isJsonObject(raw)) return null
    if (typeof raw.action !== "string" || typeof raw.resource !== "string") return null
    if (raw.effect !== "allow" && raw.effect !== "deny") return null
    if (raw.action === "provider.use") {
      out.push({ action: "provider.use", resource: raw.resource, effect: raw.effect })
    }
  }
  return out
}

/** Evaluates OpenCode's last-match-wins `provider.use` policy decision (default: allow). */
export function isProviderDeniedByPolicies(
  policies: readonly ProviderPolicyStatement[],
  providerID: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const ignoreCase = platform === "win32"
  const matched = policies.findLast((policy) => policyWildcardMatch(providerID, policy.resource, ignoreCase))
  return matched?.effect === "deny"
}

/**
 * Returns true if applying `compiledConfig` over `previousConfigText` could newly deny any
 * provider that was previously allowed (including when live config is absent, unparseable,
 * or lacked a catch-all `provider.use * deny` policy).
 */
export function couldPoliciesNewlyDenyProvider(
  previousConfigText: string | null,
  compiledConfig: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (previousConfigText === null) return true
  let previousParsed: unknown
  try {
    previousParsed = parseJsonc(previousConfigText)
  } catch {
    return true
  }
  const prevPolicies = extractProviderPolicies(previousParsed)
  const nextPolicies = extractProviderPolicies(compiledConfig)
  if (prevPolicies === null || nextPolicies === null) return true
  if (isDeepStrictEqual(prevPolicies, nextPolicies)) return false

  const lastPrevStar = prevPolicies.findLast((policy) => policy.resource === "*")
  const prevDeniesUnlisted = lastPrevStar?.effect === "deny"
  if (!prevDeniesUnlisted) {
    return nextPolicies.some((policy) => policy.effect === "deny")
  }

  for (const stmt of prevPolicies) {
    if (stmt.effect !== "allow") continue
    if (stmt.resource.includes("*") || stmt.resource.includes("?")) {
      const nextMatch = nextPolicies.findLast((policy) => policy.resource === stmt.resource)
      if (nextMatch?.effect !== "allow") return true
      const nextIdx = nextPolicies.lastIndexOf(nextMatch)
      const laterDeny = nextPolicies.slice(nextIdx + 1).some((policy) => policy.effect === "deny")
      if (laterDeny) return true
      continue
    }
    if (
      !isProviderDeniedByPolicies(prevPolicies, stmt.resource, platform) &&
      isProviderDeniedByPolicies(nextPolicies, stmt.resource, platform)
    ) {
      return true
    }
  }
  return false
}

export function evaluateBusySessionsAgainstPolicies(
  serviceStatus: Extract<LiveServiceStatus, { readonly state: "running" }>,
  compiledConfig: unknown,
  platform: NodeJS.Platform = process.platform,
): readonly AffectedBusySession[] {
  if (serviceStatus.busySessions.length === 0) return []
  const nextPolicies = extractProviderPolicies(compiledConfig)
  const modelMap = new Map(
    (serviceStatus.busySessionModels ?? []).map((entry) => [entry.sessionID, entry] as const),
  )
  const affected: AffectedBusySession[] = []
  for (const sessionID of serviceStatus.busySessions) {
    if (nextPolicies === null) {
      affected.push({
        sessionID,
        reason: "unreadable",
        detail: "compiled provider policies could not be parsed",
      })
      continue
    }
    const model = modelMap.get(sessionID)
    if (model === undefined || model.providerID === null) {
      affected.push({
        sessionID,
        reason: "unreadable",
        detail: model?.error ?? "active provider could not be read from the live service",
      })
      continue
    }
    if (isProviderDeniedByPolicies(nextPolicies, model.providerID, platform)) {
      affected.push({
        sessionID,
        reason: "denied",
        providerID: model.providerID,
        ...(model.modelID !== undefined ? { modelID: model.modelID } : {}),
      })
    }
  }
  return affected
}

function summarizeAffectedBusySessions(affected: readonly AffectedBusySession[]): string {
  return affected
    .map((entry) =>
      entry.reason === "denied"
        ? `${entry.sessionID} (provider "${entry.providerID}"${entry.modelID !== undefined ? `, model "${entry.modelID}"` : ""} would be denied)`
        : `${entry.sessionID} (active model unreadable: ${entry.detail})`,
    )
    .join("; ")
}

function collectConfiguredModelsAndProviders(
  compiled: CompiledMachine,
  site: SyncSite,
  checkoutDir: string,
  platform: NodeJS.Platform,
): { readonly providers: readonly string[]; readonly models: readonly string[] } {
  const nextPolicies = extractProviderPolicies(compiled.config)
  const isAllowed = (providerID: string): boolean =>
    nextPolicies === null ? true : !isProviderDeniedByPolicies(nextPolicies, providerID, platform)

  const providers = new Set<string>()
  const models = new Set<string>()

  if (nextPolicies !== null) {
    for (const stmt of nextPolicies) {
      if (stmt.effect === "allow" && !stmt.resource.includes("*") && !stmt.resource.includes("?") && isAllowed(stmt.resource)) {
        providers.add(stmt.resource)
      }
    }
  }
  for (const id of Object.keys(readProviders(compiled.config))) {
    if (isAllowed(id)) providers.add(id)
  }

  const recordModel = (raw: unknown): void => {
    if (typeof raw !== "string") return
    const trimmed = raw.trim()
    const slash = trimmed.indexOf("/")
    if (slash <= 0 || slash === trimmed.length - 1) return
    const providerID = trimmed.slice(0, slash)
    if (!isAllowed(providerID)) return
    providers.add(providerID)
    models.add(trimmed)
  }

  if (isJsonObject(compiled.config)) {
    recordModel(compiled.config.model)
    recordModel(compiled.config.small_model)
  }
  for (const agent of Object.values(readAgents(compiled.config))) {
    if (!isAgentDisabled(agent)) {
      recordModel(agent.model)
    }
  }
  const expected = expectedModels(configuredPlugins(compiled.config), site, checkoutDir)
  for (const providerID of expected.providers) {
    if (isAllowed(providerID)) providers.add(providerID)
  }
  for (const modelRef of expected.models) {
    recordModel(modelRef)
  }

  return {
    providers: [...providers].sort(),
    models: [...models].sort(),
  }
}

function buildHandoffClosingGuidance(options: {
  readonly statePath: string
  readonly logPath: string
  readonly needsDesktop: boolean
  readonly providers: readonly string[]
  readonly models: readonly string[]
}): readonly string[] {
  const lines: string[] = [
    `1. End this turn now (do not start new work in this chat) and wait for the detached handoff to finish applying and restarting the service (state: ${options.statePath}, log: ${options.logPath}).`,
  ]
  let stepNum = 2
  if (options.needsDesktop) {
    lines.push(
      `${stepNum}. Once the handoff finishes, quit and reopen OpenCode Desktop and approve any one-time override trust prompt.`,
    )
    stepNum += 1
  }
  const modelList = options.models.slice(0, 6).join(", ")
  const moreModels = options.models.length > 6 ? ` (+${options.models.length - 6} more)` : ""
  const providerList = options.providers.join(", ")
  const modelHint =
    options.models.length > 0
      ? `configured models: ${modelList}${moreModels}${providerList.length > 0 ? `; providers: ${providerList}` : ""}; OAuth/device logins must be signed in first`
      : providerList.length > 0
        ? `configured providers: ${providerList}; OAuth/device logins must be signed in first`
        : "OAuth/device logins must be signed in first"
  lines.push(
    `${stepNum}. Start a new chat after setup completes (recommended, because default-model setup chats on OpenCode 2.7.0 may have no pre-turn model selection record), or switch the model picker to an active configured model (${modelHint}).`,
  )
  stepNum += 1
  lines.push(`${stepNum}. Run \`oc-sync doctor\` to verify health.`)
  return lines
}

function buildRestartCommand(level: "service" | "desktop" | "service+desktop"): string {
  if (level === "desktop") {
    return "Quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)"
  }
  return "opencode service restart"
}

function mergeRestartReasons(
  parts: readonly (string | null | undefined)[],
  options: { readonly stripBusyDeferred?: boolean } = {},
): string {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const part of parts) {
    if (part === undefined || part === null) continue
    for (const rawSegment of part.split("; ")) {
      const segment = rawSegment.trim()
      if (segment.length === 0) continue
      if (options.stripBusyDeferred === true && BUSY_DEFER_SEGMENT_RE.test(segment)) continue
      if (!seen.has(segment)) {
        seen.add(segment)
        unique.push(segment)
      }
    }
  }
  return unique.join("; ")
}

export function formatLegacyMigrationRollbackCommand(options: {
  readonly platform: NodeJS.Platform
  readonly checkoutDir: string
  readonly liveConfigPath: string
  readonly priorCommit: string | null
  readonly patchApplyScript?: string
  readonly configRollbackCommand?: string
}): string {
  const { platform, checkoutDir, liveConfigPath, priorCommit, patchApplyScript, configRollbackCommand } = options
  if (platform === "win32") {
    const q = quotePowerShellLiteral
    const steps: string[] = [
      priorCommit !== null
        ? `git -C ${q(checkoutDir)} checkout ${q(priorCommit)}`
        : `git -C ${q(checkoutDir)} checkout <pre-workspace-commit>`,
      `npm --prefix ${q(checkoutDir)} ci --ignore-scripts`,
      ...(patchApplyScript !== undefined ? [`npm --prefix ${q(checkoutDir)} run ${patchApplyScript}`] : []),
      configRollbackCommand ?? `Copy-Item -LiteralPath <backup-path> -Destination ${q(liveConfigPath)} -Force`,
      "opencode service restart",
    ]
    return steps.join("; ")
  }
  const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  const commitStep =
    priorCommit !== null
      ? `git -C ${q(checkoutDir)} checkout ${q(priorCommit)}`
      : `git -C ${q(checkoutDir)} checkout <pre-workspace-commit>`
  const patchStep = patchApplyScript === undefined ? "" : `npm --prefix ${q(checkoutDir)} run ${patchApplyScript} && `
  const configStep = configRollbackCommand ?? `restore ${q(liveConfigPath)}`
  return `${commitStep} && npm --prefix ${q(checkoutDir)} ci --ignore-scripts && ${patchStep}${configStep} && opencode service restart`
}

function artifactKey(artifact: ManagedArtifact, platform: NodeJS.Platform = process.platform): string {
  return `${artifact.kind}\0${hostPathKey(artifact.path, platform)}`
}

function mergeManagedArtifacts(
  previous: readonly ManagedArtifact[],
  current: readonly ManagedArtifact[],
  retiredKeys: ReadonlySet<string>,
  platform: NodeJS.Platform = process.platform,
): ManagedArtifact[] {
  const merged = new Map<string, ManagedArtifact>()
  for (const item of previous) {
    const key = artifactKey(item, platform)
    if (!retiredKeys.has(key)) {
      merged.set(key, item)
    }
  }
  for (const item of current) {
    merged.set(artifactKey(item, platform), item)
  }
  return [...merged.values()]
}

function isModuleNotFoundError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") return true
  const msg = messageOf(error)
  return msg.includes("ERR_MODULE_NOT_FOUND") || msg.includes("Cannot find package")
}

export async function applyMachine(options: ApplyOptions): Promise<ApplyResult> {
  const { site } = options
  const patches = patchesOf(site)
  const dryRun = options.dryRun === true
  const hotOnly = options.hotOnly === true
  const restartRequested = options.restart === true
  const noGit = options.noGit === true
  const skipModelCheck = options.skipModelCheck === true
  const allowCrossHost = options.allowCrossHost === true
  const checkoutDir = resolve(options.checkoutDir)
  const toolkitDir = resolve(resolveToolkitDir(site, checkoutDir))
  const hasSplitToolkit = !sameHostPath(toolkitDir, checkoutDir)
  const splitPluginPaths = resolveSitePluginPaths(site, checkoutDir)
  const basePluginPaths = extendPluginPaths(site.pluginPaths)
  const configDir = resolve(options.configDir)
  const hostHomeDir = resolve(options.hostHomeDir ?? homedir())
  const hostEnv = options.env ?? process.env

  const runGit = options.deps?.runGit ?? defaultRunGit
  const runReexec = options.deps?.reexecUpdatedCli ?? defaultReexecUpdatedCli
  const runNpmInstall = options.deps?.runNpmInstall ?? defaultRunNpmInstall
  const runVerifyWorkspaceLinks = options.deps?.verifyWorkspaceLinks ?? defaultVerifyWorkspaceLinks
  const runCheckPatches = options.deps?.checkPatches ?? patches.check
  const runApplyPatches = options.deps?.applyPatches ?? patches.apply
  const runCheckHelpers = options.deps?.checkHelpers ?? checkNativeHelpers
  const runBuildHelpers = options.deps?.buildHelpers ?? buildNativeHelpers
  const runInstallShims = options.deps?.installShims ?? installCliShims
  const runUninstallShims = options.deps?.uninstallShims ?? uninstallCliShims
  const runSyncSkills = options.deps?.syncSkills ?? syncSkills
  const runUninstallSkills = options.deps?.uninstallSkills ?? uninstallSkills
  const runDiffDesktopOverride = options.deps?.diffDesktopOverride ?? diffOverride
  const runInstallDesktopOverride = options.deps?.installDesktopOverride ?? installContextGauge
  const runRemoveDesktopOverride = options.deps?.removeDesktopOverride ?? removeContextGauge
  const runProbeService = options.deps?.probeService ?? probeLiveService
  const runRestartService =
    options.deps?.restartService ??
    ((opts: Parameters<typeof defaultRestartService>[0]) =>
      defaultRestartService({ ...opts, stockLauncher: site.stockLauncher }))
  const runTouchConfig = options.deps?.touchConfig ?? defaultTouchConfig
  const runDetectHost = options.deps?.detectHost ?? defaultDetectHost
  const runScheduleHandoff = options.deps?.scheduleHandoff ?? scheduleDetachedHandoff
  const checkPidAlive = options.deps?.isPidAlive ?? defaultIsPidAlive

  let cachedHostInfo: HostInfo | null | undefined
  const getHostInfo = (): HostInfo | null => {
    if (cachedHostInfo !== undefined) return cachedHostInfo
    try {
      cachedHostInfo = runDetectHost({
        root: checkoutDir,
        ...(site.compatNestedParents !== undefined ? { nestedParents: site.compatNestedParents } : {}),
      })
    } catch {
      cachedHostInfo = null
    }
    return cachedHostInfo
  }
  const getNativeOpencodeBinResolution = (): NativeBinaryResolution =>
    resolveNativeOpencodeBinary(checkoutDir, {
      env: hostEnv,
      ...(options.deps?.detectHost !== undefined ? { detectHost: options.deps.detectHost } : {}),
      ...(site.stockLauncher !== undefined ? { stockLauncher: site.stockLauncher } : {}),
    })
  const getOpencodeVersion = (): string | null => {
    if (options.deps?.detectOpencodeVersion !== undefined) {
      return options.deps.detectOpencodeVersion(checkoutDir)
    }
    const info = getHostInfo()
    return info !== null && info.binary.status === "found" ? info.binary.version : null
  }

  const steps: ApplyStep[] = []
  const errors: string[] = []
  const guidance: string[] = []
  const backups: ApplyBackup[] = []
  let newOptionalPacks: readonly string[] = []

  const failResult = (
    exitCode: 1 | 2,
    state: SyncState | null = null,
    pendingRestart: PendingRestart | null = state?.pendingRestart ?? null,
    activation: ActivationLevel = "none",
  ): ApplyResult => ({
    ok: false,
    exitCode,
    dryRun,
    activation,
    pendingRestart,
    backups,
    steps,
    errors,
    guidance,
    newOptionalPacks,
    state,
    handoffScheduled: false,
  })

  // -------------------------------------------------------------------------
  // Step 1: Preflight (discovery-named root guard + optional git FF + re-exec)
  // -------------------------------------------------------------------------
  const forbiddenPre = checkDiscoveryConfigGuard(checkoutDir)
  if (forbiddenPre !== null) {
    const msg = `Refusing to sync: discovery-named config ${forbiddenPre} exists in checkout root.`
    steps.push({ name: "preflight", status: "failed", detail: msg })
    errors.push(msg)
    guidance.push(`Remove ${forbiddenPre} so OpenCode does not load it as project configuration.`)
    return failResult(EXIT_ERROR)
  }
  steps.push({ name: "preflight", status: "ok", detail: "Checkout root has no discovery-named opencode.json*." })

  let appliedCommit: string | null = null
  if (noGit) {
    if (existsSync(join(checkoutDir, ".git"))) {
      const head = await runGit(["rev-parse", "HEAD"], checkoutDir)
      if (head.exitCode === 0 && head.stdout.trim().length > 0) {
        appliedCommit = head.stdout.trim()
      }
    }
    steps.push({ name: "git-sync", status: "skipped", detail: "Skipped git sync (--no-git)." })
  } else {
    const status = await runGit(["status", "--porcelain"], checkoutDir)
    if (status.exitCode !== 0) {
      const msg = `git status failed in ${checkoutDir}: ${status.stderr.trim() || `exit ${status.exitCode}`}`
      steps.push({ name: "git-sync", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR)
    }
    if (status.stdout.trim().length > 0) {
      const msg = `Checkout ${checkoutDir} has uncommitted changes; commit or stash them before running oc-sync apply.`
      steps.push({ name: "git-sync", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR)
    }

    const fetched = await runGit(["fetch", "origin", "main"], checkoutDir)
    if (fetched.exitCode !== 0) {
      const msg = `git fetch origin main failed: ${fetched.stderr.trim() || `exit ${fetched.exitCode}`}`
      steps.push({ name: "git-sync", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR)
    }

    const ancestor = await runGit(["merge-base", "--is-ancestor", "HEAD", "origin/main"], checkoutDir)
    if (ancestor.exitCode !== 0) {
      const msg = "Checkout HEAD is not an ancestor of origin/main; refusing to fast-forward diverged history."
      steps.push({ name: "git-sync", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR)
    }

    const headRev = await runGit(["rev-parse", "HEAD"], checkoutDir)
    const remoteRev = await runGit(["rev-parse", "origin/main"], checkoutDir)
    if (headRev.exitCode !== 0 || remoteRev.exitCode !== 0) {
      const msg = "Unable to resolve HEAD or origin/main commit hash."
      steps.push({ name: "git-sync", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR)
    }

    const headSha = headRev.stdout.trim()
    const remoteSha = remoteRev.stdout.trim()
    if (headSha === remoteSha) {
      appliedCommit = headSha
      steps.push({ name: "git-sync", status: "ok", detail: `Checkout already at origin/main (${headSha.slice(0, 12)}).` })
    } else if (dryRun) {
      appliedCommit = headSha
      steps.push({
        name: "git-sync",
        status: "planned",
        detail: `Would fast-forward checkout from ${headSha.slice(0, 12)} to ${remoteSha.slice(0, 12)}.`,
      })
    } else {
      const ff = await runGit(["merge", "--ff-only", "origin/main"], checkoutDir)
      if (ff.exitCode !== 0) {
        const msg = `git merge --ff-only origin/main failed: ${ff.stderr.trim() || `exit ${ff.exitCode}`}`
        steps.push({ name: "git-sync", status: "failed", detail: msg })
        errors.push(msg)
        return failResult(EXIT_ERROR)
      }
      appliedCommit = remoteSha
      const gitSyncStep: ApplyStep = {
        name: "git-sync",
        status: "changed",
        detail: `Fast-forwarded checkout to origin/main (${remoteSha.slice(0, 12)}).`,
      }
      steps.push(gitSyncStep)

      // Re-run discovery-named root config guard AFTER merge.
      const forbiddenPost = checkDiscoveryConfigGuard(checkoutDir)
      if (forbiddenPost !== null) {
        const msg = `Refusing to sync after fast-forward: discovery-named config ${forbiddenPost} exists in checkout root.`
        steps.push({ name: "preflight", status: "failed", detail: msg })
        errors.push(msg)
        guidance.push(`Remove ${forbiddenPost} so OpenCode does not load it as project configuration.`)
        return failResult(EXIT_ERROR)
      }

      // Re-enter updated CLI from the fast-forwarded checkout so Steps 2-7 run with the new code.
      if (process.env.OC_SYNC_REEXEC !== "1") {
        const forwardedFlags: string[] = [
          "--checkout-dir",
          checkoutDir,
          "--config-dir",
          configDir,
        ]
        if (options.hostHomeDir !== undefined) forwardedFlags.push("--home-dir", hostHomeDir)
        if (hotOnly) forwardedFlags.push("--hot-only")
        if (restartRequested) forwardedFlags.push("--restart")
        if (options.nonInteractive === true) forwardedFlags.push("--non-interactive")
        if (skipModelCheck) forwardedFlags.push("--skip-model-check")
        if (options.binDir !== undefined) forwardedFlags.push("--bin-dir", resolve(options.binDir))

        const reexecArgv = [
          join(checkoutDir, "scripts", "oc-sync.ts"),
          "apply",
          "--no-git",
          "--json",
          ...forwardedFlags,
        ]
        const reexecEnv: NodeJS.ProcessEnv = {
          ...hostEnv,
          OC_SYNC_REEXEC: "1",
        }
        try {
          const childResult = await runReexec({
            checkoutDir,
            argv: reexecArgv,
            env: reexecEnv,
          })
          const filteredChildSteps = childResult.steps.filter(
            (step) => !(step.name === "git-sync" && step.status === "skipped"),
          )
          return {
            ...childResult,
            steps: [gitSyncStep, ...filteredChildSteps],
          }
        } catch (error) {
          const msg = `Failed to re-execute updated CLI after fast-forward: ${messageOf(error)}`
          steps.push({ name: "git-sync", status: "failed", detail: msg })
          errors.push(msg)
          return failResult(EXIT_ERROR)
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Step 2: Load previous sync-state, migrate machine.json & validate host
  // -------------------------------------------------------------------------
  let previousState: SyncState | null = null
  try {
    previousState = readSyncState(configDir)
  } catch (error) {
    const msg = `Failed to read sync-state.json: ${messageOf(error)}`
    steps.push({ name: "sync-state", status: "failed", detail: msg })
    errors.push(msg)
    if (error instanceof SyncStateSchemaVersionError) {
      guidance.push(
        "Update your checkout to the version that wrote sync-state.json, or review and migrate sync-state.json before retrying.",
      )
      return failResult(EXIT_MIGRATION_REQUIRED)
    }
    return failResult(EXIT_ERROR)
  }

  const manifestFile = machineManifestPath(configDir)
  if (lstatSync(manifestFile, { throwIfNoEntry: false }) === undefined) {
    const msg = `Machine manifest not found at ${manifestFile}.`
    steps.push({ name: "load-manifest", status: "failed", detail: msg })
    errors.push(msg)
    guidance.push("Run `oc-sync init` (or `oc-sync init --from-existing`) to create machine.json.")
    return failResult(EXIT_ERROR, previousState)
  }

  let manifestText: string
  try {
    manifestText = readSafeTextFile(manifestFile, configDir)
  } catch (error) {
    const msg = `Refused to read ${manifestFile}: ${redactDiagnosticText(messageOf(error))}`
    steps.push({ name: "load-manifest", status: "failed", detail: msg })
    errors.push(msg)
    return failResult(EXIT_ERROR, previousState)
  }

  let rawManifest: unknown
  try {
    rawManifest = parseJsonc(manifestText)
  } catch {
    const msg = `Failed to parse ${manifestFile}: invalid JSON/JSONC syntax.`
    steps.push({ name: "load-manifest", status: "failed", detail: msg })
    errors.push(msg)
    return failResult(EXIT_ERROR, previousState)
  }

  let migration: ReturnType<typeof migrateMachineManifest>
  try {
    migration = migrateMachineManifest(rawManifest, {
      site,
      previousKnownPacks: previousState?.knownPacks,
    })
  } catch (error) {
    const msg = messageOf(error)
    steps.push({ name: "migrate-manifest", status: "failed", detail: msg })
    errors.push(msg)
    return failResult(EXIT_ERROR, previousState)
  }

  if (migration.status === "migration-required") {
    steps.push({
      name: "migrate-manifest",
      status: "failed",
      detail: migration.reasons.join("; "),
    })
    errors.push(...migration.reasons)
    guidance.push(...migration.guidance)
    return failResult(EXIT_MIGRATION_REQUIRED, previousState)
  }

  newOptionalPacks = migration.newOptionalPacks
  if (migration.notes.length > 0) {
    guidance.push(...migration.notes)
  }

  const manifest: MachineManifest = migration.manifest

  // Host consistency check (fail closed when manifest targets a different host/user/checkout).
  if (!allowCrossHost) {
    const hostMismatches: string[] = []
    if (manifest.platform !== process.platform) {
      hostMismatches.push(
        `manifest platform ${JSON.stringify(manifest.platform)} does not match host platform ${JSON.stringify(process.platform)}`,
      )
    }
    if (manifest.arch !== process.arch) {
      hostMismatches.push(
        `manifest arch ${JSON.stringify(manifest.arch)} does not match host arch ${JSON.stringify(process.arch)}`,
      )
    }
    if (!sameHostPath(manifest.homeDir, hostHomeDir)) {
      hostMismatches.push(
        `manifest homeDir (${manifest.homeDir}) does not match host homeDir (${hostHomeDir})`,
      )
    }
    if (!sameHostPath(manifest.checkoutDir, checkoutDir)) {
      hostMismatches.push(
        `manifest checkoutDir (${manifest.checkoutDir}) does not match active checkoutDir (${checkoutDir})`,
      )
    }
    const manifestXdg = machinePaths(manifest)
    if (!sameHostPath(manifestXdg.config, configDir)) {
      hostMismatches.push(
        `manifest configDir (${manifestXdg.config}) derived from homeDir/xdg does not match target configDir (${configDir})`,
      )
    }
    const homeStat = statSync(manifest.homeDir, { throwIfNoEntry: false })
    if (homeStat === undefined || !homeStat.isDirectory()) {
      hostMismatches.push(`manifest homeDir (${manifest.homeDir}) does not exist as a directory on this host`)
    }
    if (hostMismatches.length > 0) {
      const msg = `Refusing to apply manifest targeting a different host or checkout: ${hostMismatches.join("; ")}.`
      steps.push({ name: "host-validation", status: "failed", detail: msg })
      errors.push(msg)
      guidance.push(
        `Verify ${manifestFile} belongs to this machine and checkout, or re-run \`oc-sync init\` for this host.`,
      )
      return failResult(EXIT_ERROR, previousState)
    }
  }

  if (migration.status === "migrated") {
    if (dryRun) {
      steps.push({
        name: "migrate-manifest",
        status: "planned",
        detail: `Would migrate ${manifestFile} in place.`,
      })
    } else {
      atomicWriteFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
      steps.push({
        name: "migrate-manifest",
        status: "changed",
        detail: `Migrated ${manifestFile} to current schema.`,
      })
    }
  } else {
    steps.push({ name: "migrate-manifest", status: "ok", detail: "machine.json schema is up to date." })
  }

  // -------------------------------------------------------------------------
  // Step 3: Fail-closed compile, ID validation & staged config pre-validation
  // -------------------------------------------------------------------------
  const accountsBlocked = site.accounts?.blocked?.(manifest.accounts)
  if (accountsBlocked !== undefined) {
    const msg = `Refusing to apply: ${accountsBlocked.reason}`
    steps.push({ name: "compile-config", status: "failed", detail: msg })
    errors.push(msg)
    guidance.push(accountsBlocked.guidance)
    return failResult(EXIT_ERROR, previousState)
  }

  const probes = options.probes ?? createHostProbes({ platform: manifest.platform })
  let compiled: CompiledMachine
  try {
    compiled = compileMachineConfig(manifest, probes, site)
  } catch (error) {
    const problems = error instanceof CompileError ? error.problems : [messageOf(error)]
    const isDrift = isOverrideDriftError(error)
    steps.push({
      name: "compile-config",
      status: "failed",
      detail: problems.join("; "),
    })
    errors.push(...problems)
    if (isDrift) {
      guidance.push(
        `Review overrides in ${manifestFile}: upstream compiled defaults changed and no longer match your expect precondition.`,
      )
      return failResult(EXIT_MIGRATION_REQUIRED, previousState)
    }
    return failResult(EXIT_ERROR, previousState)
  }

  for (const requiredFile of compiled.requiredCheckoutFiles) {
    if (!isRegularFile(requiredFile.path)) {
      const packList = requiredFile.packs.join(", ")
      const msg = `Pack ${packList} requires ${requiredFile.path}, which does not exist.`
      steps.push({ name: "compile-config", status: "failed", detail: msg })
      errors.push(msg)
      const disableHints = requiredFile.packs.map((packId) => `packs.${packId}`).join(" or ")
      guidance.push(`Create ${requiredFile.path} or disable ${disableHints} in ${manifestFile}.`)
      return failResult(EXIT_ERROR, previousState)
    }
  }

  let requiredHelperIds: NativeHelperId[]
  let requestedShimIds: CliShimId[]
  let shimNodePath: string | undefined
  try {
    requiredHelperIds = validateRequiredHelperIds(compiled.requiredHelpers)
    requestedShimIds = validateRequiredCliShimIds([...compiled.requiredCliShims, "oc-sync"], site.extraShims)
    shimNodePath = resolveShimNodePath(manifest, probes)
  } catch (error) {
    const msg = messageOf(error)
    steps.push({ name: "compile-config", status: "failed", detail: msg })
    errors.push(msg)
    return failResult(EXIT_ERROR, previousState)
  }

  // Validate compiled opencode.jsonc structure BEFORE any mutations to shims, skills, helpers, or overrides!
  const preValidationProblems = validateStagedConfigText(compiled.renderedJsonc, site.baseConfig.mcpDeniedAgents)
  if (preValidationProblems.length > 0) {
    steps.push({ name: "opencode-config", status: "failed", detail: preValidationProblems.join("; ") })
    errors.push(...preValidationProblems)
    return failResult(EXIT_ERROR, previousState)
  }

  steps.push({
    name: "compile-config",
    status: "ok",
    detail: `Compiled ${compiled.activePacks.length} active pack(s).`,
  })

  // Precompute four-layer instructions candidate in memory using the resolved CompiledMachine.
  let instructionsBuild: SyncInstructionsBuild
  try {
    instructionsBuild = buildSyncInstructions({
      site,
      compiledMachine: compiled,
      configDir,
      checkoutDir,
    })
  } catch (error) {
    const msg = `Failed to build AGENTS.md instructions: ${messageOf(error)}`
    steps.push({ name: "instructions", status: "failed", detail: msg })
    errors.push(msg)
    return failResult(EXIT_ERROR, previousState)
  }
  const receiptCandidate = renderInstructionReceipt(instructionsBuild, configDir, appliedCommit)
  if (instructionsBuild.legacyMode) {
    guidance.push(
      `AGENTS.md is compiled in transitional legacy mode from ${instructionsBuild.machineSource}. Migrate local host facts to ${join(configDir, "machine-local.md")} to enable synthesized machine and MCP inventory.`,
    )
  } else if (instructionsBuild.inactiveLegacySource !== null) {
    guidance.push(
      `Legacy ${instructionsBuild.inactiveLegacySource} is inactive because ${instructionsBuild.machineSource ?? "modular Layer 4"} takes precedence; remove or archive it when no longer needed.`,
    )
  }

  // -------------------------------------------------------------------------
  // Step 4: Dependencies (npm + patches) and staged model-load validation
  //         Run BEFORE mutating shims, skills, helpers, overrides, or live files!
  // -------------------------------------------------------------------------
  let npmChanged = false
  let patchesChanged = false
  let helpersChanged = false
  let skillsChanged = false
  let desktopOverrideChanged = false

  const managedArtifacts: ManagedArtifact[] = []
  const retiredArtifactKeys = new Set<string>()
  let mutatedArtifacts = false

  const lockfilePath = join(checkoutDir, "package-lock.json")
  const nodeModulesPath = join(checkoutDir, "node_modules")
  const currentLockfileHash = existsSync(lockfilePath) ? sha256SafeFile(lockfilePath, configDir) : null

  const helperHashes: Record<string, string> = {}
  const shimHashes: Record<string, string> = {}
  const skillHashes: Record<string, string> = {}
  const desktopOverrideHashes: Record<string, string> = {}
  let patchesHash: string | null = null
  let configChanged = false
  let configWritten = false
  let instructionsChanged = false
  let instructionsWritten = false
  let instructionsHash: string | null = null
  const compiledConfigHash = sha256Text(compiled.renderedJsonc)

  // Persist partial receipt whenever reconciliation fails AFTER mutating any artifact,
  // so newly installed/updated files are never orphaned without a receipt in sync-state.json.
  const failWithPartialState = (exitCode: 1 | 2): ApplyResult => {
    const partialServicePackChanged =
      configWritten && servicePackConfigChanged(previousConfigText, compiled, previousState, site, checkoutDir)
    const partialLegacyLayoutMigrated =
      configWritten && legacyPluginUrlsMigrated(previousConfigText, compiled, splitPluginPaths, basePluginPaths)
    const anyMutation =
      mutatedArtifacts ||
      retiredArtifactKeys.size > 0 ||
      npmChanged ||
      patchesChanged ||
      helpersChanged ||
      desktopOverrideChanged ||
      configWritten
    if (dryRun || !anyMutation) {
      return failResult(exitCode, previousState)
    }
    const mergedArtifacts = mergeManagedArtifacts(
      previousState?.managedArtifacts ?? [],
      managedArtifacts,
      retiredArtifactKeys,
      manifest.platform,
    )
    const partialHashes: SyncHashes = {
      lockfile: npmChanged ? currentLockfileHash : previousState?.hashes.lockfile ?? null,
      patches: patchesChanged ? patchesHash : previousState?.hashes.patches ?? null,
      compiledConfig: configWritten ? compiledConfigHash : previousState?.hashes.compiledConfig ?? null,
      instructions: instructionsWritten ? instructionsHash : previousState?.hashes.instructions ?? null,
      helpers: { ...(previousState?.hashes.helpers ?? {}), ...helperHashes },
      shims: { ...(previousState?.hashes.shims ?? {}), ...shimHashes },
      skills: { ...(previousState?.hashes.skills ?? {}), ...skillHashes },
      desktopOverrides: { ...(previousState?.hashes.desktopOverrides ?? {}), ...desktopOverrideHashes },
    }
    const prevPending = previousState?.pendingRestart ?? null
    const prevNeedsService =
      prevPending !== null && (prevPending.level === "service" || prevPending.level === "service+desktop")
    const prevNeedsDesktop =
      prevPending !== null && (prevPending.level === "desktop" || prevPending.level === "service+desktop")
    const partialNeedsService =
      prevNeedsService ||
      npmChanged ||
      patchesChanged ||
      helpersChanged ||
      partialServicePackChanged ||
      partialLegacyLayoutMigrated
    const partialNeedsDesktop = prevNeedsDesktop || desktopOverrideChanged
    let partialPendingRestart: PendingRestart | null = prevPending
    if (partialNeedsService || partialNeedsDesktop) {
      const partialLevel: "service" | "desktop" | "service+desktop" =
        partialNeedsService && partialNeedsDesktop
          ? "service+desktop"
          : partialNeedsDesktop
            ? "desktop"
            : "service"
      const reasons: string[] = []
      if (prevPending !== null) reasons.push(prevPending.reason)
      if (npmChanged) reasons.push("npm dependencies were updated before a later step failed")
      if (patchesChanged) reasons.push(`${patches.label} patches were updated before a later step failed`)
      if (helpersChanged) reasons.push("native helpers were rebuilt before a later step failed")
      if (partialServicePackChanged) reasons.push("service-class configuration changed before a later step failed")
      if (partialLegacyLayoutMigrated) reasons.push("plugin URLs migrated from plugins/v2/* to workspace packages/* before a later step failed")
      if (desktopOverrideChanged) reasons.push("Desktop context-gauge override was updated before a later step failed")
      partialPendingRestart = {
        level: partialLevel,
        reason: mergeRestartReasons(reasons, { stripBusyDeferred: true }),
        command: buildRestartCommand(partialLevel),
        busySessions: prevPending?.busySessions ?? [],
      }
    }
    const partialState: SyncState = {
      schemaVersion: SYNC_STATE_SCHEMA_VERSION,
      appliedCommit: previousState?.appliedCommit ?? null,
      installedOpencodeVersion: getOpencodeVersion() ?? previousState?.installedOpencodeVersion ?? null,
      knownPacks: previousState?.knownPacks ?? [],
      hashes: partialHashes,
      pendingRestart: partialPendingRestart,
      managedArtifacts: mergedArtifacts,
    }
    try {
      writeSyncState(configDir, partialState)
      return failResult(exitCode, partialState)
    } catch (writeError) {
      errors.push(`Additionally failed to persist partial sync-state.json: ${messageOf(writeError)}`)
      return failResult(exitCode, previousState)
    }
  }

  // 4a. package-lock.json + node_modules + workspace symlinks
  const linksBefore = runVerifyWorkspaceLinks(checkoutDir)
  const workspaceLinksBroken = linksBefore.configuredWorkspaces && !linksBefore.ok
  const summarizeLinkIssues = (verification: WorkspaceLinksVerification): string => {
    const sample = verification.issues
      .slice(0, 3)
      .map((issue) => `${issue.name} (${issue.status})`)
      .join(", ")
    const more = verification.issues.length > 3 ? ` (+${verification.issues.length - 3} more)` : ""
    return `${sample}${more}`
  }

  if (options.bootstrapNpmInstalled === true && !dryRun) {
    if (options.bootstrapLockfileHash !== undefined && options.bootstrapLockfileHash !== currentLockfileHash) {
      const msg = `package-lock.json drifted during oc-sync bootstrap (${options.bootstrapLockfileHash ? options.bootstrapLockfileHash.slice(0, 12) : "missing"} -> ${currentLockfileHash ? currentLockfileHash.slice(0, 12) : "missing"}); refusing to continue.`
      steps.push({ name: "npm-install", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR, previousState)
    }
    if (workspaceLinksBroken) {
      const msg = `Workspace links remain invalid after oc-sync bootstrap: ${summarizeLinkIssues(linksBefore)}.`
      steps.push({ name: "npm-install", status: "failed", detail: msg })
      errors.push(msg)
      return failResult(EXIT_ERROR, previousState)
    }
    npmChanged = true
    steps.push({
      name: "npm-install",
      status: "changed",
      detail: "Dependencies and workspace links installed by oc-sync bootstrap (npm install --ignore-scripts).",
    })
  } else if (currentLockfileHash === null && !workspaceLinksBroken) {
    steps.push({ name: "npm-install", status: "skipped", detail: "No package-lock.json in checkout." })
  } else {
    const nodeModulesExists = existsSync(nodeModulesPath)
    const lockfileChanged =
      currentLockfileHash !== null && previousState?.hashes.lockfile !== currentLockfileHash
    if (!nodeModulesExists || lockfileChanged || workspaceLinksBroken) {
      const installReason = workspaceLinksBroken
        ? `workspace link(s) invalid: ${summarizeLinkIssues(linksBefore)}`
        : !nodeModulesExists
          ? "node_modules missing"
          : "package-lock.json changed"
      if (dryRun) {
        npmChanged = true
        steps.push({
          name: "npm-install",
          status: "planned",
          detail: `Would run npm install --ignore-scripts (${installReason}).`,
        })
      } else {
        const outcome = await runNpmInstall(checkoutDir)
        if (!outcome.ok) {
          steps.push({ name: "npm-install", status: "failed", detail: outcome.detail })
          errors.push(outcome.detail)
          return failResult(EXIT_ERROR, previousState)
        }
        const postInstallLockfileHash = existsSync(lockfilePath) ? sha256SafeFile(lockfilePath, configDir) : null
        if (currentLockfileHash !== null && postInstallLockfileHash !== currentLockfileHash) {
          const msg = `package-lock.json drifted during npm install --ignore-scripts (${currentLockfileHash.slice(0, 12)} -> ${postInstallLockfileHash ? postInstallLockfileHash.slice(0, 12) : "missing"}); refusing to continue.`
          steps.push({ name: "npm-install", status: "failed", detail: msg })
          errors.push(msg)
          return failResult(EXIT_ERROR, previousState)
        }
        const linksAfter = runVerifyWorkspaceLinks(checkoutDir)
        if (linksAfter.configuredWorkspaces && !linksAfter.ok) {
          const msg = `Workspace links remain invalid after npm install --ignore-scripts: ${summarizeLinkIssues(linksAfter)}.`
          steps.push({ name: "npm-install", status: "failed", detail: msg })
          errors.push(msg)
          return failResult(EXIT_ERROR, previousState)
        }
        npmChanged = true
        steps.push({ name: "npm-install", status: "changed", detail: outcome.detail })
      }
    } else {
      steps.push({
        name: "npm-install",
        status: "ok",
        detail: linksBefore.configuredWorkspaces
          ? `node_modules matches package-lock.json hash and all ${linksBefore.expectedCount} workspace links are valid.`
          : "node_modules matches package-lock.json hash.",
      })
    }
  }

  // 4b. Site patches
  if (!compiled.requiredPatches) {
    steps.push({ name: patches.id, status: "skipped", detail: `No active pack requires ${patches.label} patches.` })
  } else if (site.patches === undefined && options.deps?.checkPatches === undefined) {
    const msg = `Failed to check ${patches.label} patches: an active pack requires local patches, but this site defines none`
    steps.push({ name: patches.id, status: "failed", detail: msg })
    errors.push(msg)
    return failWithPartialState(EXIT_ERROR)
  } else if (dryRun && (!existsSync(nodeModulesPath) || npmChanged)) {
    patchesChanged = true
    steps.push({
      name: patches.id,
      status: "planned",
      detail: !existsSync(nodeModulesPath)
        ? `Would apply ${patches.label} patches after npm install (node_modules is not installed yet).`
        : `Would re-apply ${patches.label} patches after planned npm install.`,
    })
  } else {
    let checkRes: PatchCheckResult
    try {
      checkRes = runCheckPatches(checkoutDir)
    } catch (error) {
      const msg = `Failed to check ${patches.label} patches: ${messageOf(error)}`
      steps.push({ name: patches.id, status: "failed", detail: msg })
      errors.push(msg)
      return failWithPartialState(EXIT_ERROR)
    }
    patchesHash = checkRes.bundleDigest
    if (npmChanged || !checkRes.ok) {
      if (dryRun) {
        patchesChanged = true
        steps.push({
          name: patches.id,
          status: "planned",
          detail: npmChanged
            ? `Would re-apply ${patches.label} patches after npm install.`
            : `Would apply ${patches.label} patches (${checkRes.errors.length} issue(s) detected).`,
        })
      } else {
        try {
          const applied = runApplyPatches(checkoutDir)
          patchesHash = applied.bundleDigest
          patchesChanged = true
          steps.push({
            name: patches.id,
            status: "changed",
            detail: `Applied ${applied.appliedDescriptors.length} ${patches.label} patch descriptor(s).`,
          })
        } catch (error) {
          const msg = `Failed to apply ${patches.label} patches: ${messageOf(error)}`
          steps.push({ name: patches.id, status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
      }
    } else {
      steps.push({ name: patches.id, status: "ok", detail: `${patches.label} patches are up to date.` })
    }
  }

  // 4c. Stage candidate opencode.jsonc (0o600) & run isolated non-secret model-load check
  //     BEFORE backups or mutating shims/skills/helpers/overrides/live config!
  const liveConfigPath = join(configDir, "opencode.jsonc")
  const legacyJsonConfigPath = join(configDir, "opencode.json")

  if (!dryRun) {
    mkdirSync(configDir, { recursive: true })
  }
  const stageDir = existsSync(configDir) ? configDir : tmpdir()
  const stagedConfigPath = join(
    stageDir,
    `.opencode.jsonc.stage.${process.pid}.${randomBytes(6).toString("hex")}`,
  )

  let previousConfigText: string | null = null
  const xdgPaths = machinePaths(manifest)
  let policyGateNeeded = false

  try {
    writeFileSync(stagedConfigPath, compiled.renderedJsonc, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    })
    if (process.platform !== "win32") {
      chmodSync(stagedConfigPath, 0o600)
    }

    const stagedText = readSafeTextFile(stagedConfigPath, configDir)
    const stagedProblems = validateStagedConfigText(stagedText, site.baseConfig.mcpDeniedAgents)
    if (stagedProblems.length > 0) {
      steps.push({ name: "opencode-config", status: "failed", detail: stagedProblems.join("; ") })
      errors.push(...stagedProblems)
      return failWithPartialState(EXIT_ERROR)
    }

    if (!skipModelCheck) {
      const binResolution = getNativeOpencodeBinResolution()
      if (options.deps?.verifyModelLoad === undefined && !binResolution.ok) {
        const msg = `${binResolution.reason} Cannot run isolated \`opencode models\` validation. Install OpenCode or re-run with \`--skip-model-check\`.`
        steps.push({ name: "model-load-check", status: "failed", detail: msg })
        errors.push(msg)
        guidance.push("Install OpenCode CLI/Desktop or pass `--skip-model-check` to bypass live model validation.")
        return failWithPartialState(EXIT_ERROR)
      }
      if (dryRun && (npmChanged || patchesChanged)) {
        const pendingReasons = [
          ...(npmChanged
            ? [!existsSync(nodeModulesPath) ? "node_modules is not installed yet" : "npm install is planned"]
            : []),
          ...(patchesChanged ? [`${patches.label} patches are planned`] : []),
        ]
        steps.push({
          name: "model-load-check",
          status: "planned",
          detail: `Deferred isolated \`opencode models\` load check during dry-run because ${pendingReasons.join(" and ")}; it will run automatically during \`oc-sync apply\` once dependencies and patches are ready.`,
        })
      } else if (options.deps?.verifyModelLoad !== undefined) {
        const modelCheck = await options.deps.verifyModelLoad({
          configPath: stagedConfigPath,
          configDir,
          opencodeBin: binResolution.ok ? binResolution.path : "opencode",
        })
        if (!modelCheck.ok) {
          const detail = capRedactedSingleLine(modelCheck.detail)
          steps.push({ name: "model-load-check", status: "failed", detail })
          errors.push(detail)
          return failWithPartialState(EXIT_ERROR)
        }
        steps.push({ name: "model-load-check", status: "ok", detail: capRedactedSingleLine(modelCheck.detail) })
      } else if (binResolution.ok) {
        const modelCheck = verifyIsolatedModelLoad({
          site,
          configPath: stagedConfigPath,
          configDir,
          opencodeBin: binResolution.path,
          checkoutDir,
        })
        if (!modelCheck.ok) {
          steps.push({ name: "model-load-check", status: "failed", detail: modelCheck.detail })
          errors.push(modelCheck.detail)
          return failWithPartialState(EXIT_ERROR)
        }
        steps.push({ name: "model-load-check", status: "ok", detail: modelCheck.detail })
      }
    } else {
      steps.push({
        name: "model-load-check",
        status: "skipped",
        detail: "Skipped model load check (--skip-model-check).",
      })
    }

    // -------------------------------------------------------------------------
    // Step 4d: Pre-write provider policy gate & detached idle-wait handoff
    //          Runs BEFORE Step 5 backups and Step 6b-6f live mutations so
    //          opencode.jsonc, AGENTS.md, sync-state.json, shims, skills, and
    //          overrides remain untouched when held or handed off (earlier
    //          manifest migration and checkout dependency/patch preparation may
    //          already have run).
    // -------------------------------------------------------------------------
    const legacyJsonStat = lstatSync(legacyJsonConfigPath, { throwIfNoEntry: false })
    previousConfigText = isRegularFile(liveConfigPath)
      ? readSafeTextFile(liveConfigPath, configDir)
      : isRegularFile(legacyJsonConfigPath)
        ? readSafeTextFile(legacyJsonConfigPath, configDir)
        : null

    if (!dryRun && options.fromHandoffWorker !== true) {
      const existingHandoff = inspectSyncHandoff(configDir, { isPidAlive: checkPidAlive })
      if (existingHandoff.state === "active" && existingHandoff.handoff.pid !== process.pid) {
        const msg =
          `A detached oc-sync handoff is already ${existingHandoff.handoff.status} ` +
          `(pid ${existingHandoff.handoff.pid}, state: ${existingHandoff.path}, log: ${existingHandoff.handoff.logPath}).`
        steps.push({ name: "handoff", status: "failed", detail: msg })
        errors.push(msg)
        guidance.push(
          `Wait for pid ${existingHandoff.handoff.pid} to finish or inspect ${existingHandoff.handoff.logPath} before re-running oc-sync apply.`,
        )
        return failResult(EXIT_ERROR, previousState)
      }
    }

    policyGateNeeded = couldPoliciesNewlyDenyProvider(previousConfigText, compiled.config, manifest.platform)
    const callerSessionId = readEnvVar(hostEnv, "OPENCODE_SESSION_ID", manifest.platform)?.trim()
    const shouldPreProbe = policyGateNeeded || (restartRequested && !hotOnly && callerSessionId !== undefined)

    if (shouldPreProbe) {
      const preServiceStatus = await runProbeService({
        stateDir: xdgPaths.state,
        checkoutDir,
        configDir,
        ...(policyGateNeeded ? { includeBusySessionModels: true } : {}),
      })
      const callerInBusySessions =
        callerSessionId !== undefined &&
        preServiceStatus.state === "running" &&
        preServiceStatus.busySessions.includes(callerSessionId)

      if (policyGateNeeded && preServiceStatus.state === "unreachable") {
        const msg =
          `Refusing to write provider policy changes before live service status can be verified: ` +
          `OpenCode service is unreachable (${redactDiagnosticText(preServiceStatus.reason)}).`
        steps.push({ name: "provider-policy-gate", status: "failed", detail: msg })
        errors.push(msg)
        guidance.push(
          "Verify the OpenCode service is healthy or stopped (inspect opencode.log), then re-run `oc-sync apply`.",
        )
        return failResult(EXIT_ERROR, previousState)
      }

      const policyAffected =
        policyGateNeeded && preServiceStatus.state === "running"
          ? evaluateBusySessionsAgainstPolicies(preServiceStatus, compiled.config, manifest.platform)
          : []

      let preNeedsService = false
      let preNeedsDesktop = false
      const preActivationReasons: string[] = []
      if (restartRequested && !hotOnly && callerInBusySessions) {
        const preExistingConfigHash = isRegularFile(liveConfigPath) ? sha256SafeFile(liveConfigPath, configDir) : null
        const preConfigWillChange = preExistingConfigHash !== compiledConfigHash || legacyJsonStat !== undefined
        const preServicePackChanged =
          preConfigWillChange && servicePackConfigChanged(previousConfigText, compiled, previousState, site, checkoutDir)
        const preLegacyMigrated =
          preConfigWillChange && legacyPluginUrlsMigrated(previousConfigText, compiled, splitPluginPaths, basePluginPaths)

        let preHelpersWillChange = false
        if (requiredHelperIds.length > 0) {
          try {
            const helperPreCheck = await runCheckHelpers({
              checkoutDir,
              ...(toolkitDir !== checkoutDir ? { toolkitDir } : {}),
              ...(site.pageNotifier !== undefined ? { pageNotifier: site.pageNotifier } : {}),
              platform: manifest.platform,
              arch: manifest.arch,
              surface: manifest.surface,
              ids: requiredHelperIds,
            })
            preHelpersWillChange = helperPreCheck.helpers.some(
              (entry) => entry.status !== "up-to-date" && entry.status !== "not-applicable",
            )
          } catch (error) {
            if (dryRun && !existsSync(nodeModulesPath) && isModuleNotFoundError(error)) {
              preHelpersWillChange = true
            }
          }
        }

        const prevPendingPre = previousState?.pendingRestart ?? null
        const prevNeedsServicePre =
          prevPendingPre?.level === "service" || prevPendingPre?.level === "service+desktop"
        const prevNeedsDesktopPre =
          prevPendingPre?.level === "desktop" || prevPendingPre?.level === "service+desktop"

        let preDesktopWillChange = false
        const prevDesktopArtifactPre = (previousState?.managedArtifacts ?? []).find(
          (artifact) => artifact.kind === "desktop-override" && artifact.id === "context-gauge",
        )
        if (compiled.requiredDesktopOverrides.includes("context-gauge")) {
          const preOverrideSourceDir =
            site.pluginPaths !== undefined && Object.hasOwn(site.pluginPaths, "context-gauge")
              ? join(pluginDir(checkoutDir, "context-gauge", undefined, extendPluginPaths(site.pluginPaths)), "gui")
              : join(pluginDir(toolkitDir, "context-gauge"), "gui")
          const preOverrideTarget = resolve(defaultOverrideTarget(manifest.platform, hostEnv, manifest.homeDir))
          try {
            const preDiff = runDiffDesktopOverride(preOverrideSourceDir, preOverrideTarget, {
              legacyMarkers: site.legacyOwners?.contextGaugeMarkers,
            })
            preDesktopWillChange = !preDiff.installed
          } catch {
            preDesktopWillChange = true
          }
        } else if (prevDesktopArtifactPre !== undefined) {
          preDesktopWillChange = true
        }

        preNeedsService =
          prevNeedsServicePre ||
          npmChanged ||
          patchesChanged ||
          preHelpersWillChange ||
          preServicePackChanged ||
          preLegacyMigrated
        preNeedsDesktop = prevNeedsDesktopPre || preDesktopWillChange

        const rawReasons: string[] = []
        if (npmChanged) rawReasons.push("Dependencies were updated via npm install.")
        if (patchesChanged) rawReasons.push(`${patches.label} patches were applied.`)
        if (preHelpersWillChange) rawReasons.push("Native helpers require rebuild.")
        if (preServicePackChanged) rawReasons.push("A service-level pack configuration changed.")
        if (preLegacyMigrated) rawReasons.push("Plugin URLs migrated from plugins/v2/* to workspace packages/*.")
        if (prevNeedsServicePre && prevPendingPre !== null) {
          const merged = mergeRestartReasons([prevPendingPre.reason], { stripBusyDeferred: true })
          if (merged.length > 0) rawReasons.push(merged)
        }
        if (preDesktopWillChange) {
          rawReasons.push("Desktop override changed (restart Desktop and approve the one-time override trust prompt).")
        }
        if (prevNeedsDesktopPre && prevPendingPre !== null) {
          const merged = mergeRestartReasons([prevPendingPre.reason], { stripBusyDeferred: true })
          if (merged.length > 0) rawReasons.push(merged)
        }
        for (const reason of rawReasons) {
          if (reason.trim().length > 0 && !preActivationReasons.includes(reason)) {
            preActivationReasons.push(reason)
          }
        }
      }

      const shouldScheduleHandoff =
        restartRequested &&
        !hotOnly &&
        callerInBusySessions &&
        (policyAffected.length > 0 || preNeedsService)

      if (shouldScheduleHandoff && callerSessionId !== undefined) {
        const plannedActivation: ActivationLevel =
          preNeedsService && preNeedsDesktop
            ? "service+desktop"
            : preNeedsService
              ? "service"
              : preNeedsDesktop
                ? "desktop"
                : "reload"
        const handoffReason =
          policyAffected.length > 0
            ? `provider policy changes affect active session(s): ${summarizeAffectedBusySessions(policyAffected)}`
            : "service restart is required while caller chat session is active"
        const handoffRequiredActivation: HandoffRequiredActivation = {
          service: preNeedsService,
          desktop: preNeedsDesktop,
          reasons: preActivationReasons,
        }

        if (dryRun) {
          steps.push({
            name: "handoff",
            status: "planned",
            detail: `Would schedule a detached idle-wait handoff worker leaving live configuration and managed artifacts (opencode.jsonc, AGENTS.md, sync-state.json, shims, skills, overrides) unchanged until all active sessions are idle (${handoffReason}).`,
          })
          steps.push({
            name: "activation",
            status: "planned",
            detail: `Would activate changes (${plannedActivation}) via detached idle-wait handoff once all sessions are idle.`,
          })
          guidance.push(
            "Run `oc-sync apply --restart` (without `--dry-run`) to schedule the detached idle-wait handoff, then end the turn so it can apply and restart once idle.",
          )
          return {
            ok: true,
            exitCode: EXIT_OK,
            dryRun: true,
            activation: plannedActivation,
            pendingRestart: previousState?.pendingRestart ?? null,
            backups,
            steps,
            errors,
            guidance,
            newOptionalPacks,
            state: previousState,
            handoffScheduled: false,
          }
        }

        const scheduled = await runScheduleHandoff({
          checkoutDir,
          configDir,
          stateDir: xdgPaths.state,
          hostHomeDir,
          ...(options.binDir !== undefined ? { binDir: resolve(options.binDir) } : {}),
          skipModelCheck,
          triggerSessionId: callerSessionId,
          requiredActivation: handoffRequiredActivation,
          env: hostEnv,
          ...(options.workerEntrypoint !== undefined ? { workerEntrypoint: options.workerEntrypoint } : {}),
          isPidAlive: checkPidAlive,
        })
        if (!scheduled.ok) {
          steps.push({ name: "handoff", status: "failed", detail: scheduled.error })
          errors.push(scheduled.error)
          return failResult(EXIT_ERROR, previousState)
        }

        const { providers, models } = collectConfiguredModelsAndProviders(
          compiled,
          site,
          checkoutDir,
          manifest.platform,
        )
        const prepNotes: string[] = []
        if (migration.status === "migrated") prepNotes.push("manifest migration")
        if (npmChanged) prepNotes.push("checkout dependencies")
        if (patchesChanged) prepNotes.push(`${patches.label} patches`)
        const prepSuffix =
          prepNotes.length > 0 ? ` (earlier ${prepNotes.join(" and ")} preparation already ran)` : ""
        steps.push({
          name: "handoff",
          status: "changed",
          detail:
            `Scheduled detached idle-wait handoff worker (pid ${scheduled.handoff.pid}, state: ${scheduled.statePath}, log: ${scheduled.handoff.logPath}); ` +
            `live configuration and managed artifacts (opencode.jsonc, AGENTS.md, sync-state.json, shims, skills, overrides) were left unchanged${prepSuffix} (${handoffReason}).`,
        })
        guidance.push(
          ...buildHandoffClosingGuidance({
            statePath: scheduled.statePath,
            logPath: scheduled.handoff.logPath,
            needsDesktop: preNeedsDesktop,
            providers,
            models,
          }),
        )
        return {
          ok: true,
          exitCode: EXIT_OK,
          dryRun: false,
          activation: plannedActivation,
          pendingRestart: previousState?.pendingRestart ?? null,
          backups,
          steps,
          errors,
          guidance,
          newOptionalPacks,
          state: previousState,
          handoffScheduled: true,
          handoff: scheduled.handoff,
        }
      }

      if (policyGateNeeded && policyAffected.length > 0) {
        const affectedSummary = summarizeAffectedBusySessions(policyAffected)
        const prepNotes: string[] = []
        if (migration.status === "migrated") prepNotes.push("manifest migration")
        if (npmChanged) prepNotes.push("checkout dependencies")
        if (patchesChanged) prepNotes.push(`${patches.label} patches`)
        const prepNote =
          prepNotes.length > 0 ? ` Earlier ${prepNotes.join(" and ")} preparation may already have run.` : ""
        const msg =
          `Refusing to write provider policy changes while active session(s) would lose provider access: ${affectedSummary}. ` +
          `Live configuration and managed artifacts (opencode.jsonc, AGENTS.md, sync-state.json, shims, skills, overrides) were not modified.${prepNote}`
        steps.push({ name: "provider-policy-gate", status: "failed", detail: msg })
        errors.push(msg)
        if (callerInBusySessions) {
          guidance.push(
            "Run `oc-sync apply --restart` to schedule a detached idle-wait handoff, or run `oc-sync apply` from an external terminal once all sessions are idle.",
          )
        } else {
          guidance.push(
            "Wait for the affected session(s) to become idle and run `oc-sync apply` from an external terminal, or run `oc-sync apply --restart` from inside the active chat to schedule a detached idle-wait handoff.",
          )
        }
        return failResult(EXIT_ERROR, previousState)
      }

      if (policyGateNeeded) {
        steps.push({
          name: "provider-policy-gate",
          status: "ok",
          detail:
            preServiceStatus.state === "running"
              ? preServiceStatus.busySessions.length === 0
                ? "Provider policy gate passed (0 busy sessions)."
                : `Provider policy gate passed (${preServiceStatus.busySessions.length} busy session(s) use allowed providers).`
              : "Provider policy gate passed (OpenCode service is not running).",
        })
      }
    }

    // -------------------------------------------------------------------------
    // Step 4e: Native helpers (checkout-only build) + pre-write policy re-check
    //          Runs BEFORE Step 5 backups and Step 6b-6f live mutations so a
    //          late mid-apply policy refusal leaves opencode.jsonc, AGENTS.md,
    //          sync-state.json, backups, shims, skills, and overrides untouched.
    // -------------------------------------------------------------------------
    if (requiredHelperIds.length === 0) {
      steps.push({ name: "native-helpers", status: "skipped", detail: "No native helpers required for this host." })
    } else {
      let helperCheckPlanned = false
      let checkRes: Awaited<ReturnType<typeof checkNativeHelpers>> | null = null
      try {
        checkRes = await runCheckHelpers({
          checkoutDir,
          ...(toolkitDir !== checkoutDir ? { toolkitDir } : {}),
          ...(site.pageNotifier !== undefined ? { pageNotifier: site.pageNotifier } : {}),
          platform: manifest.platform,
          arch: manifest.arch,
          surface: manifest.surface,
          ids: requiredHelperIds,
        })
      } catch (error) {
        if (dryRun && !existsSync(nodeModulesPath) && isModuleNotFoundError(error)) {
          helperCheckPlanned = true
          helpersChanged = true
          steps.push({
            name: "native-helpers",
            status: "planned",
            detail: "Would check/build native helpers after npm install.",
          })
        } else {
          const msg = `Failed to check native helper(s): ${messageOf(error)}`
          steps.push({ name: "native-helpers", status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
      }

      if (!helperCheckPlanned && checkRes !== null) {
        const staleIds: NativeHelperId[] = []
        for (const entry of checkRes.helpers) {
          if (entry.status === "up-to-date") {
            const digest = entry.binarySha256 ?? entry.sourceSha256
            if (digest !== null) helperHashes[entry.id] = digest
          } else if (entry.status !== "not-applicable") {
            staleIds.push(entry.id)
          }
        }
        if (staleIds.length === 0) {
          steps.push({ name: "native-helpers", status: "ok", detail: "All required native helpers are up to date." })
        } else if (dryRun) {
          helpersChanged = true
          steps.push({
            name: "native-helpers",
            status: "planned",
            detail: `Would build native helper(s): ${staleIds.join(", ")}.`,
          })
        } else {
          const built = await runBuildHelpers({
            checkoutDir,
            ...(toolkitDir !== checkoutDir ? { toolkitDir } : {}),
            ...(site.pageNotifier !== undefined ? { pageNotifier: site.pageNotifier } : {}),
            platform: manifest.platform,
            arch: manifest.arch,
            surface: manifest.surface,
            ids: staleIds,
          })
          for (const entry of built.helpers) {
            const digest = entry.binarySha256 ?? entry.sourceSha256
            if (digest !== null) helperHashes[entry.id] = digest
            if (entry.built) helpersChanged = true
          }
          if (!built.ok) {
            const failedDetails = built.helpers
              .filter((h) => h.status !== "up-to-date" && h.status !== "not-applicable")
              .map((h) => `${h.id}: ${h.detail}`)
            const msg = `Failed to build native helper(s): ${failedDetails.join("; ")}`
            steps.push({ name: "native-helpers", status: "failed", detail: msg })
            errors.push(msg)
            return failWithPartialState(EXIT_ERROR)
          }
          steps.push({
            name: "native-helpers",
            status: helpersChanged ? "changed" : "ok",
            detail: helpersChanged
              ? `Built native helper(s): ${built.helpers.filter((h) => h.built).map((h) => h.id).join(", ")}.`
              : "All required native helpers are up to date.",
          })
        }
      }
    }

    const preWriteConfigHash = isRegularFile(liveConfigPath) ? sha256SafeFile(liveConfigPath, configDir) : null
    const preWriteNeedsConfigSwap = preWriteConfigHash !== compiledConfigHash || legacyJsonStat !== undefined
    if (policyGateNeeded && !dryRun && preWriteNeedsConfigSwap) {
      const recheckService = await runProbeService({
        stateDir: xdgPaths.state,
        checkoutDir,
        configDir,
        includeBusySessionModels: true,
      })
      if (recheckService.state === "unreachable") {
        const msg =
          `Refusing to write ${liveConfigPath}: OpenCode service became unreachable before live writes ` +
          `(${redactDiagnosticText(recheckService.reason)}). ` +
          `Live configuration and managed artifacts (opencode.jsonc, AGENTS.md, sync-state.json, shims, skills, overrides) were not modified.`
        steps.push({ name: "provider-policy-gate", status: "failed", detail: msg })
        errors.push(msg)
        guidance.push("Verify the OpenCode service is healthy or stopped, then re-run `oc-sync apply`.")
        return failResult(EXIT_ERROR, previousState)
      }
      if (recheckService.state === "running") {
        const recheckAffected = evaluateBusySessionsAgainstPolicies(
          recheckService,
          compiled.config,
          manifest.platform,
        )
        if (recheckAffected.length > 0) {
          const msg =
            `Refusing to write ${liveConfigPath}: active session(s) started mid-apply using a denied or unreadable provider ` +
            `(${summarizeAffectedBusySessions(recheckAffected)}). ` +
            `Live configuration and managed artifacts (opencode.jsonc, AGENTS.md, sync-state.json, shims, skills, overrides) were not modified.`
          steps.push({ name: "provider-policy-gate", status: "failed", detail: msg })
          errors.push(msg)
          guidance.push(
            "Wait for the affected session(s) to become idle and re-run `oc-sync apply`, or run `oc-sync apply --restart` from inside the active chat to schedule a detached idle-wait handoff.",
          )
          return failResult(EXIT_ERROR, previousState)
        }
      }
    }

    // -------------------------------------------------------------------------
    // Step 5: Automatic private pre-cutover backups (safe symlink inspection)
    // -------------------------------------------------------------------------
    const backupDir = join(configDir, "backups", "pre-cutover")

    const legacyMigrationWillOccur =
      previousConfigText !== null &&
      sha256Text(previousConfigText) !== compiledConfigHash &&
      legacyPluginUrlsMigrated(previousConfigText, compiled, splitPluginPaths, basePluginPaths)

    const liveConfigExistedBeforeApply = lstatSync(liveConfigPath, { throwIfNoEntry: false }) !== undefined
    let legacyJsonPresent = false
    let legacyJsonWasSymlink = false
    let legacyJsonLinkTarget: string | null = null
    let legacyJsonHash: string | null = null
    let legacyJsonBackup: ApplyBackup | undefined

    const maybeBackup = (
      originalPath: string,
      nextContent: string,
      previousManagedHash: string | null | undefined,
      backupFilename: string,
      forceBackup = false,
    ): void => {
      const st = lstatSync(originalPath, { throwIfNoEntry: false })
      if (st === undefined) return

      if (st.isSymbolicLink()) {
        const rawTarget = readlinkSync(originalPath)
        const resolvedTarget = resolve(dirname(originalPath), rawTarget)
        if (isInsideSecretsDir(resolvedTarget, configDir)) {
          throw new Error(
            `Refusing to cut over ${originalPath}: symlink points inside secrets directory (${resolvedTarget}).`,
          )
        }
        assertPathOutsideSecrets(originalPath, configDir)
        const targetStat = statSync(originalPath, { throwIfNoEntry: false })
        if (targetStat !== undefined && !targetStat.isFile()) {
          throw new Error(
            `Refusing to cut over ${originalPath}: symlink target ${resolvedTarget} is not a regular file.`,
          )
        }
        if (!dryRun) {
          assertSafeBackupDir(backupDir, configDir)
        }
        const record = createPrivateBackup(originalPath, backupDir, backupFilename, {
          configDir,
          dryRun,
          platform: manifest.platform,
        })
        backups.push(record)
        return
      }

      if (!st.isFile()) {
        throw new Error(`Refusing to replace ${originalPath}: path exists and is not a regular file.`)
      }

      const currentHash = sha256SafeFile(originalPath, configDir)
      const nextHash = sha256Text(nextContent)
      if (currentHash === nextHash) return
      if (
        !forceBackup &&
        typeof previousManagedHash === "string" &&
        previousManagedHash.length > 0 &&
        currentHash === previousManagedHash
      ) {
        return
      }
      if (!dryRun) {
        assertSafeBackupDir(backupDir, configDir)
      }
      const record = createPrivateBackup(originalPath, backupDir, backupFilename, {
        configDir,
        dryRun,
        platform: manifest.platform,
      })
      backups.push(record)
    }

    try {
      maybeBackup(
        liveConfigPath,
        compiled.renderedJsonc,
        previousState?.hashes.compiledConfig,
        "opencode.jsonc",
        legacyMigrationWillOccur,
      )
      if (legacyJsonStat !== undefined) {
        if (legacyJsonStat.isSymbolicLink()) {
          const rawTarget = readlinkSync(legacyJsonConfigPath)
          const resolvedTarget = resolve(dirname(legacyJsonConfigPath), rawTarget)
          if (isInsideSecretsDir(resolvedTarget, configDir)) {
            throw new Error(
              `Refusing to retire ${legacyJsonConfigPath}: symlink points inside secrets directory (${resolvedTarget}).`,
            )
          }
          assertPathOutsideSecrets(legacyJsonConfigPath, configDir)
          const targetStat = statSync(legacyJsonConfigPath, { throwIfNoEntry: false })
          if (targetStat !== undefined && !targetStat.isFile()) {
            throw new Error(
              `Refusing to retire ${legacyJsonConfigPath}: symlink target ${resolvedTarget} is not a regular file.`,
            )
          }
        } else if (!legacyJsonStat.isFile()) {
          throw new Error(
            `Refusing to retire ${legacyJsonConfigPath}: path exists and is not a regular file.`,
          )
        } else {
          assertPathOutsideSecrets(legacyJsonConfigPath, configDir)
        }
        if (!dryRun) {
          assertSafeBackupDir(backupDir, configDir)
        }
        legacyJsonWasSymlink = legacyJsonStat.isSymbolicLink()
        if (legacyJsonWasSymlink) {
          legacyJsonLinkTarget = readlinkSync(legacyJsonConfigPath)
        } else {
          legacyJsonHash = sha256SafeFile(legacyJsonConfigPath, configDir)
        }
        const rawLegacyJsonBackup = createPrivateBackup(legacyJsonConfigPath, backupDir, "opencode.json", {
          configDir,
          dryRun,
          platform: manifest.platform,
        })
        const legacyJsonRollback = liveConfigExistedBeforeApply
          ? rawLegacyJsonBackup.rollbackCommand
          : manifest.platform === "win32"
            ? `${rawLegacyJsonBackup.rollbackCommand}; if ($?) { Remove-Item -LiteralPath ${quotePowerShellLiteral(liveConfigPath)} -Force -ErrorAction SilentlyContinue }`
            : `${rawLegacyJsonBackup.rollbackCommand} && rm -f '${liveConfigPath.replaceAll("'", "'\\''")}'`
        legacyJsonBackup = { ...rawLegacyJsonBackup, rollbackCommand: legacyJsonRollback }
        backups.push(legacyJsonBackup)
        legacyJsonPresent = true
        if (dryRun) {
          guidance.push(
            `Legacy ${legacyJsonConfigPath} will be backed up and retired in favor of ${liveConfigPath}. Rollback: ${legacyJsonBackup.rollbackCommand}`,
          )
        }
      }
      if (legacyMigrationWillOccur) {
        const configBackup =
          backups.find((b) => sameHostPath(b.original, liveConfigPath, manifest.platform)) ??
          legacyJsonBackup
        const priorCommit = previousState?.appliedCommit ?? null
        const rollbackCmd = formatLegacyMigrationRollbackCommand({
          platform: manifest.platform,
          checkoutDir,
          liveConfigPath,
          priorCommit,
          patchApplyScript: site.patches?.applyScript,
          configRollbackCommand: configBackup?.rollbackCommand,
        })
        guidance.push(
          `Pre-cutover workspace migration backup ${dryRun ? "planned" : "created"}. Full rollback (checkout + plugin sources + config + restart): ${rollbackCmd}`,
        )
      }
      backups.push(
        ...backupUnmanagedInstructionFiles({
          build: instructionsBuild,
          receiptText: receiptCandidate,
          configDir,
          previousState,
          dryRun,
        }),
      )
    } catch (error) {
      const msg = `Pre-cutover backup failed: ${messageOf(error)}`
      steps.push({ name: "pre-cutover-backup", status: "failed", detail: msg })
      errors.push(msg)
      return failWithPartialState(EXIT_ERROR)
    }

    if (backups.length > 0) {
      steps.push({
        name: "pre-cutover-backup",
        status: dryRun ? "planned" : "changed",
        detail: `${dryRun ? "Would back up" : "Backed up"} ${backups.length} existing file(s) under ${backupDir}.`,
      })
    } else {
      steps.push({ name: "pre-cutover-backup", status: "ok", detail: "No unmanaged files require pre-cutover backup." })
    }

    // -------------------------------------------------------------------------
    // Step 6: Reconcile helpers, CLI shims, skills, desktop overrides & atomic swaps
    // -------------------------------------------------------------------------
    const targetBinDir = options.binDir !== undefined ? resolve(options.binDir) : defaultBinDir(manifest.homeDir)
    const canonicalOverrideTarget = resolve(
      defaultOverrideTarget(manifest.platform, hostEnv, manifest.homeDir),
    )
    const removalContext: RemoveArtifactContext = {
      configDir,
      checkoutDir,
      ...(hasSplitToolkit ? { toolkitDir } : {}),
      ...(site.pluginPaths !== undefined ? { pluginPaths: site.pluginPaths } : {}),
      ...(site.extraShims !== undefined ? { extraShims: site.extraShims } : {}),
      binDir: targetBinDir,
      desktopOverrideTarget: canonicalOverrideTarget,
      platform: manifest.platform,
      dryRun,
      env: hostEnv,
      ...(site.legacyOwners !== undefined ? { legacyOwners: site.legacyOwners } : {}),
      deps: {
        uninstallCliShims: runUninstallShims,
        uninstallSkills: runUninstallSkills,
        removeContextGauge: runRemoveDesktopOverride,
        diffDesktopOverride: runDiffDesktopOverride,
      },
    }

    // 6b. CLI shims (always includes oc-sync; reconciles removed shims via shared removeManagedArtifact)
    const requestedShimSet = new Set<string>(requestedShimIds)
    const retiredShimArtifacts = (previousState?.managedArtifacts ?? []).filter(
      (artifact) =>
        artifact.kind === "cli-shim" && (typeof artifact.id !== "string" || !requestedShimSet.has(artifact.id)),
    )

    if (dryRun) {
      const checkRes = checkCliShims({
        stockLauncher: site.stockLauncher,
        legacyMarkerPrefixes: site.legacyOwners?.shimMarkerPrefixes,
        extraShims: site.extraShims,
        checkoutDir,
        binDir: targetBinDir,
        ids: requestedShimIds,
        platform: manifest.platform,
        nodePath: shimNodePath,
      })
      const hardErrors = checkRes.shims.filter(
        (s) => s.status === "conflict" || s.status === "missing-target",
      )
      if (hardErrors.length > 0) {
        const msg = `CLI shim preflight failed: ${hardErrors.map((s) => s.detail).join("; ")}`
        steps.push({ name: "cli-shims", status: "failed", detail: msg })
        errors.push(msg)
        return failWithPartialState(EXIT_ERROR)
      }
      const needsInstall = checkRes.shims.filter(
        (s) => s.status === "missing" || s.status === "stale" || s.status === "legacy-symlink",
      )
      for (const entry of checkRes.shims) {
        if (entry.receipt !== null) shimHashes[entry.id] = entry.receipt.combinedSha256
      }
      const plannedRemovals: string[] = []
      for (const retired of retiredShimArtifacts) {
        const action = removeManagedArtifact(retired, removalContext)
        if (action.status === "planned") {
          const label = retired.id ?? retired.path
          if (!plannedRemovals.includes(label)) plannedRemovals.push(label)
        } else if (action.status === "refused") {
          guidance.push(`Would retain receipt for retired CLI shim ${retired.id ?? retired.path}: ${action.detail}`)
        }
      }
      const planParts: string[] = []
      if (needsInstall.length > 0) {
        planParts.push(`Would reconcile CLI shim(s): ${needsInstall.map((s) => s.id).join(", ")}`)
      }
      if (plannedRemovals.length > 0) {
        planParts.push(`Would remove no-longer-required CLI shim(s): ${plannedRemovals.join(", ")}`)
      }
      steps.push({
        name: "cli-shims",
        status: planParts.length > 0 ? "planned" : "ok",
        detail: planParts.length > 0 ? `${planParts.join("; ")}.` : "All required CLI shims are up to date.",
      })
    } else {
      let installed: ReturnType<typeof installCliShims>
      try {
        installed = runInstallShims({
          stockLauncher: site.stockLauncher,
          legacyMarkerPrefixes: site.legacyOwners?.shimMarkerPrefixes,
          extraShims: site.extraShims,
          checkoutDir,
          binDir: targetBinDir,
          ids: requestedShimIds,
          platform: manifest.platform,
          nodePath: shimNodePath,
        })
      } catch (error) {
        const msg = `Failed to install CLI shims: ${messageOf(error)}`
        steps.push({ name: "cli-shims", status: "failed", detail: msg })
        errors.push(msg)
        return failWithPartialState(EXIT_ERROR)
      }
      let shimsUpdated = false
      for (const entry of installed.shims) {
        if (entry.status === "installed" || entry.status === "updated" || entry.status === "migrated") {
          shimsUpdated = true
          mutatedArtifacts = true
        }
        if (entry.receipt !== null) {
          shimHashes[entry.id] = entry.receipt.combinedSha256
          for (const file of entry.receipt.files) {
            managedArtifacts.push({
              kind: "cli-shim",
              id: entry.id,
              path: file.path,
              sha256: file.sha256,
            })
          }
        }
      }
      if (!installed.ok) {
        const failed = installed.shims.filter(
          (s) => s.status === "conflict" || s.status === "missing-target",
        )
        const msg = `CLI shim installation failed: ${failed.map((s) => s.detail).join("; ")}`
        steps.push({ name: "cli-shims", status: "failed", detail: msg })
        errors.push(msg)
        return failWithPartialState(EXIT_ERROR)
      }

      const removedShimsDone: string[] = []
      for (const retired of retiredShimArtifacts) {
        const action = removeManagedArtifact(retired, removalContext)
        if (action.status === "removed") {
          shimsUpdated = true
          mutatedArtifacts = true
          retiredArtifactKeys.add(artifactKey(retired, manifest.platform))
          const label = retired.id ?? retired.path
          if (!removedShimsDone.includes(label)) removedShimsDone.push(label)
        } else if (action.status === "skipped") {
          retiredArtifactKeys.add(artifactKey(retired, manifest.platform))
        } else if (action.status === "refused") {
          managedArtifacts.push(retired)
          guidance.push(`Retained receipt for retired CLI shim ${retired.id ?? retired.path}: ${action.detail}`)
        }
      }

      steps.push({
        name: "cli-shims",
        status: shimsUpdated ? "changed" : "ok",
        detail: shimsUpdated
          ? `Reconciled CLI shims in ${targetBinDir}${removedShimsDone.length > 0 ? ` (removed: ${removedShimsDone.join(", ")})` : ""}.`
          : "All required CLI shims are up to date.",
      })
    }

    // 6c. Skills (reconciles removed skills via shared removeManagedArtifact)
    const requiredSkillNames = compiled.requiredSkills.map((skill) => skill.id)
    const requiredSkillSet = new Set<string>(requiredSkillNames)
    const retiredSkillArtifacts = (previousState?.managedArtifacts ?? []).filter(
      (artifact) =>
        artifact.kind === "skill" && (typeof artifact.id !== "string" || !requiredSkillSet.has(artifact.id)),
    )

    if (requiredSkillNames.length === 0 && retiredSkillArtifacts.length === 0) {
      steps.push({ name: "skills", status: "skipped", detail: "No skills required by active packs." })
    } else if (dryRun) {
      let needsSyncNames: string[] = []
      if (requiredSkillNames.length > 0) {
        const checkRes = checkSkills({
          checkoutDir,
          ...(toolkitDir !== checkoutDir ? { toolkitDir } : {}),
          configDir,
          skills: requiredSkillNames,
          platform: manifest.platform,
          legacyManagedBy: site.legacyOwners?.skillManagedBy,
          legacySourceDirs: resolveLegacySkillSourceDirs(site.legacyOwners, checkoutDir),
        })
        const hardErrors = checkRes.skills.filter(
          (s) => s.status === "missing-source" || s.status === "conflict" || s.status === "locally-modified",
        )
        if (hardErrors.length > 0) {
          const msg = `Skills preflight failed: ${hardErrors.map((s) => s.detail).join("; ")}`
          steps.push({ name: "skills", status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
        needsSyncNames = checkRes.skills
          .filter((s) => s.status === "missing" || s.status === "stale")
          .map((s) => s.name)
        for (const entry of checkRes.skills) {
          if (entry.sourceSha256 !== null) skillHashes[entry.name] = entry.sourceSha256
        }
      }
      const plannedSkillRemovals: string[] = []
      for (const retired of retiredSkillArtifacts) {
        const action = removeManagedArtifact(retired, removalContext)
        if (action.status === "planned") {
          const label = retired.id ?? retired.path
          if (!plannedSkillRemovals.includes(label)) plannedSkillRemovals.push(label)
        } else if (action.status === "refused") {
          guidance.push(`Would retain receipt for retired skill ${retired.id ?? retired.path}: ${action.detail}`)
        }
      }
      const planParts: string[] = []
      if (needsSyncNames.length > 0) {
        skillsChanged = true
        planParts.push(`Would sync skill(s): ${needsSyncNames.join(", ")}`)
      }
      if (plannedSkillRemovals.length > 0) {
        skillsChanged = true
        planParts.push(`Would remove no-longer-required skill(s): ${plannedSkillRemovals.join(", ")}`)
      }
      steps.push({
        name: "skills",
        status: planParts.length > 0 ? "planned" : "ok",
        detail: planParts.length > 0 ? `${planParts.join("; ")}.` : "All required skills are up to date.",
      })
    } else {
      let syncedCount = 0
      let syncedSkillsDir = join(configDir, "skills")
      if (requiredSkillNames.length > 0) {
        const synced = runSyncSkills({
          checkoutDir,
          ...(toolkitDir !== checkoutDir ? { toolkitDir } : {}),
          configDir,
          skills: requiredSkillNames,
          platform: manifest.platform,
          legacyManagedBy: site.legacyOwners?.skillManagedBy,
          legacySourceDirs: resolveLegacySkillSourceDirs(site.legacyOwners, checkoutDir),
        })
        syncedCount = synced.skills.length
        syncedSkillsDir = synced.skillsDir
        for (const entry of synced.skills) {
          if (entry.status === "linked" || entry.status === "copied" || entry.status === "updated") {
            skillsChanged = true
            mutatedArtifacts = true
          }
          if (
            entry.status === "linked" ||
            entry.status === "copied" ||
            entry.status === "updated" ||
            entry.status === "up-to-date"
          ) {
            if (entry.sourceSha256 !== null) {
              skillHashes[entry.name] = entry.sourceSha256
            }
            managedArtifacts.push({
              kind: "skill",
              id: entry.name,
              path: entry.destPath,
              ...(entry.sourceSha256 !== null ? { sha256: entry.sourceSha256 } : {}),
              ...(entry.mode !== null ? { mode: entry.mode } : {}),
            })
          }
        }
        if (!synced.ok) {
          const failed = synced.skills.filter(
            (s) => s.status === "missing-source" || s.status === "conflict" || s.status === "locally-modified",
          )
          const msg = `Skills sync failed: ${failed.map((s) => s.detail).join("; ")}`
          steps.push({ name: "skills", status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
      }

      const removedSkillsDone: string[] = []
      for (const retired of retiredSkillArtifacts) {
        const action = removeManagedArtifact(retired, removalContext)
        if (action.status === "removed") {
          skillsChanged = true
          mutatedArtifacts = true
          retiredArtifactKeys.add(artifactKey(retired, manifest.platform))
          const label = retired.id ?? retired.path
          if (!removedSkillsDone.includes(label)) removedSkillsDone.push(label)
        } else if (action.status === "skipped") {
          retiredArtifactKeys.add(artifactKey(retired, manifest.platform))
        } else if (action.status === "refused") {
          managedArtifacts.push(retired)
          guidance.push(`Retained receipt for retired skill ${retired.id ?? retired.path}: ${action.detail}`)
        }
      }

      steps.push({
        name: "skills",
        status: skillsChanged ? "changed" : "ok",
        detail: skillsChanged
          ? `Synced ${syncedCount} skill(s) in ${syncedSkillsDir}${removedSkillsDone.length > 0 ? ` (removed: ${removedSkillsDone.join(", ")})` : ""}.`
          : "All required skills are up to date.",
      })
    }

    // 6d. Desktop overrides (context-gauge; reconciles removal via shared removeManagedArtifact)
    const previousDesktopArtifact = (previousState?.managedArtifacts ?? []).find(
      (artifact) => artifact.kind === "desktop-override" && artifact.id === "context-gauge",
    )

    if (compiled.requiredDesktopOverrides.includes("context-gauge")) {
      const sourceDir =
        site.pluginPaths !== undefined && Object.hasOwn(site.pluginPaths, "context-gauge")
          ? join(pluginDir(checkoutDir, "context-gauge", undefined, extendPluginPaths(site.pluginPaths)), "gui")
          : join(pluginDir(toolkitDir, "context-gauge"), "gui")
      const existingOverrideStat = lstatSync(canonicalOverrideTarget, { throwIfNoEntry: false })
      if (
        existingOverrideStat !== undefined &&
        (existingOverrideStat.isSymbolicLink() || !existingOverrideStat.isDirectory())
      ) {
        const msg = `Refusing to replace Desktop context-gauge override at ${canonicalOverrideTarget}: target is a symlink or not a directory.`
        steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
        errors.push(msg)
        return failWithPartialState(EXIT_ERROR)
      }
      const legacyContextGaugeMarkers = site.legacyOwners?.contextGaugeMarkers
      const diff = runDiffDesktopOverride(sourceDir, canonicalOverrideTarget, {
        legacyMarkers: legacyContextGaugeMarkers,
      })
      if (!diff.installed) {
        if (existingOverrideStat !== undefined) {
          let existingEntries: string[] = []
          try {
            existingEntries = readdirSync(canonicalOverrideTarget)
          } catch {
            existingEntries = []
          }
          if (existingEntries.length > 0 && !diff.hasMarker) {
            const msg = `Refusing to replace Desktop context-gauge override at ${canonicalOverrideTarget}: nonempty directory is missing installer marker ${OVERRIDE_MARKER_FILE}.`
            steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
            errors.push(msg)
            return failWithPartialState(EXIT_ERROR)
          }
          if (diff.extra.length > 0) {
            const msg = `Refusing to replace Desktop context-gauge override at ${canonicalOverrideTarget}: directory contains unmanaged extra file(s): ${diff.extra.join(", ")}.`
            steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
            errors.push(msg)
            return failWithPartialState(EXIT_ERROR)
          }
          if (previousDesktopArtifact?.sha256 !== undefined) {
            let currentOverrideSha: string
            try {
              currentOverrideSha = hashDirectory(canonicalOverrideTarget)
            } catch (error) {
              const msg = `Refusing to replace Desktop context-gauge override at ${canonicalOverrideTarget}: failed to verify directory contents (${messageOf(error)}).`
              steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
              errors.push(msg)
              return failWithPartialState(EXIT_ERROR)
            }
            if (currentOverrideSha.toLowerCase() !== previousDesktopArtifact.sha256.toLowerCase()) {
              const msg = `Refusing to replace Desktop context-gauge override at ${canonicalOverrideTarget}: existing override files were modified outside oc-sync.`
              steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
              errors.push(msg)
              return failWithPartialState(EXIT_ERROR)
            }
          } else if (diff.changed.length > 0) {
            const msg = `Refusing to replace Desktop context-gauge override at ${canonicalOverrideTarget}: existing override directory has modified file(s) (${diff.changed.join(", ")}) without a matching sync-state.json digest.`
            steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
            errors.push(msg)
            return failWithPartialState(EXIT_ERROR)
          }
        }
        if (dryRun) {
          desktopOverrideChanged = true
          steps.push({
            name: "desktop-overrides",
            status: "planned",
            detail: `Would install Desktop context-gauge override at ${canonicalOverrideTarget}.`,
          })
        } else {
          try {
            const detail = runInstallDesktopOverride({
              repository: checkoutDir,
              sourceDir,
              targetDir: canonicalOverrideTarget,
              allowWorktree: true,
              legacyMarkers: legacyContextGaugeMarkers,
              allowLegacyChanges: previousDesktopArtifact?.sha256 !== undefined,
            })
            desktopOverrideChanged = true
            mutatedArtifacts = true
            steps.push({ name: "desktop-overrides", status: "changed", detail })
          } catch (error) {
            const msg = `Failed to install Desktop context-gauge override: ${messageOf(error)}`
            steps.push({ name: "desktop-overrides", status: "failed", detail: msg })
            errors.push(msg)
            return failWithPartialState(EXIT_ERROR)
          }
        }
      } else {
        steps.push({
          name: "desktop-overrides",
          status: "ok",
          detail: `Desktop context-gauge override at ${canonicalOverrideTarget} is up to date.`,
        })
      }

      let overrideDirSha: string | undefined
      const targetStat = lstatSync(canonicalOverrideTarget, { throwIfNoEntry: false })
      if (targetStat !== undefined && !targetStat.isSymbolicLink() && targetStat.isDirectory()) {
        try {
          overrideDirSha = hashDirectory(canonicalOverrideTarget)
        } catch {
          overrideDirSha = undefined
        }
      }
      desktopOverrideHashes["context-gauge"] =
        overrideDirSha ??
        sha256Text(JSON.stringify({ sourceDir, targetDir: canonicalOverrideTarget, installed: true }))
      if (!dryRun) {
        managedArtifacts.push({
          kind: "desktop-override",
          id: "context-gauge",
          path: canonicalOverrideTarget,
          ...(overrideDirSha !== undefined ? { sha256: overrideDirSha } : {}),
        })
      }
    } else if (previousDesktopArtifact !== undefined) {
      const action = removeManagedArtifact(previousDesktopArtifact, removalContext)
      if (action.status === "planned") {
        desktopOverrideChanged = true
        steps.push({
          name: "desktop-overrides",
          status: "planned",
          detail: action.detail,
        })
      } else if (action.status === "removed") {
        desktopOverrideChanged = true
        mutatedArtifacts = true
        retiredArtifactKeys.add(artifactKey(previousDesktopArtifact, manifest.platform))
        steps.push({ name: "desktop-overrides", status: "changed", detail: action.detail })
      } else if (action.status === "skipped") {
        retiredArtifactKeys.add(artifactKey(previousDesktopArtifact, manifest.platform))
        steps.push({ name: "desktop-overrides", status: "ok", detail: action.detail })
      } else {
        managedArtifacts.push(previousDesktopArtifact)
        guidance.push(`Retained receipt for retired Desktop override: ${action.detail}`)
        steps.push({
          name: "desktop-overrides",
          status: "ok",
          detail: `Refused to auto-remove Desktop override (${action.detail}).`,
        })
      }
    } else {
      steps.push({
        name: "desktop-overrides",
        status: "skipped",
        detail: "No Desktop overrides required by active packs.",
      })
    }

    // 6e. Atomic swap of staged opencode.jsonc (symlinks are ALWAYS replaced)
    //     and retire any legacy sibling opencode.json once opencode.jsonc is in place.
    const existingConfigHash = isRegularFile(liveConfigPath) ? sha256SafeFile(liveConfigPath, configDir) : null
    const needsConfigWrite = existingConfigHash !== compiledConfigHash
    if (!needsConfigWrite && !legacyJsonPresent) {
      configChanged = false
      steps.push({ name: "opencode-config", status: "ok", detail: "opencode.jsonc is already up to date." })
    } else if (dryRun) {
      configChanged = true
      const detail = needsConfigWrite
        ? legacyJsonPresent
          ? `Would update ${liveConfigPath} (${compiledConfigHash.slice(0, 12)}) and retire legacy ${legacyJsonConfigPath}.`
          : `Would update ${liveConfigPath} (${compiledConfigHash.slice(0, 12)}).`
        : `opencode.jsonc is up to date; would retire legacy ${legacyJsonConfigPath}.`
      steps.push({
        name: "opencode-config",
        status: "planned",
        detail,
      })
    } else {
      const verifyLegacyJsonUnchanged = (): "unchanged" | "gone" => {
        const currentStat = lstatSync(legacyJsonConfigPath, { throwIfNoEntry: false })
        if (currentStat === undefined) return "gone"
        if (legacyJsonWasSymlink) {
          if (!currentStat.isSymbolicLink() || readlinkSync(legacyJsonConfigPath) !== legacyJsonLinkTarget) {
            throw new Error(
              `Refusing to retire ${legacyJsonConfigPath}: symlink changed during apply; unexpected changes were preserved.`,
            )
          }
          return "unchanged"
        }
        if (currentStat.isSymbolicLink() || !currentStat.isFile()) {
          throw new Error(
            `Refusing to retire ${legacyJsonConfigPath}: entry type changed during apply; unexpected changes were preserved.`,
          )
        }
        const currentHash = sha256SafeFile(legacyJsonConfigPath, configDir)
        if (currentHash !== legacyJsonHash) {
          throw new Error(
            `Refusing to retire ${legacyJsonConfigPath}: file contents changed during apply; unexpected changes were preserved.`,
          )
        }
        return "unchanged"
      }
      if (legacyJsonPresent) {
        try {
          verifyLegacyJsonUnchanged()
        } catch (error) {
          const msg = messageOf(error)
          steps.push({ name: "opencode-config", status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
      }
      // Immediate pre-swap provider policy re-check right before swapping opencode.jsonc
      // (closes the window between Step 4e and Step 6e if a denied-provider session starts during Steps 5-6d).
      if (policyGateNeeded) {
        const preSwapService = await runProbeService({
          stateDir: xdgPaths.state,
          checkoutDir,
          configDir,
          includeBusySessionModels: true,
        })
        const earlierManagedArtifactsMutated = mutatedArtifacts || desktopOverrideChanged
        const earlierArtifactsNote = earlierManagedArtifactsMutated
          ? " Earlier managed artifacts (shims, skills, or Desktop overrides) were already reconciled and recorded in sync-state.json."
          : " Earlier managed artifacts were not modified."

        if (preSwapService.state === "unreachable") {
          const msg =
            `Refusing to swap ${liveConfigPath}: OpenCode service became unreachable immediately before config swap ` +
            `(${redactDiagnosticText(preSwapService.reason)}). ` +
            `${liveConfigPath} was left unchanged.${earlierArtifactsNote}`
          steps.push({ name: "provider-policy-gate", status: "failed", detail: msg })
          errors.push(msg)
          guidance.push("Verify the OpenCode service is healthy or stopped, then re-run `oc-sync apply`.")
          return earlierManagedArtifactsMutated
            ? failWithPartialState(EXIT_ERROR)
            : failResult(EXIT_ERROR, previousState)
        }
        if (preSwapService.state === "running") {
          const preSwapAffected = evaluateBusySessionsAgainstPolicies(
            preSwapService,
            compiled.config,
            manifest.platform,
          )
          if (preSwapAffected.length > 0) {
            const msg =
              `Refusing to swap ${liveConfigPath}: active session(s) started before config swap using a denied or unreadable provider ` +
              `(${summarizeAffectedBusySessions(preSwapAffected)}). ` +
              `${liveConfigPath} was left unchanged.${earlierArtifactsNote}`
            steps.push({ name: "provider-policy-gate", status: "failed", detail: msg })
            errors.push(msg)
            guidance.push(
              "Wait for the affected session(s) to become idle and re-run `oc-sync apply`, or run `oc-sync apply --restart` from inside the active chat to schedule a detached idle-wait handoff.",
            )
            return earlierManagedArtifactsMutated
              ? failWithPartialState(EXIT_ERROR)
              : failResult(EXIT_ERROR, previousState)
          }
        }
      }
      if (needsConfigWrite) {
        try {
          renameWithRetrySync(stagedConfigPath, liveConfigPath)
        } catch (error) {
          const msg = `Failed to write ${liveConfigPath}: ${messageOf(error)}`
          steps.push({ name: "opencode-config", status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
        configWritten = true
      }
      if (legacyJsonPresent) {
        try {
          if (verifyLegacyJsonUnchanged() === "unchanged") {
            if (!legacyJsonWasSymlink && manifest.platform === "win32") {
              try {
                chmodSync(legacyJsonConfigPath, 0o600)
              } catch {
                // Best-effort clear of read-only attribute on verified regular file before unlinking on Windows.
              }
            }
            unlinkSync(legacyJsonConfigPath)
            if (legacyJsonBackup !== undefined) {
              guidance.push(
                `Legacy ${legacyJsonConfigPath} backed up and retired in favor of ${liveConfigPath}. Rollback: ${legacyJsonBackup.rollbackCommand}`,
              )
            }
          }
        } catch (error) {
          const msg = `Failed to retire legacy ${legacyJsonConfigPath} after updating ${liveConfigPath}: ${messageOf(error)}`
          steps.push({ name: "opencode-config", status: "failed", detail: msg })
          errors.push(msg)
          return failWithPartialState(EXIT_ERROR)
        }
      }
      configChanged = true
      mutatedArtifacts = true
      const detail = needsConfigWrite
        ? legacyJsonPresent
          ? `Wrote ${liveConfigPath} (${compiledConfigHash.slice(0, 12)}) and retired legacy ${legacyJsonConfigPath}.`
          : `Wrote ${liveConfigPath} (${compiledConfigHash.slice(0, 12)}).`
        : `Retired legacy ${legacyJsonConfigPath} (opencode.jsonc already up to date).`
      steps.push({
        name: "opencode-config",
        status: "changed",
        detail,
      })
    }
  } finally {
    if (lstatSync(stagedConfigPath, { throwIfNoEntry: false }) !== undefined) {
      rmSync(stagedConfigPath, { force: true })
    }
  }

  managedArtifacts.push({
    kind: "opencode-config",
    path: liveConfigPath,
    sha256: compiledConfigHash,
  })

  // 6f. Instructions (AGENTS.md + instruction-install.json) via shared atomic helper
  let reconciledInstructions: ReconcileInstructionsResult
  try {
    reconciledInstructions = reconcileInstructions({
      build: instructionsBuild,
      configDir,
      revision: appliedCommit,
      dryRun,
      skipBackup: true,
      updateSyncState: false,
      previousState,
      receiptText: receiptCandidate,
    })
  } catch (error) {
    const msg = `Failed to reconcile instructions: ${messageOf(error)}`
    steps.push({ name: "instructions", status: "failed", detail: msg })
    errors.push(msg)
    return failWithPartialState(EXIT_ERROR)
  }
  instructionsHash = reconciledInstructions.agentsHash
  instructionsChanged = reconciledInstructions.agentsChanged
  if (!reconciledInstructions.agentsChanged) {
    steps.push({ name: "instructions", status: "ok", detail: "AGENTS.md is already up to date." })
  } else if (dryRun) {
    steps.push({
      name: "instructions",
      status: "planned",
      detail: `Would update ${reconciledInstructions.agentsPath} (${instructionsHash.slice(0, 12)}).`,
    })
  } else {
    instructionsWritten = true
    mutatedArtifacts = true
    steps.push({
      name: "instructions",
      status: "changed",
      detail: `Wrote ${reconciledInstructions.agentsPath} (${instructionsHash.slice(0, 12)}).`,
    })
  }
  if (reconciledInstructions.receiptChanged && !dryRun) {
    mutatedArtifacts = true
  }
  steps.push({
    name: "instruction-receipt",
    status: !reconciledInstructions.receiptChanged ? "ok" : dryRun ? "planned" : "changed",
    detail: !reconciledInstructions.receiptChanged
      ? "instruction-install.json is already up to date."
      : `${dryRun ? "Would record" : "Recorded"} installed instructions in ${reconciledInstructions.receiptPath}.`,
  })
  managedArtifacts.push(...reconciledInstructions.managedArtifacts)

  // Preserve opt-in scheduled-check receipts across `oc-sync apply` (apply never installs or removes them).
  for (const artifact of previousState?.managedArtifacts ?? []) {
    if (artifact.kind === "scheduled-check") {
      managedArtifacts.push(artifact)
    }
  }

  // -------------------------------------------------------------------------
  // Step 7: Safe activation, combined pendingRestart tracking & sync-state.json
  // -------------------------------------------------------------------------
  const hashes: SyncHashes = {
    lockfile: currentLockfileHash,
    patches: patchesHash,
    helpers: helperHashes,
    skills: skillHashes,
    shims: shimHashes,
    desktopOverrides: desktopOverrideHashes,
    compiledConfig: compiledConfigHash,
    instructions: instructionsHash,
  }

  const buildSyncState = (pending: PendingRestart | null): SyncState => ({
    schemaVersion: SYNC_STATE_SCHEMA_VERSION,
    appliedCommit,
    installedOpencodeVersion: getOpencodeVersion(),
    knownPacks: [...site.packs.keys()].sort(),
    hashes,
    managedArtifacts,
    pendingRestart: pending,
  })

  const servicePackChanged =
    configChanged && servicePackConfigChanged(previousConfigText, compiled, previousState, site, checkoutDir)
  const legacyPluginLayoutMigrated =
    configChanged && legacyPluginUrlsMigrated(previousConfigText, compiled, splitPluginPaths, basePluginPaths)

  const inheritedNeedsService = options.requiredActivation?.service === true
  const inheritedNeedsDesktop = options.requiredActivation?.desktop === true
  const inheritedReasons = options.requiredActivation?.reasons ?? []

  const currentNeedsDesktop = desktopOverrideChanged || inheritedNeedsDesktop
  const currentNeedsService =
    npmChanged ||
    patchesChanged ||
    helpersChanged ||
    servicePackChanged ||
    legacyPluginLayoutMigrated ||
    inheritedNeedsService
  const currentNeedsReload = configChanged || instructionsChanged || skillsChanged

  const prevPending = previousState?.pendingRestart ?? null
  const prevNeedsService = prevPending?.level === "service" || prevPending?.level === "service+desktop"
  const prevNeedsDesktop = prevPending?.level === "desktop" || prevPending?.level === "service+desktop"

  const needsService = currentNeedsService || prevNeedsService
  const needsDesktop = currentNeedsDesktop || prevNeedsDesktop

  const shouldAttemptRestartFlow =
    currentNeedsService ||
    currentNeedsDesktop ||
    (restartRequested && !hotOnly && (needsService || needsDesktop))

  let activation: ActivationLevel = "none"
  if (needsService && needsDesktop && shouldAttemptRestartFlow) {
    activation = "service+desktop"
  } else if (needsService && shouldAttemptRestartFlow) {
    activation = "service"
  } else if (needsDesktop && shouldAttemptRestartFlow) {
    activation = "desktop"
  } else if (currentNeedsReload) {
    activation = "reload"
  }

  let pendingRestart: PendingRestart | null = prevPending
  const serviceRestartEnv = buildServiceEnv(hostEnv, {
    configHome: dirname(xdgPaths.config),
    dataHome: dirname(xdgPaths.data),
    stateHome: dirname(xdgPaths.state),
    cacheHome: dirname(xdgPaths.cache),
  })

  const inheritedReasonSummary = mergeRestartReasons(inheritedReasons, { stripBusyDeferred: true })
  const desktopReason = desktopOverrideChanged
    ? "Desktop override changed (restart Desktop and approve the one-time override trust prompt)."
    : inheritedNeedsDesktop && inheritedReasonSummary.length > 0
      ? inheritedReasonSummary
      : prevNeedsDesktop && prevPending !== null
        ? mergeRestartReasons([prevPending.reason], { stripBusyDeferred: true })
        : "Desktop restart required."
  const serviceReason = npmChanged
    ? "Dependencies were updated via npm install."
    : patchesChanged
      ? `${patches.label} patches were applied.`
      : helpersChanged
        ? "Native helpers were rebuilt."
        : servicePackChanged
          ? "A service-level pack configuration changed."
          : legacyPluginLayoutMigrated
            ? "Plugin URLs migrated from plugins/v2/* to workspace packages/*."
            : inheritedNeedsService && inheritedReasonSummary.length > 0
              ? inheritedReasonSummary
              : prevNeedsService && prevPending !== null
                ? mergeRestartReasons([prevPending.reason], { stripBusyDeferred: true })
                : "Pending service restart required."

  if (shouldAttemptRestartFlow) {
    const combinedLevel: "service" | "desktop" | "service+desktop" =
      needsService && needsDesktop ? "service+desktop" : needsDesktop ? "desktop" : "service"
    const combinedReason =
      combinedLevel === "service+desktop"
        ? mergeRestartReasons([serviceReason, desktopReason], { stripBusyDeferred: true })
        : combinedLevel === "desktop"
          ? mergeRestartReasons([desktopReason], { stripBusyDeferred: true })
          : mergeRestartReasons([serviceReason], { stripBusyDeferred: true })
    const combinedCommand = buildRestartCommand(combinedLevel)

    if (!needsService && needsDesktop) {
      // Desktop-only restart: always deferred to the human user.
      pendingRestart = {
        level: "desktop",
        reason: mergeRestartReasons([desktopReason], { stripBusyDeferred: true }),
        command: buildRestartCommand("desktop"),
        busySessions: [],
      }
      guidance.push(`Restart required (desktop): ${pendingRestart.command}`)
      steps.push({
        name: "activation",
        status: dryRun ? "planned" : "ok",
        detail: `Recorded pendingRestart (desktop); ${pendingRestart.command}.`,
      })
    } else {
      // needsService is true (either "service" or "service+desktop").
      const serviceStatus = await runProbeService({
        stateDir: xdgPaths.state,
        checkoutDir,
        configDir,
      })
      const busySessions = serviceStatus.state === "running" ? serviceStatus.busySessions : []

      const desktopFollowup =
        combinedLevel === "service+desktop"
          ? ", then quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)"
          : ""

      if (serviceStatus.state === "unreachable") {
        pendingRestart = {
          level: combinedLevel,
          reason: mergeRestartReasons([
            "OpenCode service PID appears alive but HTTP endpoint is unreachable; inspect logs before restarting.",
            combinedReason,
          ]),
          command: combinedCommand,
          busySessions: [],
        }
        guidance.push(`Service is unreachable: verify logs, then run \`${combinedCommand}\`${desktopFollowup}.`)
        if (restartRequested && !hotOnly && !dryRun) {
          const msg = "Refusing to restart: OpenCode service appears alive but its HTTP endpoint is unreachable."
          steps.push({ name: "activation", status: "failed", detail: msg })
          errors.push(msg)
          const failedState = buildSyncState(pendingRestart)
          writeSyncState(configDir, failedState)
          return failResult(EXIT_ERROR, failedState, pendingRestart, activation)
        }
        steps.push({
          name: "activation",
          status: dryRun ? "planned" : "ok",
          detail: "Recorded pendingRestart because live service endpoint is unreachable.",
        })
      } else if (
        hotOnly ||
        !restartRequested ||
        (serviceStatus.state === "running" && busySessions.length > 0)
      ) {
        if (currentNeedsReload && !dryRun) {
          try {
            runTouchConfig(liveConfigPath)
          } catch {
            // Non-fatal while restart is already pending.
          }
        }
        pendingRestart = {
          level: combinedLevel,
          reason:
            busySessions.length > 0
              ? mergeRestartReasons([
                  combinedReason,
                  `Deferred because ${busySessions.length} active session(s) are busy.`,
                ])
              : combinedReason,
          command: combinedCommand,
          busySessions,
        }
        guidance.push(`Restart required (${combinedLevel}): run \`${combinedCommand}\` when idle${desktopFollowup}.`)
        steps.push({
          name: "activation",
          status: dryRun ? "planned" : "ok",
          detail:
            busySessions.length > 0
              ? `Deferred restart (${busySessions.length} busy session(s)); recorded pendingRestart (${combinedLevel}).`
              : `Recorded pendingRestart (${combinedLevel}); run \`${combinedCommand}\` to activate${desktopFollowup}.`,
        })
      } else if (dryRun) {
        steps.push({
          name: "activation",
          status: "planned",
          detail: `Would restart service (${serviceStatus.state === "not-running" ? "service not running" : "0 busy sessions"})${needsDesktop ? "; Desktop restart would remain pending" : ""}.`,
        })
      } else {
        const binResolution = getNativeOpencodeBinResolution()
        const restarted = await runRestartService({
          checkoutDir,
          opencodeBin: binResolution.ok ? binResolution.path : undefined,
          env: serviceRestartEnv,
          service: serviceStatus,
        })
        if (!restarted.ok) {
          pendingRestart = {
            level: combinedLevel,
            reason: mergeRestartReasons([combinedReason, `Automatic restart failed: ${restarted.detail}`]),
            command: combinedCommand,
            busySessions: [],
          }
          steps.push({ name: "activation", status: "failed", detail: restarted.detail })
          errors.push(restarted.detail)
          guidance.push(`Run \`${combinedCommand}\` manually${desktopFollowup}.`)
          const failedState = buildSyncState(pendingRestart)
          writeSyncState(configDir, failedState)
          return failResult(EXIT_ERROR, failedState, pendingRestart, activation)
        }
        // Service restart succeeded: clear the service requirement, preserving desktop if also needed!
        if (needsDesktop) {
          pendingRestart = {
            level: "desktop",
            reason: mergeRestartReasons([desktopReason], { stripBusyDeferred: true }),
            command: buildRestartCommand("desktop"),
            busySessions: [],
          }
          guidance.push(`Restart required (desktop): ${pendingRestart.command}`)
          steps.push({
            name: "activation",
            status: "changed",
            detail: `${restarted.detail} Desktop restart remains pending.`,
          })
        } else {
          pendingRestart = null
          steps.push({ name: "activation", status: "changed", detail: restarted.detail })
        }
      }
    }
  } else if (activation === "reload") {
    if (dryRun) {
      steps.push({
        name: "activation",
        status: "planned",
        detail:
          pendingRestart !== null
            ? `Would nudge opencode.jsonc for hot reload (preserving pending ${pendingRestart.level} restart).`
            : "Would nudge opencode.jsonc timestamp for hot reload.",
      })
    } else {
      try {
        runTouchConfig(liveConfigPath)
        // Clear an older reload-only pendingRestart, but NEVER wipe a pending service/desktop restart!
        if (pendingRestart?.level === "reload") {
          pendingRestart = null
        }
        steps.push({
          name: "activation",
          status: "changed",
          detail:
            pendingRestart !== null
              ? `Nudged opencode.jsonc timestamp for hot reload (preserved pending ${pendingRestart.level} restart).`
              : "Nudged opencode.jsonc timestamp for hot reload.",
        })
      } catch (error) {
        const msg = `Failed to nudge config for reload: ${messageOf(error)}`
        steps.push({ name: "activation", status: "failed", detail: msg })
        errors.push(msg)
        return failWithPartialState(EXIT_ERROR)
      }
    }
  } else {
    // activation === "none": preserve any unfulfilled previousState.pendingRestart!
    steps.push({
      name: "activation",
      status: "ok",
      detail:
        pendingRestart !== null
          ? `No new reload or restart required (preserved pending ${pendingRestart.level} restart).`
          : "No reload or restart required.",
    })
  }

  const nextState = buildSyncState(pendingRestart)

  if (!dryRun) {
    // Only write sync-state.json if state actually changed (preserves zero writes on idempotent second apply!).
    if (previousState === null || !isDeepStrictEqual(previousState, nextState)) {
      writeSyncState(configDir, nextState)
    }
    // Clear superseded terminal or stale handoff records once a direct apply succeeds.
    if (options.fromHandoffWorker !== true) {
      const handoff = inspectSyncHandoff(configDir, { isPidAlive: checkPidAlive })
      if (
        handoff.state === "applied" ||
        handoff.state === "failed" ||
        handoff.state === "expired" ||
        handoff.state === "stale"
      ) {
        removeSyncHandoff(configDir, { isPidAlive: checkPidAlive })
      }
    }
  }

  return {
    ok: true,
    exitCode: EXIT_OK,
    dryRun,
    activation,
    pendingRestart,
    backups,
    steps,
    errors,
    guidance,
    newOptionalPacks,
    state: dryRun ? previousState : nextState,
    handoffScheduled: false,
  }
}
