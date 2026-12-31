import { createHash, randomBytes } from "node:crypto"
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep, win32 } from "node:path"
import { shellQuote } from "@opencode-kit/remote-run/ssh"

export const SYNC_STATE_SCHEMA_VERSION = 1 as const

export type ActivationLevel = "none" | "reload" | "service" | "desktop" | "service+desktop"
export type ManagedArtifactKind = "opencode-config" | "instructions" | "instruction-receipt" | "cli-shim" | "skill" | "desktop-override" | "scheduled-check"
export type ManagedArtifact = {
  readonly kind: ManagedArtifactKind
  readonly path: string
  readonly id?: string
  readonly sha256?: string
  readonly mode?: string
  readonly backupPath?: string
}
export type PendingRestart = {
  readonly level: "reload" | "service" | "desktop" | "service+desktop"
  readonly reason: string
  readonly command: string
  readonly busySessions: readonly string[]
}
export type SyncHashes = {
  readonly lockfile: string | null
  readonly patches: string | null
  readonly compiledConfig: string | null
  readonly instructions: string | null
  readonly helpers: Readonly<Record<string, string>>
  readonly shims: Readonly<Record<string, string>>
  readonly skills: Readonly<Record<string, string>>
  readonly desktopOverrides: Readonly<Record<string, string>>
}
export type SyncState = {
  readonly schemaVersion: 1
  readonly appliedCommit: string | null
  readonly installedOpencodeVersion: string | null
  readonly knownPacks: readonly string[]
  readonly hashes: SyncHashes
  readonly pendingRestart: PendingRestart | null
  readonly managedArtifacts: readonly ManagedArtifact[]
}

const ARTIFACT_KINDS: readonly ManagedArtifactKind[] = ["opencode-config", "instructions", "instruction-receipt", "cli-shim", "skill", "desktop-override", "scheduled-check"]
const RESTART_LEVELS: readonly PendingRestart["level"][] = ["reload", "service", "desktop", "service+desktop"]

/** The file was written by a checkout with another schema, so a person must update or migrate before anything is applied. */
export class SyncStateSchemaVersionError extends Error {
  readonly foundVersion: number
  readonly expectedVersion: number
  constructor(foundVersion: number, expectedVersion: number = SYNC_STATE_SCHEMA_VERSION) {
    super(`sync-state.json: schemaVersion must be ${expectedVersion}, not ${foundVersion}; use the checkout that wrote it`)
    this.name = "SyncStateSchemaVersionError"
    this.foundVersion = foundVersion
    this.expectedVersion = expectedVersion
  }
}

export function emptySyncState(): SyncState {
  return {
    schemaVersion: SYNC_STATE_SCHEMA_VERSION,
    appliedCommit: null,
    installedOpencodeVersion: null,
    knownPacks: [],
    hashes: { lockfile: null, patches: null, compiledConfig: null, instructions: null, helpers: {}, shims: {}, skills: {}, desktopOverrides: {} },
    pendingRestart: null,
    managedArtifacts: [],
  }
}

export function syncStatePath(configDir: string): string {
  return join(configDir, "sync-state.json")
}

export function machineManifestPath(configDir: string): string {
  return join(configDir, "machine.json")
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code

/** Null only when the file does not exist. */
export function sha256File(filePath: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(filePath)).digest("hex")
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
}

const MAX_LINKS = 40

const WINDOWS_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"])
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

/**
 * Bounded synchronous rename helper that retries transient Windows antivirus/indexer
 * sharing violations (`EPERM`, `EBUSY`, `EACCES`). On POSIX, performs a single rename.
 */
