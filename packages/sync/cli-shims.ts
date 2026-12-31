// Cross-platform CLI shim registry, renderer, installer, checker, and uninstaller.
// Generates POSIX sh wrappers and Windows .cmd + .ps1 shims with explicit ownership markers,
// atomic writes, legacy symlink migration, and deterministic SHA-256 receipts for oc-sync.

import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path"
import type { SiteStockLauncher } from "./site.ts"
import { quotePowerShellLiteral } from "./state.ts"

export type SupportedPlatform = "darwin" | "linux" | "win32"

export type PublicCliShimId =
  | "machine-status"
  | "remote-run"
  | "pdf-text"
  | "playwright-cli"
  | "oc-sync"

export type CliShimId = PublicCliShimId | (string & {})

export interface CliShimDefinition {
  readonly id: CliShimId
  readonly commandName: string
  readonly scriptRelPath: string
  readonly description: string
  readonly platforms: readonly SupportedPlatform[]
  readonly defaultIncluded?: boolean
}

export interface RenderedShimFile {
  readonly filename: string
  readonly content: string
  readonly mode: number
  readonly sha256: string
}

export interface CliShimFileReceipt {
  readonly filename: string
  readonly path: string
  readonly sha256: string
}

export interface CliShimReceipt {
  readonly id: CliShimId
  readonly commandName: string
  readonly scriptPath: string
  readonly files: readonly CliShimFileReceipt[]
  readonly combinedSha256: string
}

export type CliShimInstallStatus =
  | "installed"
  | "updated"
  | "migrated"
  | "up-to-date"
  | "missing-target"
  | "conflict"
  | "not-applicable"

export type CliShimCheckStatus =
  | "up-to-date"
  | "missing"
  | "stale"
  | "legacy-symlink"
  | "missing-target"
  | "conflict"
  | "not-applicable"

export type CliShimUninstallStatus =
  | "removed"
  | "absent"
  | "conflict"
  | "not-applicable"

export interface CliShimInstallEntry {
  readonly id: CliShimId
  readonly commandName: string
  readonly status: CliShimInstallStatus
  readonly scriptPath: string
  readonly paths: readonly string[]
  readonly receipt: CliShimReceipt | null
  readonly detail: string
}

export interface CliShimCheckEntry {
  readonly id: CliShimId
  readonly commandName: string
  readonly status: CliShimCheckStatus
  readonly scriptPath: string
  readonly paths: readonly string[]
  readonly receipt: CliShimReceipt | null
  readonly detail: string
}

export interface CliShimUninstallEntry {
  readonly id: CliShimId
  readonly commandName: string
  readonly status: CliShimUninstallStatus
  readonly paths: readonly string[]
  readonly detail: string
}

export interface CliShimsInstallResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly binDir: string
  readonly shims: readonly CliShimInstallEntry[]
}

export interface CliShimsCheckResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly binDir: string
  readonly shims: readonly CliShimCheckEntry[]
}

export interface CliShimsUninstallResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly binDir: string
  readonly shims: readonly CliShimUninstallEntry[]
}

export interface RenderShimOptions {
  readonly shim: CliShimDefinition
  readonly checkoutDir: string
  readonly platform: SupportedPlatform
  readonly nodePath?: string
}

export interface CliShimsOptions {
  readonly checkoutDir: string
  readonly binDir: string
  readonly ids?: readonly CliShimId[]
  readonly platform?: SupportedPlatform
  readonly nodePath?: string
  /** Recognizes a launcher from before ownership markers, which may then be replaced. */
  readonly stockLauncher?: SiteStockLauncher
  /** Exact legacy shim marker prefixes (e.g. `old-tool-managed-shim: `) accepted alongside `SHIM_MARKER_PREFIX`. */
  readonly legacyMarkerPrefixes?: readonly string[]
  /** Additional site-defined CLI shims beyond the public default registry. */
  readonly extraShims?: readonly CliShimDefinition[]
}

/** Follows the installer's name in every ownership marker. */
export const SHIM_MARKER_SUFFIX = "-managed-shim: "
export const SHIM_MARKER_PREFIX = `oc-sync${SHIM_MARKER_SUFFIX}`
const MAX_SHIM_BYTES = 64 * 1024
const ALL_PLATFORMS: readonly SupportedPlatform[] = ["darwin", "linux", "win32"]