export function renameWithRetrySync(
  oldPath: string,
  newPath: string,
  options: {
    readonly maxAttempts?: number
    readonly baseDelayMs?: number
    readonly platform?: NodeJS.Platform
    readonly rename?: (from: string, to: string) => void
  } = {},
): void {
  const {
    maxAttempts = 6,
    baseDelayMs = 15,
    platform = process.platform,
    rename = renameSync,
  } = options
  if (platform !== "win32" || maxAttempts <= 1) {
    rename(oldPath, newPath)
    return
  }
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      rename(oldPath, newPath)
      return
    } catch (error) {
      const code = errorCode(error)
      if (attempt >= maxAttempts || code === undefined || !WINDOWS_RETRYABLE_RENAME_CODES.has(code)) {
        throw error
      }
      sleepSync(baseDelayMs * attempt)
    }
  }
}

function isWindowsDriveOrUnc(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
}

/** Resolves a path for host comparison, case-folding on Windows. */
export function hostPathKey(filePath: string, platform: NodeJS.Platform = process.platform): string {
  const resolved =
    platform === process.platform
      ? resolve(filePath)
      : platform === "win32" && isWindowsDriveOrUnc(filePath)
        ? win32.resolve(filePath)
        : platform !== "win32" && filePath.startsWith("/")
          ? posix.resolve(filePath)
          : resolve(filePath)
  return platform === "win32" ? resolved.toLowerCase() : resolved
}

/**
 * Compares two host paths for equality using `realpathSync.native` when on the active host
 * (falling back to lexical normalization for missing paths) and case-folding on `win32`.
 */
export function sameHostPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const keyA = hostPathKey(a, platform)
  const keyB = hostPathKey(b, platform)
  if (keyA === keyB) return true
  if (platform !== process.platform) return false
  const canonicalize = (target: string): string => {
    const abs = resolve(target)
    try {
      const real = realpathSync.native(abs)
      return platform === "win32" ? real.toLowerCase() : real
    } catch {
      try {
        const partial = canonicalPath(abs)
        return platform === "win32" ? partial.toLowerCase() : partial
      } catch {
        return platform === "win32" ? abs.toLowerCase() : abs
      }
    }
  }
  return canonicalize(a) === canonicalize(b)
}

/** The real location of a path, resolved as far down as it exists. */
function canonicalPath(path: string): string {
  const absolute = resolve(path)
  // The native version also corrects letter case on case-insensitive disks.
  try { return realpathSync.native(absolute) }
  catch (error) {
    const parent = dirname(absolute)
    if (errorCode(error) !== "ENOENT" || parent === absolute) throw error
    return join(canonicalPath(parent), basename(absolute))
  }
}

function isWithin(path: string, directory: string): boolean {
  const inside = relative(directory, path)
  return inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)
}

/** Splits a path into raw segments without collapsing `..` across symlinks. */
function splitRawSegments(rawPath: string): { readonly root: string; readonly segments: string[] } {
  const { root } = parse(rawPath)
  const rest = rawPath.slice(root.length)
  return { root, segments: rest.split(/[\\/]+/).filter(part => part.length > 0) }
}

/**
 * Throws when a path is in `<configDir>/secrets`, by name or through any symlink on the way.
 * Walks path components one step at a time (expanding intermediate symlinks before collapsing `..`),
 * matching kernel traversal semantics. Opens nothing.
 */
export function assertPathOutsideSecrets(targetPath: string, configDir: string): void {
  const lexicalSecrets = resolve(join(configDir, "secrets"))
  const directories = [lexicalSecrets, canonicalPath(lexicalSecrets)]
  const check = (candidate: string): void => {
    if (directories.some(directory => isWithin(candidate, directory))) {
      throw new Error("Refusing to read path inside secrets directory")
    }
  }
  const initial = isAbsolute(targetPath) ? targetPath : join(process.cwd(), targetPath)
  check(resolve(initial))

  const parsed = splitRawSegments(initial)
  let current = parsed.root
  const queue = [...parsed.segments]
  let links = 0

  while (queue.length > 0) {
    const segment = queue.shift()!
    if (segment === "" || segment === ".") continue
    if (segment === "..") {
      current = dirname(current)
      check(current)
      continue
    }
    const next = join(current, segment)
    check(next)
    const stat = lstatSync(next, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() === true) {
      links += 1
      if (links > MAX_LINKS) throw new Error(`Too many symbolic links at ${targetPath}`)
      const target = readlinkSync(next)
      const expanded = splitRawSegments(target)
      if (isAbsolute(target)) {
        current = expanded.root
        check(current)
      }
      queue.unshift(...expanded.segments)
      continue
    }
    current = next
  }

  check(current)
  check(canonicalPath(current))
}