export const CLI_SHIMS: readonly CliShimDefinition[] = [
  {
    id: "machine-status",
    commandName: "machine-status",
    scriptRelPath: "scripts/machine-status.ts",
    description: "Print fresh machine load and process memory snapshot.",
    platforms: ALL_PLATFORMS,
  },
  {
    id: "remote-run",
    commandName: "remote-run",
    scriptRelPath: "scripts/remote-run.ts",
    description: "Run commands in a synced repository copy on another machine over SSH.",
    platforms: ALL_PLATFORMS,
  },
  {
    id: "pdf-text",
    commandName: "pdf-text",
    scriptRelPath: "scripts/pdf-text.ts",
    description: "Print PDF metadata and text for selected pages.",
    platforms: ALL_PLATFORMS,
  },
  {
    id: "playwright-cli",
    commandName: "playwright-cli",
    scriptRelPath: "scripts/playwright-cli.ts",
    description: "Run pinned Playwright CLI with per-session isolated browsers.",
    platforms: ALL_PLATFORMS,
  },
  {
    id: "oc-sync",
    commandName: "oc-sync",
    scriptRelPath: "scripts/oc-sync.ts",
    description: "Reconcile declarative OpenCode machine configuration, shims, skills, and helpers.",
    platforms: ALL_PLATFORMS,
    defaultIncluded: true,
  },
] as const

export const CLI_SHIM_IDS: readonly CliShimId[] = CLI_SHIMS.map((entry) => entry.id)

const SHIM_BY_ID = new Map<string, CliShimDefinition>(CLI_SHIMS.map((entry) => [entry.id, entry]))

export function listCliShims(extraShims?: readonly CliShimDefinition[]): readonly CliShimDefinition[] {
  if (extraShims === undefined || extraShims.length === 0) return CLI_SHIMS
  const byId = new Map<string, CliShimDefinition>()
  for (const shim of CLI_SHIMS) byId.set(shim.id, shim)
  for (const shim of extraShims) byId.set(shim.id, shim)
  return [...byId.values()]
}

export function getCliShim(id: string, extraShims?: readonly CliShimDefinition[]): CliShimDefinition {
  if (extraShims === undefined || extraShims.length === 0) {
    const shim = SHIM_BY_ID.get(id)
    if (shim === undefined) {
      throw new Error(`Unknown CLI shim id ${JSON.stringify(id)}. Valid ids: ${CLI_SHIM_IDS.join(", ")}.`)
    }
    return shim
  }
  const all = listCliShims(extraShims)
  const shim = all.find((entry) => entry.id === id)
  if (shim === undefined) {
    throw new Error(`Unknown CLI shim id ${JSON.stringify(id)}. Valid ids: ${all.map((entry) => entry.id).join(", ")}.`)
  }
  return shim
}

export function resolveSupportedPlatform(platform: NodeJS.Platform = process.platform): SupportedPlatform {
  if (platform === "darwin" || platform === "linux" || platform === "win32") {
    return platform
  }
  throw new Error(`Unsupported platform for CLI shims: ${platform}`)
}

export function defaultBinDir(homeDir: string): string {
  if (homeDir === "" || !isAbsolute(homeDir)) {
    throw new Error(`homeDir must be an absolute path: ${JSON.stringify(homeDir)}`)
  }
  return join(homeDir, ".local", "bin")
}

export interface BinDirPathCheck {
  readonly onPath: boolean
  readonly binDir: string
  readonly platform: SupportedPlatform
  readonly hint?: string
}

function readPathEnvValue(env: NodeJS.ProcessEnv, platform: SupportedPlatform): string | undefined {
  if (platform === "win32") {
    const entry = Object.entries(env).find(([key, val]) => key.toLowerCase() === "path" && typeof val === "string")
    return entry?.[1]
  }
  return typeof env.PATH === "string" ? env.PATH : undefined
}

function normalizePathEntry(rawEntry: string, platform: SupportedPlatform): string {
  let trimmed = rawEntry.trim()
  if (platform === "win32") {
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      trimmed = trimmed.slice(1, -1).trim()
    }
    const normalized = trimmed.replaceAll("/", "\\")
    const stripped = /^[A-Za-z]:\\+$/.test(normalized)
      ? `${normalized.slice(0, 2)}\\`
      : normalized.replace(/\\+$/, "")
    return stripped.toLowerCase()
  }
  const stripped = trimmed === "/" ? "/" : trimmed.replace(/\/+$/, "")
  return stripped
}

/**
 * Checks whether `binDir` appears on `PATH` for the given platform and environment.
 * Returns actionable platform-specific instructions when missing.
 */
export function isBinDirOnPath(
  binDir: string,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly platform?: SupportedPlatform
  } = {},
): BinDirPathCheck {
  const platform = options.platform ?? resolveSupportedPlatform()
  const env = options.env ?? process.env
  const rawPath = readPathEnvValue(env, platform) ?? ""
  const sep = platform === "win32" ? ";" : ":"
  const targetNormalized = normalizePathEntry(binDir, platform)
  let targetReal: string | undefined
  if (platform === process.platform) {
    try {
      targetReal = normalizePathEntry(realpathSync(binDir), platform)
    } catch {
      targetReal = undefined
    }
  }

  let onPath = false
  for (const part of rawPath.split(sep)) {
    const normalized = normalizePathEntry(part, platform)
    if (normalized.length === 0) continue
    if (normalized === targetNormalized || (targetReal !== undefined && normalized === targetReal)) {
      onPath = true
      break
    }
    if (platform === process.platform && targetReal !== undefined) {
      try {
        const entryReal = normalizePathEntry(realpathSync(part.trim().replace(/^"(.*)"$/, "$1")), platform)
        if (entryReal === targetReal) {
          onPath = true
          break
        }
      } catch {
        // Ignore non-existent PATH entries.
      }
    }
  }

  if (onPath) {
    return { onPath: true, binDir, platform }
  }

  const hint =
    platform === "win32"
      ? `Add ${binDir} to your user PATH (PowerShell: [Environment]::SetEnvironmentVariable('Path', $env:Path + ';' + ${quotePowerShellLiteral(binDir)}, 'User'), then open a new terminal).`
      : `Add ${binDir} to PATH in your shell profile (for example: export PATH=${quotePosix(binDir)}:"$PATH").`
  return { onPath: false, binDir, platform, hint }
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex")
}

function computeCombinedSha256(files: readonly { readonly filename: string; readonly sha256: string }[]): string {
  const sorted = [...files].sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0))
  const payload = sorted.map((file) => `${file.filename}\0${file.sha256}\n`).join("")
  return sha256Hex(payload)
}

function isWindowsDriveOrUncPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
}

function validateRenderPath(value: string, label: string, platform: SupportedPlatform): void {
  if (value === "" || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} must be a non-empty single-line path without NUL bytes.`)
  }
  if (platform === "win32") {
    if (!win32.isAbsolute(value) && !posix.isAbsolute(value)) {
      throw new Error(`${label} must be an absolute path: ${JSON.stringify(value)}`)
    }
    if (value.includes('"')) {
      throw new Error(`${label} cannot contain double quotes on Windows: ${JSON.stringify(value)}`)
    }
  } else if (!posix.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute POSIX path: ${JSON.stringify(value)}`)
  }
}