function assertReadableFile(filePath: string, configDir: string): void {
  assertPathOutsideSecrets(filePath, configDir)
  if (!statSync(filePath).isFile()) throw new Error(`Refusing to read ${filePath}: it is not a regular file`)
}

/** Reads a text file that must not be a secret. A missing file throws ENOENT. */
export function readSafeTextFile(filePath: string, configDir: string): string {
  assertReadableFile(filePath, configDir)
  return readFileSync(filePath, "utf8")
}

/** Hashes a file that must not be a secret. Null only when nothing is at the path; a symlink that leads nowhere throws. */
export function sha256SafeFile(filePath: string, configDir: string): string | null {
  if (lstatSync(filePath, { throwIfNoEntry: false }) === undefined) return null
  assertReadableFile(filePath, configDir)
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function fail(path: string, problem: string): never {
  throw new Error(`sync-state.json: ${path} ${problem}`)
}

/** An object with exactly the required keys, plus any of the optional ones. */
function fields(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, "must be an object")
  const missing = required.filter(key => !Object.hasOwn(value, key))
  if (missing.length > 0) fail(path, `is missing ${missing.join(", ")}`)
  const unknown = Object.keys(value).filter(key => !required.includes(key) && !optional.includes(key))
  if (unknown.length > 0) fail(path, `has unknown fields: ${unknown.join(", ")}`)
  return value as Record<string, unknown>
}

function text(value: unknown, path: string): string {
  return typeof value === "string" && value !== "" ? value : fail(path, "must be a nonempty string")
}

const textOrNull = (value: unknown, path: string) => value === null ? null : text(value, path)

function list<T>(value: unknown, path: string, each: (item: unknown, path: string) => T): T[] {
  if (!Array.isArray(value)) fail(path, "must be a list")
  return value.map((item, index) => each(item, `${path}[${index}]`))
}

function oneOf<T extends string>(value: unknown, path: string, choices: readonly T[]): T {
  const found = choices.find(choice => choice === value)
  return found === undefined ? fail(path, `must be one of: ${choices.join(", ")}`) : found
}

function hashMap(value: unknown, path: string): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, "must be an object")
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, text(item, `${path}.${key}`)]))
}

function artifact(value: unknown, path: string): ManagedArtifact {
  const optional = ["id", "sha256", "mode", "backupPath"] as const
  const input = fields(value, path, ["kind", "path"], optional)
  return {
    kind: oneOf(input.kind, `${path}.kind`, ARTIFACT_KINDS),
    path: text(input.path, `${path}.path`),
    ...Object.fromEntries(optional.filter(key => input[key] !== undefined).map(key => [key, text(input[key], `${path}.${key}`)])),
  }
}

/** Refuses anything it does not fully understand, because uninstall deletes what this file lists. */
export function validateSyncState(input: unknown): SyncState {
  if (input !== null && typeof input === "object" && "schemaVersion" in input && input.schemaVersion !== SYNC_STATE_SCHEMA_VERSION) {
    if (typeof input.schemaVersion === "number") throw new SyncStateSchemaVersionError(input.schemaVersion)
    fail("schemaVersion", `must be ${SYNC_STATE_SCHEMA_VERSION}, not ${JSON.stringify(input.schemaVersion)}; use the checkout that wrote it`)
  }
  const root = fields(input, "the root", ["schemaVersion", "appliedCommit", "installedOpencodeVersion", "knownPacks", "hashes", "pendingRestart", "managedArtifacts"])
  const hashes = fields(root.hashes, "hashes", ["lockfile", "patches", "compiledConfig", "instructions", "helpers", "shims", "skills", "desktopOverrides"])
  const restart = root.pendingRestart === null ? null : fields(root.pendingRestart, "pendingRestart", ["level", "reason", "command", "busySessions"])
  return {
    schemaVersion: SYNC_STATE_SCHEMA_VERSION,
    appliedCommit: textOrNull(root.appliedCommit, "appliedCommit"),
    installedOpencodeVersion: textOrNull(root.installedOpencodeVersion, "installedOpencodeVersion"),
    knownPacks: list(root.knownPacks, "knownPacks", text),
    hashes: {
      lockfile: textOrNull(hashes.lockfile, "hashes.lockfile"),
      patches: textOrNull(hashes.patches, "hashes.patches"),
      compiledConfig: textOrNull(hashes.compiledConfig, "hashes.compiledConfig"),
      instructions: textOrNull(hashes.instructions, "hashes.instructions"),
      helpers: hashMap(hashes.helpers, "hashes.helpers"),
      shims: hashMap(hashes.shims, "hashes.shims"),
      skills: hashMap(hashes.skills, "hashes.skills"),
      desktopOverrides: hashMap(hashes.desktopOverrides, "hashes.desktopOverrides"),
    },
    pendingRestart: restart === null ? null : {
      level: oneOf(restart.level, "pendingRestart.level", RESTART_LEVELS),
      reason: text(restart.reason, "pendingRestart.reason"),
      command: text(restart.command, "pendingRestart.command"),
      busySessions: list(restart.busySessions, "pendingRestart.busySessions", text),
    },
    managedArtifacts: list(root.managedArtifacts, "managedArtifacts", artifact),
  }
}

/** Null only when this machine has never been synced; an unreadable or malformed file throws. */
export function readSyncState(configDir: string): SyncState | null {
  let source: string
  try {
    source = readSafeTextFile(syncStatePath(configDir), configDir)
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null
    throw error
  }
  let parsed: unknown
  // The parser's message can quote the file.
  try { parsed = JSON.parse(source) } catch { throw new Error("sync-state.json is not valid JSON") }
  return validateSyncState(parsed)
}

export function writeSyncState(configDir: string, state: SyncState): string {
  const path = syncStatePath(configDir)
  atomicWriteFile(path, `${JSON.stringify(validateSyncState(state), null, 2)}\n`)
  return path
}

/**
 * Replaces a file in one step, so a reader sees the old or the new contents and never part of either. Without
 * `mode`, keeps an existing file's permissions and makes a new file private to the user on POSIX (on Windows,
 * POSIX mode bits do not enforce NTFS ACLs; user-profile directory ACLs govern privacy). A symlink is replaced,
 * not written through.
 */