function validateHostAbsoluteDir(value: string, label: string): void {
  if (value === "" || /[\0\r\n]/.test(value) || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: ${JSON.stringify(value)}`)
  }
}

function quotePosix(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function quoteWindowsCmd(value: string): string {
  // Inside double quotes in cmd.exe, % is still expanded as an environment variable
  // or batch argument; doubling % preserves literal percent signs.
  return `"${value.replaceAll("%", "%%")}"`
}

function quotePowerShell(value: string): string {
  return quotePowerShellLiteral(value)
}

function formatEmbeddedScriptPath(checkoutDir: string, scriptRelPath: string, platform: SupportedPlatform): string {
  const segments = scriptRelPath.split("/")
  if (platform === "win32" && isWindowsDriveOrUncPath(checkoutDir)) {
    return win32.join(checkoutDir, ...segments)
  }
  return posix.join(checkoutDir, ...segments)
}

export function renderShimFiles(options: RenderShimOptions): readonly RenderedShimFile[] {
  const { shim, checkoutDir, platform, nodePath } = options
  validateRenderPath(checkoutDir, "checkoutDir", platform)
  if (nodePath !== undefined) {
    validateRenderPath(nodePath, "nodePath", platform)
  }

  const scriptPath = formatEmbeddedScriptPath(checkoutDir, shim.scriptRelPath, platform)

  if (platform === "win32") {
    const cmdNode = nodePath === undefined ? "node" : quoteWindowsCmd(nodePath)
    const cmdContent = [
      "@echo off",
      "setlocal DisableDelayedExpansion",
      `REM ${SHIM_MARKER_PREFIX}${shim.id}`,
      `${cmdNode} ${quoteWindowsCmd(scriptPath)} %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n")

    const psNode = nodePath === undefined ? "node" : quotePowerShell(nodePath)
    const psContent = [
      `# ${SHIM_MARKER_PREFIX}${shim.id}`,
      `& ${psNode} ${quotePowerShell(scriptPath)} @args`,
      "exit $LASTEXITCODE",
      "",
    ].join("\r\n")

    return [
      {
        filename: `${shim.commandName}.cmd`,
        content: cmdContent,
        mode: 0o755,
        sha256: sha256Hex(cmdContent),
      },
      {
        filename: `${shim.commandName}.ps1`,
        content: psContent,
        mode: 0o755,
        sha256: sha256Hex(psContent),
      },
    ]
  }

  const posixNode = nodePath === undefined ? "node" : quotePosix(nodePath)
  const content = [
    "#!/usr/bin/env sh",
    `# ${SHIM_MARKER_PREFIX}${shim.id}`,
    `exec ${posixNode} ${quotePosix(scriptPath)} "$@"`,
    "",
  ].join("\n")

  return [
    {
      filename: shim.commandName,
      content,
      mode: 0o755,
      sha256: sha256Hex(content),
    },
  ]
}

export function hasShimOwnershipMarker(
  content: string,
  id: CliShimId,
  filename: string,
  legacyMarkerPrefixes: readonly string[] = [],
): boolean {
  const comment = filename.toLowerCase().endsWith(".cmd") ? "REM " : "# "
  const accepted = new Set([
    `${comment}${SHIM_MARKER_PREFIX}${id}`,
    ...legacyMarkerPrefixes.map((prefix) => `${comment}${prefix}${id}`),
  ])
  return content.split(/\r?\n/).some((line) => accepted.has(line))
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

type ExistingTargetInspection =
  | { readonly kind: "absent" }
  | { readonly kind: "managed"; readonly content: string; readonly executable: boolean }
  | { readonly kind: "legacy-launcher"; readonly content: string; readonly executable: boolean }
  | { readonly kind: "legacy-symlink"; readonly linkTarget: string }
  | { readonly kind: "conflict"; readonly reason: string }

function readBoundedRegularFile(filePath: string): { content: string; executable: boolean } | undefined {
  let fd: number | undefined
  try {
    const flags = process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW
    fd = openSync(filePath, flags)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX_SHIM_BYTES) return undefined
    const content = readFileSync(fd, "utf8")
    const executable = process.platform === "win32" ? true : (st.mode & 0o100) !== 0
    return { content, executable }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function inspectShimTarget(
  filePath: string,
  filename: string,
  id: CliShimId,
  expectedScriptPath: string,
  checkoutDir: string,
  stockLauncher: SiteStockLauncher | undefined,
  legacyMarkerPrefixes: readonly string[] | undefined,
): ExistingTargetInspection {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (st === undefined) {
    return { kind: "absent" }
  }

  if (st.isSymbolicLink()) {
    let rawTarget: string
    try {
      rawTarget = readlinkSync(filePath)
    } catch {
      return { kind: "conflict", reason: `${filePath} is an unreadable symlink.` }
    }
    const resolvedTarget = resolve(dirname(filePath), rawTarget)
    if (sameResolvedPath(resolvedTarget, expectedScriptPath)) {
      return { kind: "legacy-symlink", linkTarget: resolvedTarget }
    }
    return {
      kind: "conflict",
      reason: `${filePath} is a symlink pointing to ${resolvedTarget} instead of ${expectedScriptPath}.`,
    }
  }

  if (!st.isFile()) {
    return { kind: "conflict", reason: `${filePath} exists and is not a regular file.` }
  }

  const read = readBoundedRegularFile(filePath)
  if (read === undefined) {
    return { kind: "conflict", reason: `${filePath} is oversized or unreadable; refusing to touch unmanaged file.` }
  }

  if (!hasShimOwnershipMarker(read.content, id, filename, legacyMarkerPrefixes)) {
    if (id === "opencode" && filename === "opencode" && stockLauncher?.isKnown(read.content, checkoutDir) === true) {
      return { kind: "legacy-launcher", content: read.content, executable: read.executable }
    }
    return { kind: "conflict", reason: `${filePath} exists without the ${SHIM_MARKER_PREFIX}${id} ownership marker.` }
  }

  return { kind: "managed", content: read.content, executable: read.executable }
}

function assertValidTargetScript(scriptPath: string): { ok: true } | { ok: false; reason: string } {
  const st = lstatSync(scriptPath, { throwIfNoEntry: false })
  if (st === undefined) {
    return { ok: false, reason: `Target script does not exist: ${scriptPath}` }
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: `Target script is not a regular file: ${scriptPath}` }
  }
  return { ok: true }
}

function assertSafeBinDir(binDir: string, createIfMissing: boolean): void {
  validateHostAbsoluteDir(binDir, "binDir")
  const existing = lstatSync(binDir, { throwIfNoEntry: false })
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`binDir must be a regular directory, not a symlink or file: ${binDir}`)
    }
    return
  }
  if (createIfMissing) {
    mkdirSync(binDir, { recursive: true })
  }
}