export function atomicWriteFile(filePath: string, content: string | Uint8Array, options: { readonly mode?: number } = {}): void {
  const directory = dirname(filePath)
  mkdirSync(directory, { recursive: true })
  const current = options.mode === undefined ? statSync(filePath, { throwIfNoEntry: false }) : undefined
  const mode = options.mode !== undefined ? options.mode : current === undefined ? 0o600 : current.mode & 0o777
  const temporary = join(directory, `.${basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  try {
    writeFileSync(temporary, content, { encoding: "utf8", flag: "wx", mode, flush: true })
    // The umask can remove bits from the mode a file is created with on POSIX.
    // On Windows, chmodSync only toggles the DOS read-only bit and does not set NTFS ACLs.
    if (options.mode !== undefined && process.platform !== "win32") chmodSync(temporary, mode)
    renameWithRetrySync(temporary, filePath)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
}

// ---- Backups ----

export type BackupRecord = {
  readonly original: string
  readonly backup: string
  readonly rollbackCommand: string
  readonly wasSymlink: boolean
  readonly symlinkTarget?: string
}

const MAX_BACKUP_SUFFIX = 999

/** Throws when an existing part of the path, from `rootBoundary` down, is a symlink or not a folder. */
function checkBackupPath(backupDir: string, rootBoundary: string | undefined): void {
  const target = resolve(backupDir)
  const paths = [target]
  if (rootBoundary !== undefined) {
    const root = resolve(rootBoundary)
    const inside = relative(root, target)
    if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`The backup folder ${target} is outside ${root}`)
    for (let path = target; !sameHostPath(path, root) && path !== dirname(path);) paths.unshift(path = dirname(path))
  }
  for (const path of paths) {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info === undefined) continue
    if (info.isSymbolicLink()) throw new Error(`Refusing to use the backup folder ${target}: ${path} is a symbolic link`)
    if (!info.isDirectory()) throw new Error(`Refusing to use the backup folder ${target}: ${path} is not a folder`)
  }
}

/**
 * Creates the backup folder, or makes an existing one private to the user on POSIX, unless a symlink could send
 * backups somewhere else. On Windows, POSIX mode bits do not enforce NTFS ACLs (privacy is inherited from the
 * user profile directory ACL). A dry run only checks.
 */
export function assertSafeBackupDir(backupDir: string, rootBoundary?: string, options: { readonly dryRun?: boolean } = {}): void {
  checkBackupPath(backupDir, rootBoundary)
  if (options.dryRun === true) return
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  checkBackupPath(backupDir, rootBoundary)
  if (process.platform !== "win32") chmodSync(backupDir, 0o700)
}

/** Creates a private file, or returns false when anything already has that name. */
function createExclusively(path: string, content: string | Uint8Array): boolean {
  let file: number
  try { file = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600) }
  catch (error) {
    if (errorCode(error) === "EEXIST") return false
    throw error
  }
  try {
    try {
      writeFileSync(file, content)
      if (process.platform !== "win32") fchmodSync(file, 0o600)
      fsyncSync(file)
    } finally { closeSync(file) }
  } catch (error) {
    rmSync(path, { force: true })
    throw error
  }
  return true
}

/** Writes to the first unused backup name and returns it. Without `content`, for a dry run, only finds the name. */
function writeBackup(backupDir: string, name: string, content: string | Uint8Array | undefined): string {
  for (let suffix = 0; suffix <= MAX_BACKUP_SUFFIX; suffix += 1) {
    const path = join(backupDir, suffix === 0 ? name : `${name}.${suffix}`)
    if (content === undefined ? lstatSync(path, { throwIfNoEntry: false }) === undefined : createExclusively(path, content)) return path
  }
  throw new Error(`${backupDir} already holds ${MAX_BACKUP_SUFFIX + 1} backups named ${name}`)
}

// PowerShell treats ASCII apostrophe plus Unicode typographic quotes (\u2018-\u201F) as string delimiters.
const POWERSHELL_UNSAFE_SINGLE_QUOTE_RE = /[\u2018-\u201F\r\n]/

/**
 * Quotes a literal string for PowerShell so ASCII apostrophes, Unicode typographic quotes
 * (\u2018-\u201F), and line breaks cannot terminate or break out of a single-quoted literal.
 */
export function quotePowerShellLiteral(value: string): string {
  if (value.includes("\0")) {
    throw new Error("PowerShell literal cannot contain NUL bytes.")
  }
  if (!POWERSHELL_UNSAFE_SINGLE_QUOTE_RE.test(value)) {
    return `'${value.replaceAll("'", "''")}'`
  }
  const parts: string[] = []
  let segment = ""
  const flush = (): void => {
    if (segment.length > 0) {
      parts.push(`'${segment.replaceAll("'", "''")}'`)
      segment = ""
    }
  }
  for (const ch of value) {
    if (POWERSHELL_UNSAFE_SINGLE_QUOTE_RE.test(ch)) {
      flush()
      const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")
      parts.push(`[char]0x${hex}`)
    } else {
      segment += ch
    }
  }
  flush()
  if (parts.length === 0) return "''"
  if (!parts[0]!.startsWith("'")) {
    parts.unshift("''")
  }
  return `(${parts.join(" + ")})`
}