function writeShimAtomically(filePath: string, content: string, mode: number, targetPlatform: SupportedPlatform): void {
  const dir = dirname(filePath)
  const tmpName = `.${posix.basename(filePath.replaceAll("\\", "/"))}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
  const tmpPath = join(dir, tmpName)
  try {
    writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx", mode })
    if (process.platform !== "win32" && targetPlatform !== "win32") {
      chmodSync(tmpPath, mode)
    }
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

function resolveRequestedShims(
  ids?: readonly CliShimId[],
  extraShims?: readonly CliShimDefinition[],
): readonly CliShimDefinition[] {
  const all = listCliShims(extraShims)
  if (ids === undefined) return all.filter((shim) => shim.defaultIncluded !== false)
  const seen = new Set<CliShimId>()
  const result: CliShimDefinition[] = []
  for (const id of ids) {
    const shim = getCliShim(id, extraShims)
    if (!seen.has(shim.id)) {
      seen.add(shim.id)
      result.push(shim)
    }
  }
  return result
}

function buildReceipt(
  shim: CliShimDefinition,
  scriptPath: string,
  binDir: string,
  rendered: readonly RenderedShimFile[],
): CliShimReceipt {
  const files: CliShimFileReceipt[] = rendered.map((file) => ({
    filename: file.filename,
    path: join(binDir, file.filename),
    sha256: file.sha256,
  }))
  return {
    id: shim.id,
    commandName: shim.commandName,
    scriptPath,
    files,
    combinedSha256: computeCombinedSha256(files),
  }
}

export function installCliShims(options: CliShimsOptions): CliShimsInstallResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  validateHostAbsoluteDir(options.checkoutDir, "checkoutDir")
  assertSafeBinDir(options.binDir, true)
  const shims = resolveRequestedShims(options.ids, options.extraShims)
  const entries: CliShimInstallEntry[] = []
  let ok = true

  for (const shim of shims) {
    const scriptPath = join(options.checkoutDir, ...shim.scriptRelPath.split("/"))
    if (!shim.platforms.includes(platform)) {
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "not-applicable",
        scriptPath,
        paths: [],
        receipt: null,
        detail: `Shim ${shim.id} is not applicable on ${platform}.`,
      })
      continue
    }

    const rendered = renderShimFiles({
      shim,
      checkoutDir: options.checkoutDir,
      platform,
      nodePath: options.nodePath,
    })
    const paths = rendered.map((file) => join(options.binDir, file.filename))

    const targetCheck = assertValidTargetScript(scriptPath)
    if (!targetCheck.ok) {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "missing-target",
        scriptPath,
        paths,
        receipt: null,
        detail: targetCheck.reason,
      })
      continue
    }

    // Inspect all target files for this shim before writing any file.
    const inspections = rendered.map((file) => {
      const targetPath = join(options.binDir, file.filename)
      return {
        file,
        targetPath,
        state: inspectShimTarget(
          targetPath,
          file.filename,
          shim.id,
          scriptPath,
          options.checkoutDir,
          options.stockLauncher,
          options.legacyMarkerPrefixes,
        ),
      }
    })

    const conflict = inspections.find((item) => item.state.kind === "conflict")
    if (conflict !== undefined && conflict.state.kind === "conflict") {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "conflict",
        scriptPath,
        paths,
        receipt: null,
        detail: conflict.state.reason,
      })
      continue
    }

    const needsExecCheck = process.platform !== "win32" && platform !== "win32"
    const allUpToDate = inspections.every(
      (item) =>
        item.state.kind === "managed" &&
        item.state.content === item.file.content &&
        (!needsExecCheck || item.state.executable),
    )

    const receipt = buildReceipt(shim, scriptPath, options.binDir, rendered)
    if (allUpToDate) {
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "up-to-date",
        scriptPath,
        paths,
        receipt,
        detail: `Shim ${shim.commandName} is up to date.`,
      })
      continue
    }

    const hadLegacySymlink = inspections.some((item) => item.state.kind === "legacy-symlink")
    const hadLegacyLauncher = inspections.some((item) => item.state.kind === "legacy-launcher")
    const hadAnyManaged = inspections.some((item) => item.state.kind === "managed")
    const allExisted = inspections.every((item) => item.state.kind !== "absent")

    for (const item of inspections) {
      writeShimAtomically(item.targetPath, item.file.content, item.file.mode, platform)
    }

    const status: CliShimInstallStatus = hadLegacySymlink || hadLegacyLauncher
      ? "migrated"
      : allExisted && hadAnyManaged
        ? "updated"
        : "installed"

    const detail = hadLegacySymlink
      ? `Migrated legacy symlink for ${shim.commandName} to managed wrapper.`
      : hadLegacyLauncher
        ? `Migrated legacy launcher for ${shim.commandName} to managed wrapper.`
        : status === "updated"
          ? `Updated managed shim for ${shim.commandName}.`
          : `Installed managed shim for ${shim.commandName}.`

    entries.push({
      id: shim.id,
      commandName: shim.commandName,
      status,
      scriptPath,
      paths,
      receipt,
      detail,
    })
  }

  return {
    ok,
    platform,
    checkoutDir: options.checkoutDir,
    binDir: options.binDir,
    shims: entries,
  }
}

export function checkCliShims(options: CliShimsOptions): CliShimsCheckResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  validateHostAbsoluteDir(options.checkoutDir, "checkoutDir")
  assertSafeBinDir(options.binDir, false)
  const shims = resolveRequestedShims(options.ids, options.extraShims)
  const entries: CliShimCheckEntry[] = []
  let ok = true

  for (const shim of shims) {
    const scriptPath = join(options.checkoutDir, ...shim.scriptRelPath.split("/"))
    if (!shim.platforms.includes(platform)) {
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "not-applicable",
        scriptPath,
        paths: [],
        receipt: null,
        detail: `Shim ${shim.id} is not applicable on ${platform}.`,
      })
      continue
    }

    const rendered = renderShimFiles({
      shim,
      checkoutDir: options.checkoutDir,
      platform,
      nodePath: options.nodePath,
    })
    const paths = rendered.map((file) => join(options.binDir, file.filename))

    const targetCheck = assertValidTargetScript(scriptPath)
    if (!targetCheck.ok) {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "missing-target",
        scriptPath,
        paths,
        receipt: null,
        detail: targetCheck.reason,
      })
      continue
    }

    const inspections = rendered.map((file) => {
      const targetPath = join(options.binDir, file.filename)
      return {
        file,
        targetPath,
        state: inspectShimTarget(
          targetPath,
          file.filename,
          shim.id,
          scriptPath,
          options.checkoutDir,
          options.stockLauncher,
          options.legacyMarkerPrefixes,
        ),
      }
    })

    const conflict = inspections.find((item) => item.state.kind === "conflict")
    if (conflict !== undefined && conflict.state.kind === "conflict") {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "conflict",
        scriptPath,
        paths,
        receipt: null,
        detail: conflict.state.reason,
      })
      continue
    }

    if (inspections.some((item) => item.state.kind === "legacy-symlink")) {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "legacy-symlink",
        scriptPath,
        paths,
        receipt: null,
        detail: `Legacy symlink found for ${shim.commandName}; run install to migrate to managed shim.`,
      })
      continue
    }

    if (inspections.some((item) => item.state.kind === "absent")) {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "missing",
        scriptPath,
        paths,
        receipt: null,
        detail: `Shim ${shim.commandName} is not installed in ${options.binDir}.`,
      })
      continue
    }

    const needsExecCheck = process.platform !== "win32" && platform !== "win32"
    const allUpToDate = inspections.every(
      (item) =>
        item.state.kind === "managed" &&
        item.state.content === item.file.content &&
        (!needsExecCheck || item.state.executable),
    )

    if (!allUpToDate) {
      ok = false
      const hadLegacyLauncher = inspections.some((item) => item.state.kind === "legacy-launcher")
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "stale",
        scriptPath,
        paths,
        receipt: null,
        detail: hadLegacyLauncher
          ? `Legacy launcher found for ${shim.commandName}; run install to migrate to managed shim.`
          : `Shim ${shim.commandName} is out of date with ${scriptPath}.`,
      })
      continue
    }

    entries.push({
      id: shim.id,
      commandName: shim.commandName,
      status: "up-to-date",
      scriptPath,
      paths,
      receipt: buildReceipt(shim, scriptPath, options.binDir, rendered),
      detail: `Shim ${shim.commandName} is up to date.`,
    })
  }

  return {
    ok,
    platform,
    checkoutDir: options.checkoutDir,
    binDir: options.binDir,
    shims: entries,
  }
}

export function uninstallCliShims(options: CliShimsOptions): CliShimsUninstallResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  validateHostAbsoluteDir(options.checkoutDir, "checkoutDir")
  assertSafeBinDir(options.binDir, false)
  const shims = resolveRequestedShims(options.ids, options.extraShims)
  const entries: CliShimUninstallEntry[] = []
  let ok = true

  for (const shim of shims) {
    const scriptPath = join(options.checkoutDir, ...shim.scriptRelPath.split("/"))
    if (!shim.platforms.includes(platform)) {
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "not-applicable",
        paths: [],
        detail: `Shim ${shim.id} is not applicable on ${platform}.`,
      })
      continue
    }

    const rendered = renderShimFiles({
      shim,
      checkoutDir: options.checkoutDir,
      platform,
      nodePath: options.nodePath,
    })
    const paths = rendered.map((file) => join(options.binDir, file.filename))

    const inspections = rendered.map((file) => {
      const targetPath = join(options.binDir, file.filename)
      return {
        targetPath,
        state: inspectShimTarget(
          targetPath,
          file.filename,
          shim.id,
          scriptPath,
          options.checkoutDir,
          options.stockLauncher,
          options.legacyMarkerPrefixes,
        ),
      }
    })

    const conflict = inspections.find((item) => item.state.kind === "conflict")
    if (conflict !== undefined && conflict.state.kind === "conflict") {
      ok = false
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "conflict",
        paths,
        detail: conflict.state.reason,
      })
      continue
    }

    const removable = inspections.filter((item) => item.state.kind !== "absent")
    if (removable.length === 0) {
      entries.push({
        id: shim.id,
        commandName: shim.commandName,
        status: "absent",
        paths,
        detail: `Shim ${shim.commandName} is already absent.`,
      })
      continue
    }

    for (const item of removable) {
      unlinkSync(item.targetPath)
    }

    entries.push({
      id: shim.id,
      commandName: shim.commandName,
      status: "removed",
      paths: removable.map((item) => item.targetPath),
      detail: `Removed managed shim for ${shim.commandName}.`,
    })
  }

  return {
    ok,
    platform,
    checkoutDir: options.checkoutDir,
    binDir: options.binDir,
    shims: entries,
  }
}

function cliShimsUsage(extraShims?: readonly CliShimDefinition[]): string {
  const ids = listCliShims(extraShims).map((entry) => entry.id)
  return [
    "Usage: cli-shims.ts <--install | --check | --uninstall> [options]",
    "",
    "Options:",
    `  --only <ids>           Comma-separated shim IDs (${ids.join(", ")})`,
    "  --bin-dir <dir>        Target bin directory (default: ~/.local/bin)",
    "  --checkout-dir <dir>   Checkout root directory (default: repository root)",
    "  --node-path <path>     Explicit absolute Node binary path for shims",
    "  --platform <os>        Override platform (darwin, linux, win32)",
    "  --json                 Print machine-readable JSON result",
    "  --help                 Show this help message",
  ].join("\n")
}

type CliShimsAction = "install" | "check" | "uninstall"

export interface ParsedCliShimsArgs {
  readonly action: CliShimsAction
  readonly ids: readonly CliShimId[] | undefined
  readonly binDir: string
  readonly checkoutDir: string
  readonly nodePath: string | undefined
  readonly platform: SupportedPlatform
  readonly json: boolean
}

function takeCliShimsValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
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

export function parseCliShimsArgs(
  argv: readonly string[],
  defaults: {
    checkoutDir: string
    binDir: string
    platform: SupportedPlatform
    extraShims?: readonly CliShimDefinition[]
  },
): ParsedCliShimsArgs | "help" {
  let action: CliShimsAction | undefined
  let ids: CliShimId[] | undefined
  let binDir = defaults.binDir
  let checkoutDir = defaults.checkoutDir
  let nodePath: string | undefined
  let platform = defaults.platform
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") return "help"
    if (arg === "--install" || arg === "--check" || arg === "--uninstall") {
      const chosen: CliShimsAction = arg === "--install" ? "install" : arg === "--check" ? "check" : "uninstall"
      if (action !== undefined && action !== chosen) {
        throw new Error("Specify only one of --install, --check, or --uninstall.")
      }
      action = chosen
      continue
    }
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--only" || arg.startsWith("--only=")) {
      const taken = takeCliShimsValue(argv, i, "--only")
      i = taken.nextIndex
      const parsed = taken.value.split(",").map((part) => part.trim()).filter((part) => part !== "")
      if (parsed.length === 0) throw new Error("--only requires at least one shim ID.")
      ids = parsed.map((id) => getCliShim(id, defaults.extraShims).id)
      continue
    }
    if (arg === "--bin-dir" || arg.startsWith("--bin-dir=")) {
      const taken = takeCliShimsValue(argv, i, "--bin-dir")
      i = taken.nextIndex
      binDir = taken.value
      continue
    }
    if (arg === "--checkout-dir" || arg.startsWith("--checkout-dir=")) {
      const taken = takeCliShimsValue(argv, i, "--checkout-dir")
      i = taken.nextIndex
      checkoutDir = taken.value
      continue
    }
    if (arg === "--node-path" || arg.startsWith("--node-path=")) {
      const taken = takeCliShimsValue(argv, i, "--node-path")
      i = taken.nextIndex
      nodePath = taken.value
      continue
    }
    if (arg === "--platform" || arg.startsWith("--platform=")) {
      const taken = takeCliShimsValue(argv, i, "--platform")
      i = taken.nextIndex
      platform = resolveSupportedPlatform(taken.value as NodeJS.Platform)
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }

  if (action === undefined) {
    throw new Error("Missing action: specify one of --install, --check, or --uninstall.")
  }

  return { action, ids, binDir, checkoutDir, nodePath, platform, json }
}

export function runCliShimsCli(
  argv: readonly string[],
  defaultCheckoutDir: string,
  stockLauncher?: SiteStockLauncher,
  legacyMarkerPrefixes?: readonly string[],
  extraShims?: readonly CliShimDefinition[],
): number {
  const usage = cliShimsUsage(extraShims)
  let parsed: ParsedCliShimsArgs | "help"
  try {
    parsed = parseCliShimsArgs(argv, {
      checkoutDir: defaultCheckoutDir,
      binDir: defaultBinDir(homedir()),
      platform: resolveSupportedPlatform(),
      extraShims,
    })
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`)
    return 2
  }

  if (parsed === "help") {
    console.log(usage)
    return 0
  }

  const options = {
    checkoutDir: parsed.checkoutDir,
    binDir: parsed.binDir,
    ids: parsed.ids,
    platform: parsed.platform,
    nodePath: parsed.nodePath,
    stockLauncher,
    legacyMarkerPrefixes,
    extraShims,
  }

  const result = parsed.action === "install"
    ? installCliShims(options)
    : parsed.action === "check"
      ? checkCliShims(options)
      : uninstallCliShims(options)

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const shim of result.shims) {
      console.log(`[${shim.status}] ${shim.id}: ${shim.detail}`)
    }
  }

  return result.ok ? 0 : 1
}