function buildRollbackCommand(
  kind: "file" | "symlink",
  sourceOrTarget: string,
  originalPath: string,
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    if (kind === "symlink") {
      return `New-Item -ItemType SymbolicLink -Path ${quotePowerShellLiteral(originalPath)} -Target ${quotePowerShellLiteral(sourceOrTarget)} -Force`
    }
    return `Copy-Item -LiteralPath ${quotePowerShellLiteral(sourceOrTarget)} -Destination ${quotePowerShellLiteral(originalPath)} -Force`
  }
  if (kind === "symlink") {
    return `ln -sfn ${shellQuote(sourceOrTarget)} ${shellQuote(originalPath)}`
  }
  return `cp ${shellQuote(sourceOrTarget)} ${shellQuote(originalPath)}`
}

/**
 * Copies a file aside without replacing an earlier backup. For a symlink it records only where the link points: the
 * target can be a secret, so it is never opened. A dry run makes the same checks and writes nothing.
 */
export function createPrivateBackup(
  originalPath: string,
  backupDir: string,
  filename: string,
  options: { readonly configDir?: string; readonly dryRun?: boolean; readonly platform?: NodeJS.Platform } = {},
): BackupRecord {
  const { configDir, dryRun = false, platform = process.platform } = options
  if (filename === "" || filename === "." || filename === ".." || /[\\/]/.test(filename)) throw new Error(`Invalid backup name: ${filename}`)
  assertSafeBackupDir(backupDir, configDir, { dryRun })
  const info = lstatSync(originalPath)
  if (info.isSymbolicLink()) {
    const target = readlinkSync(originalPath)
    const metadata = { original: originalPath, target, resolvedTarget: resolve(dirname(originalPath), target) }
    const backup = writeBackup(backupDir, `${filename}.symlink.json`, dryRun ? undefined : `${JSON.stringify(metadata, null, 2)}\n`)
    return { original: originalPath, backup, rollbackCommand: buildRollbackCommand("symlink", target, originalPath, platform), wasSymlink: true, symlinkTarget: target }
  }
  if (!info.isFile()) throw new Error(`Refusing to back up ${originalPath}: it is neither a regular file nor a symbolic link`)
  if (configDir !== undefined) assertPathOutsideSecrets(originalPath, configDir)
  const backup = writeBackup(backupDir, `${filename}.bak`, dryRun ? undefined : readFileSync(originalPath))
  return { original: originalPath, backup, rollbackCommand: buildRollbackCommand("file", backup, originalPath, platform), wasSymlink: false }
}

const PROTECTED_USER_BASENAMES = new Set([
  "opencode.db",
  "opencode.db-wal",
  "opencode.db-shm",
  "machine.json",
  "machine-local.md",
  "machine-rules.md",
  "machine-notes.md",
  "auth.json",
  "oauth.json",
  "credentials.json",
  ".zshrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zprofile",
  ".zshenv",
  ".cshrc",
  ".tcshrc",
  ".kshrc",
  "config.fish",
  "microsoft.powershell_profile.ps1",
  "profile.ps1",
])

const PROTECTED_CONFIG_SUBDIRS = new Set(["secrets", "backups"])

export function isInsideOrEqual(
  parentDir: string,
  candidatePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const useWin32 = platform === "win32" && (process.platform === "win32" || isWindowsDriveOrUnc(parentDir) || isWindowsDriveOrUnc(candidatePath))
  const pathMod = useWin32 ? win32 : platform === process.platform ? { relative, sep, isAbsolute } : posix
  const rel = pathMod.relative(parentDir, candidatePath)
  if (rel === "") return true
  return rel !== ".." && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel)
}

function isProtectedDatabaseBasename(lowerBase: string): boolean {
  return (
    lowerBase.startsWith("opencode.db") ||
    lowerBase.endsWith(".sqlite") ||
    lowerBase.endsWith(".sqlite3") ||
    lowerBase.endsWith(".db") ||
    lowerBase.endsWith(".db-wal") ||
    lowerBase.endsWith(".db-shm") ||
    lowerBase.endsWith(".db-journal")
  )
}

function checkProtectedSinglePath(resolvedTarget: string, resolvedConfigDir: string): boolean {
  // Never remove the configDir itself, its ancestors, or filesystem root.
  if (sameHostPath(resolvedTarget, resolvedConfigDir) || resolvedTarget === dirname(resolvedTarget)) {
    return true
  }
  if (isInsideOrEqual(resolvedTarget, resolvedConfigDir)) {
    return true
  }

  const base = basename(resolvedTarget).toLowerCase()
  if (PROTECTED_USER_BASENAMES.has(base) || isProtectedDatabaseBasename(base)) {
    return true
  }

  // Protect <configDir>/secrets/** and <configDir>/backups/** (and any nested secrets/backups dir).
  for (const subdir of PROTECTED_CONFIG_SUBDIRS) {
    const protectedDir = resolve(resolvedConfigDir, subdir)
    if (isInsideOrEqual(protectedDir, resolvedTarget)) {
      return true
    }
  }

  const segments = resolvedTarget.split(/[\\/]/).map((segment) => segment.toLowerCase())
  if (segments.includes("secrets") || segments.includes("backups")) {
    return true
  }

  return false
}

export function isProtectedUserPath(targetPath: string, configDir: string): boolean {
  if (typeof targetPath !== "string" || targetPath.trim().length === 0) return true
  const resolvedConfigDir = resolve(configDir)
  const resolvedTarget = resolve(targetPath)
  if (checkProtectedSinglePath(resolvedTarget, resolvedConfigDir)) {
    return true
  }

  const realConfig = (() => {
    try {
      return existsSync(resolvedConfigDir) ? realpathSync.native(resolvedConfigDir) : resolvedConfigDir
    } catch {
      return resolvedConfigDir
    }
  })()

  if (!sameHostPath(realConfig, resolvedConfigDir) && checkProtectedSinglePath(resolvedTarget, realConfig)) {
    return true
  }

  try {
    const st = lstatSync(resolvedTarget, { throwIfNoEntry: false })
    if (st !== undefined && st.isSymbolicLink()) {
      try {
        const linkRaw = readlinkSync(resolvedTarget)
        const linkResolved = resolve(dirname(resolvedTarget), linkRaw)
        if (
          checkProtectedSinglePath(linkResolved, resolvedConfigDir) ||
          checkProtectedSinglePath(linkResolved, realConfig)
        ) {
          return true
        }
      } catch {
        return true
      }
    }
    const realTarget = realpathSync.native(resolvedTarget)
    if (
      checkProtectedSinglePath(realTarget, resolvedConfigDir) ||
      checkProtectedSinglePath(realTarget, realConfig)
    ) {
      return true
    }
  } catch {
    try {
      const parentDir = dirname(resolvedTarget)
      const realParent = realpathSync.native(parentDir)
      const resolvedThroughParent = join(realParent, basename(resolvedTarget))
      if (
        checkProtectedSinglePath(resolvedThroughParent, resolvedConfigDir) ||
        checkProtectedSinglePath(resolvedThroughParent, realConfig)
      ) {
        return true
      }
    } catch {
      // Parent also absent; lexical check already ran above.
    }
  }

  return false
}
