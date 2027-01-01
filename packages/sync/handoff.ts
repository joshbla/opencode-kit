// Detached idle-wait handoff state, exclusive atomic reservation, single-flight guard,
// spawner, and polling worker for oc-sync.
// Keeps live configuration files untouched when `oc-sync apply --restart` is invoked from an active
// OpenCode chat session, waiting until all sessions are idle before applying and restarting.

import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import {
  isPidAlive,
  probeLiveService,
  redactDiagnosticText,
  type LiveServiceStatus,
  type ProbeLiveServiceOptions,
} from "./probes.ts"
import {
  assertPathOutsideSecrets,
  atomicWriteFile,
  isProtectedUserPath,
  readSafeTextFile,
  sameHostPath,
  type ActivationLevel,
  type PendingRestart,
} from "./state.ts"

export const SYNC_HANDOFF_SCHEMA_VERSION = 1 as const
export const DEFAULT_HANDOFF_POLL_INTERVAL_MS = 1500
export const DEFAULT_HANDOFF_TIMEOUT_MS = 15 * 60 * 1000
export const DEFAULT_HANDOFF_STARTUP_TIMEOUT_MS = 5000
export const DEFAULT_HANDOFF_CONFIRM_TIMEOUT_MS = 15_000

const HANDOFF_LOCK_STALE_MS = 10_000
const HANDOFF_TERMINATE_GRACE_MS = 250
const HANDOFF_KILL_WAIT_MS = 100
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

/** Tokens actively in the startup window within this process (protects concurrent in-process calls). */
const ACTIVE_SCHEDULER_TOKENS = new Set<string>()
const HANDOFF_LOCK_BRAND = Symbol("oc-sync.handoff-lock")
const ACTIVE_HANDOFF_LOCK_IDS = new Set<string>()

export type HandoffLockHandle = {
  readonly [HANDOFF_LOCK_BRAND]: true
  readonly lockPath: string
  readonly lockId: string
}

export type SyncHandoffStatus = "waiting" | "applying" | "applied" | "failed" | "expired"

export type HandoffRequiredActivation = {
  readonly service: boolean
  readonly desktop: boolean
  readonly reasons: readonly string[]
}

export type SyncHandoffState = {
  readonly schemaVersion: 1
  readonly status: SyncHandoffStatus
  readonly pid: number
  readonly token?: string
  readonly claimed?: boolean
  readonly confirmed?: boolean
  readonly startedAt: string
  readonly deadlineAt: string
  readonly triggerSessionId: string
  readonly checkoutDir: string
  readonly logPath: string
  readonly requiredActivation?: HandoffRequiredActivation
  readonly finishedAt?: string
  readonly summary?: string
  readonly pendingRestart?: PendingRestart | null
  readonly error?: string
}

export type InspectedSyncHandoff =
  | { readonly state: "absent"; readonly path: string }
  | { readonly state: "invalid"; readonly path: string; readonly error: string }
  | { readonly state: "active"; readonly path: string; readonly handoff: SyncHandoffState }
  | { readonly state: "stale"; readonly path: string; readonly handoff: SyncHandoffState }
  | { readonly state: "applied"; readonly path: string; readonly handoff: SyncHandoffState }
  | { readonly state: "failed"; readonly path: string; readonly handoff: SyncHandoffState }
  | { readonly state: "expired"; readonly path: string; readonly handoff: SyncHandoffState }

export type RemoveHandoffAction = {
  readonly kind: "sync-handoff"
  readonly path: string
  readonly status: "removed" | "planned" | "skipped" | "refused"
  readonly detail: string
}

export type ScheduleHandoffResult =
  | { readonly ok: true; readonly statePath: string; readonly handoff: SyncHandoffState }
  | { readonly ok: false; readonly error: string; readonly existing?: SyncHandoffState }

export type HandoffSpawnOptions = {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
  readonly logFd: number
}

export type ScheduleHandoffOptions = {
  readonly checkoutDir: string
  readonly configDir: string
  readonly stateDir: string
  readonly hostHomeDir: string
  readonly binDir?: string
  readonly skipModelCheck?: boolean
  readonly triggerSessionId: string
  readonly requiredActivation?: HandoffRequiredActivation
  readonly env?: NodeJS.ProcessEnv
  readonly workerEntrypoint?: string
  readonly logPath?: string
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly startupTimeoutMs?: number
  readonly now?: () => number
  readonly isPidAlive?: (pid: number) => boolean
  readonly spawnWorker?: (options: HandoffSpawnOptions) => ChildProcess
}

export type HandoffApplyOutcome = {
  readonly ok: boolean
  readonly activation: ActivationLevel
  readonly pendingRestart: PendingRestart | null
  readonly errors: readonly string[]
}

export type HandoffWorkerOptions = {
  readonly checkoutDir: string
  readonly configDir: string
  readonly stateDir: string
  readonly hostHomeDir: string
  readonly binDir?: string
  readonly skipModelCheck?: boolean
  readonly triggerSessionId: string
  readonly token?: string
  readonly requireReservation?: boolean
  readonly requiredActivation?: HandoffRequiredActivation
  readonly logPath?: string
  readonly startedAt?: string
  readonly deadlineAt?: string
  readonly pollIntervalMs?: number
  readonly timeoutMs?: number
  readonly startupTimeoutMs?: number
  readonly env?: NodeJS.ProcessEnv
  readonly pid?: number
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly isPidAlive?: (pid: number) => boolean
  readonly log?: (line: string) => void
  readonly probeService?: (options: ProbeLiveServiceOptions) => Promise<LiveServiceStatus>
  readonly runApply: (options: {
    readonly checkoutDir: string
    readonly configDir: string
    readonly hostHomeDir: string
    readonly binDir?: string
    readonly restart: true
    readonly noGit: true
    readonly nonInteractive: true
    readonly skipModelCheck: boolean
    readonly env: NodeJS.ProcessEnv
    readonly fromHandoffWorker: true
    readonly requiredActivation?: HandoffRequiredActivation
  }) => Promise<HandoffApplyOutcome>
}

const VALID_STATUSES: readonly SyncHandoffStatus[] = ["waiting", "applying", "applied", "failed", "expired"]
const VALID_RESTART_LEVELS: readonly PendingRestart["level"][] = ["reload", "service", "desktop", "service+desktop"]
const SESSION_ENV_KEYS_UPPER = new Set(["OPENCODE_SESSION_ID", "OPENCODE_PARENT_SESSION_ID"])
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code

class HandoffOwnershipLostError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HandoffOwnershipLostError"
  }
}

class HandoffLockContentionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "HandoffLockContentionError"
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function failHandoff(field: string, problem: string): never {
  throw new Error(`sync-handoff.json: ${field} ${problem}`)
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    failHandoff(field, "must be a nonempty string")
  }
  return value
}

function validatePendingRestart(value: unknown): PendingRestart | null {
  if (value === null) return null
  if (!isPlainObject(value)) failHandoff("pendingRestart", "must be an object or null")
  const allowedKeys = new Set(["level", "reason", "command", "busySessions"])
  const unknown = Object.keys(value).filter((key) => !allowedKeys.has(key))
  if (unknown.length > 0) failHandoff("pendingRestart", `has unknown fields: ${unknown.join(", ")}`)
  const level = VALID_RESTART_LEVELS.find((candidate) => candidate === value.level)
  if (level === undefined) failHandoff("pendingRestart.level", `must be one of: ${VALID_RESTART_LEVELS.join(", ")}`)
  const reason = requireNonEmptyString(value.reason, "pendingRestart.reason")
  const command = requireNonEmptyString(value.command, "pendingRestart.command")
  if (!Array.isArray(value.busySessions)) failHandoff("pendingRestart.busySessions", "must be a list")
  const busySessions = value.busySessions.map((item, idx) =>
    requireNonEmptyString(item, `pendingRestart.busySessions[${idx}]`),
  )
  return { level, reason, command, busySessions }
}

function validateRequiredActivation(value: unknown): HandoffRequiredActivation {
  if (!isPlainObject(value)) failHandoff("requiredActivation", "must be an object")
  const requiredKeys = ["service", "desktop", "reasons"] as const
  const missing = requiredKeys.filter((key) => !Object.hasOwn(value, key))
  if (missing.length > 0) failHandoff("requiredActivation", `is missing ${missing.join(", ")}`)
  const allowedKeys = new Set<string>(requiredKeys)
  const unknown = Object.keys(value).filter((key) => !allowedKeys.has(key))
  if (unknown.length > 0) failHandoff("requiredActivation", `has unknown fields: ${unknown.join(", ")}`)
  if (typeof value.service !== "boolean") failHandoff("requiredActivation.service", "must be a boolean")
  if (typeof value.desktop !== "boolean") failHandoff("requiredActivation.desktop", "must be a boolean")
  if (!Array.isArray(value.reasons)) failHandoff("requiredActivation.reasons", "must be a list")
  const reasons = value.reasons.map((item, idx) =>
    requireNonEmptyString(item, `requiredActivation.reasons[${idx}]`),
  )
  return { service: value.service, desktop: value.desktop, reasons }
}

export function syncHandoffPath(configDir: string): string {
  return join(resolve(configDir), "sync-handoff.json")
}

function syncHandoffLockPath(configDir: string): string {
  return join(resolve(configDir), ".sync-handoff.lock")
}

function syncHandoffReclaimLockPath(configDir: string): string {
  return join(resolve(configDir), ".sync-handoff.reclaim.lock")
}

function sanitizeTokenForFilename(token: string): string {
  const cleaned = token.replace(/[^A-Za-z0-9_-]/g, "")
  return cleaned.length > 0 ? cleaned : randomBytes(8).toString("hex")
}

export function defaultSyncHandoffLogPath(stateDir: string, token?: string): string {
  const suffix = token !== undefined ? sanitizeTokenForFilename(token) : randomBytes(8).toString("hex")
  return join(resolve(stateDir), `sync-handoff-${suffix}.log`)
}

/** Returns a shallow copy of `env` with OpenCode session identity variables removed (case-insensitively). */
export function stripSessionEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (SESSION_ENV_KEYS_UPPER.has(key.toUpperCase())) continue
    out[key] = value
  }
  return out
}

export function validateSyncHandoff(input: unknown): SyncHandoffState {
  if (!isPlainObject(input)) failHandoff("root", "must be an object")
  if (input.schemaVersion !== SYNC_HANDOFF_SCHEMA_VERSION) {
    failHandoff("schemaVersion", `must be ${SYNC_HANDOFF_SCHEMA_VERSION}, not ${JSON.stringify(input.schemaVersion)}`)
  }
  const required = [
    "schemaVersion",
    "status",
    "pid",
    "startedAt",
    "deadlineAt",
    "triggerSessionId",
    "checkoutDir",
    "logPath",
  ] as const
  const optional = [
    "token",
    "claimed",
    "confirmed",
    "requiredActivation",
    "finishedAt",
    "summary",
    "pendingRestart",
    "error",
  ] as const
  const missing = required.filter((key) => !Object.hasOwn(input, key))
  if (missing.length > 0) failHandoff("root", `is missing ${missing.join(", ")}`)
  const allowed = new Set<string>([...required, ...optional])
  const unknown = Object.keys(input).filter((key) => !allowed.has(key))
  if (unknown.length > 0) failHandoff("root", `has unknown fields: ${unknown.join(", ")}`)

  const status = VALID_STATUSES.find((candidate) => candidate === input.status)
  if (status === undefined) failHandoff("status", `must be one of: ${VALID_STATUSES.join(", ")}`)

  const pid = input.pid
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    failHandoff("pid", "must be a positive safe integer")
  }

  const token = input.token !== undefined ? requireNonEmptyString(input.token, "token") : undefined
  let claimed: boolean | undefined
  if (input.claimed !== undefined) {
    if (typeof input.claimed !== "boolean") failHandoff("claimed", "must be a boolean")
    claimed = input.claimed
  }
  let confirmed: boolean | undefined
  if (input.confirmed !== undefined) {
    if (typeof input.confirmed !== "boolean") failHandoff("confirmed", "must be a boolean")
    confirmed = input.confirmed
  }
  if (claimed === false && confirmed === true) {
    failHandoff("confirmed", "must not be true while claimed is false (an unclaimed reservation cannot be confirmed)")
  }
  const startedAt = requireNonEmptyString(input.startedAt, "startedAt")
  const deadlineAt = requireNonEmptyString(input.deadlineAt, "deadlineAt")
  const triggerSessionId = requireNonEmptyString(input.triggerSessionId, "triggerSessionId")
  const checkoutDir = requireNonEmptyString(input.checkoutDir, "checkoutDir")
  const logPath = requireNonEmptyString(input.logPath, "logPath")

  const requiredActivation =
    input.requiredActivation !== undefined ? validateRequiredActivation(input.requiredActivation) : undefined
  const finishedAt =
    input.finishedAt !== undefined ? requireNonEmptyString(input.finishedAt, "finishedAt") : undefined
  const summary = input.summary !== undefined ? requireNonEmptyString(input.summary, "summary") : undefined
  const pendingRestart =
    input.pendingRestart !== undefined ? validatePendingRestart(input.pendingRestart) : undefined
  const error = input.error !== undefined ? requireNonEmptyString(input.error, "error") : undefined

  return {
    schemaVersion: SYNC_HANDOFF_SCHEMA_VERSION,
    status,
    pid,
    ...(token !== undefined ? { token } : {}),
    ...(claimed !== undefined ? { claimed } : {}),
    ...(confirmed !== undefined ? { confirmed } : {}),
    startedAt,
    deadlineAt,
    triggerSessionId,
    checkoutDir,
    logPath,
    ...(requiredActivation !== undefined ? { requiredActivation } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(pendingRestart !== undefined ? { pendingRestart } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}

/**
 * Ensures `targetDir` exists as a non-symlink directory without altering permissions of any
 * pre-existing parent directory. Newly created directories receive `0o700` on POSIX.
 */
function ensureSafeDirectoryNoChmodExisting(targetDir: string, configDir: string, label: string): void {
  const resolvedTarget = resolve(targetDir)
  assertPathOutsideSecrets(resolvedTarget, configDir)

  let probe = resolvedTarget
  const missingSegments: string[] = []
  while (true) {
    const st = lstatSync(probe, { throwIfNoEntry: false })
    if (st !== undefined) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`Refusing ${label}: directory ${probe} is a symbolic link or not a directory`)
      }
      break
    }
    const parent = dirname(probe)
    if (parent === probe) break
    missingSegments.unshift(probe)
    probe = parent
  }

  for (const segment of missingSegments) {
    let created = false
    try {
      mkdirSync(segment, { mode: 0o700 })
      created = true
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error
    }
    const st = lstatSync(segment, { throwIfNoEntry: false })
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing ${label}: directory ${segment} is a symbolic link or not a directory`)
    }
    if (created && process.platform !== "win32") {
      chmodSync(segment, 0o700)
    }
  }

  const finalStat = lstatSync(resolvedTarget, { throwIfNoEntry: false })
  if (finalStat === undefined || finalStat.isSymbolicLink() || !finalStat.isDirectory()) {
    throw new Error(`Refusing ${label}: directory ${resolvedTarget} is invalid`)
  }
}

function exclusiveOpenFlags(): number {
  return (
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0)
  )
}

/** Creates a brand-new private (`0o600`) file exclusively via `O_CREAT | O_EXCL` (never overwrites). */
function writeExclusivePrivateFile(filePath: string, content: string): void {
  const fd = openSync(filePath, exclusiveOpenFlags(), 0o600)
  try {
    try {
      writeFileSync(fd, content, "utf8")
      if (process.platform !== "win32") {
        try {
          fchmodSync(fd, 0o600)
        } catch {
          // Best-effort on virtual filesystems that disallow fchmod.
        }
      }
      try {
        fsyncSync(fd)
      } catch {
        // Best-effort on filesystems that disallow fsync.
      }
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    try {
      unlinkSync(filePath)
    } catch {
      // Ignore cleanup errors.
    }
    throw error
  }
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms)
}

type HandoffLockPayload = {
  readonly pid: number
  readonly lockId: string
  readonly createdAt: number
}

function readLockPayload(lockPath: string): HandoffLockPayload | null {
  try {
    const raw = readFileSync(lockPath, "utf8")
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed)) return null
    if (typeof parsed.pid !== "number" || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) return null
    if (typeof parsed.lockId !== "string" || parsed.lockId.length === 0) return null
    if (typeof parsed.createdAt !== "number" || !Number.isFinite(parsed.createdAt)) return null
    return { pid: parsed.pid, lockId: parsed.lockId, createdAt: parsed.createdAt }
  } catch {
    return null
  }
}

function isActiveHandoffLock(lock: HandoffLockHandle | undefined, configDir: string): boolean {
  if (lock === undefined) return false
  return (
    lock[HANDOFF_LOCK_BRAND] === true &&
    lock.lockPath === syncHandoffLockPath(resolve(configDir)) &&
    ACTIVE_HANDOFF_LOCK_IDS.has(lock.lockId)
  )
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error
  }
}

/**
 * Removes a dead-owner handoff lock while holding the exclusive reclaim lock, so a process with an
 * outdated observation can never unlink the live lock of whichever process reclaimed first.
 * Returns false when another process holds the reclaim lock.
 */
function tryReclaimDeadLock(
  lockPath: string,
  reclaimPath: string,
  deadLockId: string,
  ownerAlive: (pid: number) => boolean,
): boolean {
  const reclaimId = randomBytes(12).toString("hex")
  try {
    writeExclusivePrivateFile(
      reclaimPath,
      `${JSON.stringify({ pid: process.pid, lockId: reclaimId, createdAt: Date.now() })}\n`,
    )
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error
    // Only an aged reclaim lock with a dead owner is removed, so a killed reclaimer cannot block forever.
    const holder = readLockPayload(reclaimPath)
    if (
      holder !== null &&
      Date.now() - holder.createdAt > HANDOFF_LOCK_STALE_MS &&
      !ownerAlive(holder.pid) &&
      lstatSync(reclaimPath, { throwIfNoEntry: false })?.isFile() === true &&
      readLockPayload(reclaimPath)?.lockId === holder.lockId
    ) {
      unlinkIfPresent(reclaimPath)
      return true
    }
    return false
  }

  try {
    const confirm = readLockPayload(lockPath)
    if (
      confirm !== null &&
      confirm.lockId === deadLockId &&
      !ownerAlive(confirm.pid) &&
      readLockPayload(reclaimPath)?.lockId === reclaimId
    ) {
      unlinkIfPresent(lockPath)
    }
  } finally {
    if (readLockPayload(reclaimPath)?.lockId === reclaimId) unlinkIfPresent(reclaimPath)
  }
  return true
}

/**
 * Runs `fn` under an exclusive per-configDir lockfile (`.sync-handoff.lock`) created atomically
 * via `O_CREAT | O_EXCL`. Reclaims confirmed dead-PID oc-sync lockfiles, serialized through
 * `.sync-handoff.reclaim.lock`, without deleting foreign/malformed files or active locks.
 */
export function withHandoffLock<T>(
  configDir: string,
  options: { readonly checkPid?: (pid: number) => boolean; readonly retryMs?: number },
  fn: (lock: HandoffLockHandle) => T,
): T {
  const resolvedConfigDir = resolve(configDir)
  const lockPath = syncHandoffLockPath(resolvedConfigDir)
  const checkPid = options.checkPid ?? isPidAlive
  const retryMs = Math.max(0, options.retryMs ?? 0)
  const reclaimPath = syncHandoffReclaimLockPath(resolvedConfigDir)
  const ownerAlive = (pid: number): boolean => pid === process.pid || checkPid(pid)
  assertPathOutsideSecrets(lockPath, resolvedConfigDir)
  assertPathOutsideSecrets(reclaimPath, resolvedConfigDir)
  ensureSafeDirectoryNoChmodExisting(resolvedConfigDir, resolvedConfigDir, `handoff lock in ${resolvedConfigDir}`)

  const lockId = randomBytes(12).toString("hex")
  const payload = `${JSON.stringify({ pid: process.pid, lockId, createdAt: Date.now() })}\n`
  const deadline = Date.now() + retryMs
  let acquired = false

  while (true) {
    try {
      writeExclusivePrivateFile(lockPath, payload)
      acquired = true
      break
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error
    }

    const st = lstatSync(lockPath, { throwIfNoEntry: false })
    if (st === undefined) {
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing handoff lock ${lockPath}: path is a symbolic link or not a regular file`)
    }

    const existing = readLockPayload(lockPath)
    if (existing !== null) {
      const reclaimContended = !ownerAlive(existing.pid)
      if (reclaimContended && tryReclaimDeadLock(lockPath, reclaimPath, existing.lockId, ownerAlive)) {
        continue
      }
      if (Date.now() < deadline) {
        sleepSync(15)
        continue
      }
      throw new HandoffLockContentionError(
        reclaimContended
          ? `Another oc-sync handoff operation holds ${reclaimPath} while reclaiming ${lockPath}.`
          : `Another oc-sync handoff operation (pid ${existing.pid}) holds ${lockPath}.`,
      )
    }

    // The lock was released or replaced between lstat and read; re-evaluate the current file.
    const latest = lstatSync(lockPath, { throwIfNoEntry: false })
    if (
      latest === undefined ||
      latest.ino !== st.ino ||
      latest.size !== st.size ||
      latest.mtimeMs !== st.mtimeMs
    ) {
      continue
    }

    // Empty/in-flight lockfile just created by a racing process.
    if (st.size === 0 && Date.now() - st.mtimeMs < HANDOFF_LOCK_STALE_MS) {
      if (Date.now() < deadline) {
        sleepSync(15)
        continue
      }
      throw new HandoffLockContentionError(`Another oc-sync handoff operation is currently acquiring ${lockPath}.`)
    }

    throw new Error(`Refusing to overwrite unrecognized handoff lock file ${lockPath}.`)
  }

  const handle: HandoffLockHandle = { [HANDOFF_LOCK_BRAND]: true, lockPath, lockId }
  ACTIVE_HANDOFF_LOCK_IDS.add(lockId)
  try {
    return fn(handle)
  } finally {
    ACTIVE_HANDOFF_LOCK_IDS.delete(lockId)
    if (acquired) {
      try {
        const current = readLockPayload(lockPath)
        if (current !== null && current.lockId === lockId) {
          unlinkSync(lockPath)
        }
      } catch {
        // Best-effort lock release.
      }
    }
  }
}

/** Reads `<configDir>/sync-handoff.json`. Returns null only when absent; symlinks and malformed files throw. */
export function readSyncHandoff(configDir: string): SyncHandoffState | null {
  const path = syncHandoffPath(configDir)
  assertPathOutsideSecrets(path, configDir)
  const parentStat = lstatSync(dirname(path), { throwIfNoEntry: false })
  if (parentStat?.isSymbolicLink() === true) {
    throw new Error(`Refusing to read ${path}: parent directory is a symbolic link`)
  }
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (st === undefined) return null
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing to read ${path}: path is a symbolic link or not a regular file`)
  }
  const raw = readSafeTextFile(path, configDir)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error("sync-handoff.json is not valid JSON")
  }
  return validateSyncHandoff(parsed)
}

/** Atomically writes `<configDir>/sync-handoff.json` with mode `0600` on POSIX. */
export function writeSyncHandoff(configDir: string, state: SyncHandoffState): string {
  const validated = validateSyncHandoff(state)
  const path = syncHandoffPath(configDir)
  assertPathOutsideSecrets(path, configDir)
  ensureSafeDirectoryNoChmodExisting(dirname(path), configDir, `writing ${path}`)
  const existing = lstatSync(path, { throwIfNoEntry: false })
  if (existing !== undefined && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new Error(`Refusing to write ${path}: target is a symbolic link or not a regular file`)
  }
  atomicWriteFile(path, `${JSON.stringify(validated, null, 2)}\n`, { mode: 0o600 })
  return path
}

export function inspectSyncHandoff(
  configDir: string,
  options: { readonly isPidAlive?: (pid: number) => boolean } = {},
): InspectedSyncHandoff {
  const path = syncHandoffPath(configDir)
  const checkPid = options.isPidAlive ?? isPidAlive
  let handoff: SyncHandoffState | null
  try {
    handoff = readSyncHandoff(configDir)
  } catch (error) {
    return { state: "invalid", path, error: redactDiagnosticText(messageOf(error)) }
  }
  if (handoff === null) return { state: "absent", path }
  if (handoff.status === "waiting" || handoff.status === "applying") {
    const active =
      checkPid(handoff.pid) || (handoff.token !== undefined && ACTIVE_SCHEDULER_TOKENS.has(handoff.token))
    return active ? { state: "active", path, handoff } : { state: "stale", path, handoff }
  }
  if (handoff.status === "applied") return { state: "applied", path, handoff }
  if (handoff.status === "failed") return { state: "failed", path, handoff }
  return { state: "expired", path, handoff }
}

/** Fail-closed removal of `<configDir>/sync-handoff.json` used by `uninstall` and terminal cleanup. */
export function removeSyncHandoff(
  configDir: string,
  options: {
    readonly dryRun?: boolean
    readonly isPidAlive?: (pid: number) => boolean
    readonly lock?: HandoffLockHandle
    readonly lockRetryMs?: number
  } = {},
): RemoveHandoffAction {
  const dryRun = options.dryRun === true
  const checkPid = options.isPidAlive ?? isPidAlive
  const path = syncHandoffPath(configDir)

  if (isProtectedUserPath(path, configDir)) {
    return {
      kind: "sync-handoff",
      path,
      status: "refused",
      detail: `Refusing to remove protected user path: ${path}`,
    }
  }
  try {
    assertPathOutsideSecrets(path, configDir)
  } catch (error) {
    return {
      kind: "sync-handoff",
      path,
      status: "refused",
      detail: `Refusing to remove ${path}: ${messageOf(error)}`,
    }
  }

  const parentStat = lstatSync(dirname(path), { throwIfNoEntry: false })
  if (parentStat === undefined) {
    return {
      kind: "sync-handoff",
      path,
      status: "skipped",
      detail: `${path} is already absent.`,
    }
  }
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return {
      kind: "sync-handoff",
      path,
      status: "refused",
      detail: `Refusing to remove ${path}: parent directory is a symbolic link or not a directory.`,
    }
  }

  const inspectAndMaybeUnlink = (): RemoveHandoffAction => {
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (st === undefined) {
      return {
        kind: "sync-handoff",
        path,
        status: "skipped",
        detail: `${path} is already absent.`,
      }
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        kind: "sync-handoff",
        path,
        status: "refused",
        detail: `Refusing to remove ${path}: path is a symbolic link or not a regular file.`,
      }
    }

    let parsed: SyncHandoffState | null
    try {
      parsed = readSyncHandoff(configDir)
    } catch (error) {
      return {
        kind: "sync-handoff",
        path,
        status: "refused",
        detail: `Refusing to remove ${path}: file is not a valid oc-sync handoff record (${redactDiagnosticText(messageOf(error))}).`,
      }
    }
    if (parsed === null) {
      return {
        kind: "sync-handoff",
        path,
        status: "skipped",
        detail: `${path} is already absent.`,
      }
    }

    const active =
      (parsed.status === "waiting" || parsed.status === "applying") &&
      (checkPid(parsed.pid) || (parsed.token !== undefined && ACTIVE_SCHEDULER_TOKENS.has(parsed.token)))
    if (active) {
      return {
        kind: "sync-handoff",
        path,
        status: "refused",
        detail: `Refusing to remove ${path}: detached handoff worker pid ${parsed.pid} is still active (${parsed.status}).`,
      }
    }

    if (dryRun) {
      return {
        kind: "sync-handoff",
        path,
        status: "planned",
        detail: `Would remove managed ${path}.`,
      }
    }

    try {
      unlinkSync(path)
      return {
        kind: "sync-handoff",
        path,
        status: "removed",
        detail: `Removed managed ${path}.`,
      }
    } catch (error) {
      return {
        kind: "sync-handoff",
        path,
        status: "refused",
        detail: `Failed to remove ${path}: ${messageOf(error)}`,
      }
    }
  }

  if (dryRun || isActiveHandoffLock(options.lock, configDir)) {
    return inspectAndMaybeUnlink()
  }

  try {
    return withHandoffLock(
      configDir,
      { checkPid, retryMs: options.lockRetryMs ?? 300 },
      () => inspectAndMaybeUnlink(),
    )
  } catch (error) {
    return {
      kind: "sync-handoff",
      path,
      status: "refused",
      detail: `Refusing to remove ${path}: could not acquire handoff lock (${redactDiagnosticText(messageOf(error))}).`,
    }
  }
}

function canonicalRealPathOrResolve(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

export function resolveHandoffWorkerEntrypoint(
  checkoutDir: string,
  options: { readonly workerEntrypoint?: string } = {},
): string {
  if (options.workerEntrypoint !== undefined && options.workerEntrypoint.trim().length > 0) {
    return resolve(options.workerEntrypoint)
  }
  const siteBootstrap = join(resolve(checkoutDir), "scripts", "oc-sync.ts")
  const bootstrapStat = lstatSync(siteBootstrap, { throwIfNoEntry: false })
  if (bootstrapStat !== undefined) {
    // Return even if symlink so validateHandoffEntrypoint fails closed instead of silently bypassing it.
    return siteBootstrap
  }
  return canonicalRealPathOrResolve(join(MODULE_DIR, "cli.ts"))
}

function validateHandoffEntrypoint(entrypoint: string, configDir: string): string | null {
  try {
    assertPathOutsideSecrets(entrypoint, configDir)
  } catch (error) {
    return `Refusing detached handoff worker entrypoint ${entrypoint}: ${redactDiagnosticText(messageOf(error))}`
  }
  const parentDir = dirname(entrypoint)
  const parentStat = lstatSync(parentDir, { throwIfNoEntry: false })
  if (parentStat === undefined || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    return `Refusing detached handoff worker entrypoint ${entrypoint}: parent directory ${parentDir} is missing, a symbolic link, or not a directory.`
  }
  const entryStat = lstatSync(entrypoint, { throwIfNoEntry: false })
  if (entryStat === undefined) {
    return `Detached handoff worker entrypoint not found at ${entrypoint}.`
  }
  if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
    return `Refusing detached handoff worker entrypoint ${entrypoint}: symbolic links and non-regular files are not allowed.`
  }
  return null
}

function readLogSnippet(logPath: string, maxChars = 400): string {
  try {
    const raw = readFileSync(logPath, "utf8").trim()
    if (raw.length === 0) return ""
    const redacted = redactDiagnosticText(raw).replace(/\s+/g, " ").trim()
    return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 3)}...` : redacted
  } catch {
    return ""
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

function defaultSpawnWorker(options: HandoffSpawnOptions): ChildProcess {
  return spawn(options.command, [...options.args], {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", options.logFd, options.logFd],
  })
}

/**
 * Opens a brand-new private (`0o600`) log file using `O_CREAT | O_EXCL | O_WRONLY` (never `O_TRUNC`).
 * Refuses symlinked parent directories and never calls `chmod` on pre-existing parent directories.
 */
function openPrivateLogFile(logPath: string, configDir: string): number {
  assertPathOutsideSecrets(logPath, configDir)
  ensureSafeDirectoryNoChmodExisting(dirname(logPath), configDir, `opening handoff log ${logPath}`)
  const fd = openSync(logPath, exclusiveOpenFlags(), 0o600)
  if (process.platform !== "win32") {
    try {
      fchmodSync(fd, 0o600)
    } catch {
      // Keep open fd even if fchmod is unsupported on a virtual filesystem.
    }
  }
  return fd
}

type ReleaseReservationResult =
  | { readonly status: "removed" }
  | { readonly status: "absent" }
  | { readonly status: "replaced" }
  | { readonly status: "failed"; readonly error: string }

/** Releases `<configDir>/sync-handoff.json` ONLY if it is a valid record owned by `token`. */
function releaseOwnedReservation(
  configDir: string,
  token: string,
  options: {
    readonly checkPid?: (pid: number) => boolean
    readonly onlyIfUnconfirmed?: boolean
    readonly retryMs?: number
  } = {},
): ReleaseReservationResult {
  const checkPid = options.checkPid ?? isPidAlive
  const onlyIfUnconfirmed = options.onlyIfUnconfirmed ?? true
  const retryMs = options.retryMs ?? 300
  try {
    return withHandoffLock(configDir, { checkPid, retryMs }, () => {
      let current: SyncHandoffState | null
      try {
        current = readSyncHandoff(configDir)
      } catch (error) {
        return {
          status: "failed" as const,
          error: `could not read reservation (${redactDiagnosticText(messageOf(error))})`,
        }
      }
      if (current === null) {
        return { status: "absent" as const }
      }
      if (current.token !== token) {
        return { status: "replaced" as const }
      }
      if (onlyIfUnconfirmed && current.confirmed === true) {
        return {
          status: "failed" as const,
          error: "reservation was already confirmed",
        }
      }
      try {
        unlinkSync(syncHandoffPath(configDir))
        return { status: "removed" as const }
      } catch (error) {
        if (errorCode(error) === "ENOENT") {
          return { status: "absent" as const }
        }
        return {
          status: "failed" as const,
          error: `failed to unlink reservation (${redactDiagnosticText(messageOf(error))})`,
        }
      }
    })
  } catch (error) {
    return {
      status: "failed",
      error: `failed to acquire handoff lock to clear reservation (${redactDiagnosticText(messageOf(error))})`,
    }
  }
}

type TerminateChildResult =
  | { readonly terminated: true }
  | { readonly terminated: false; readonly error: string }

async function terminateChildProcess(options: {
  readonly child: ChildProcess
  readonly childPid: number
  readonly isRealSpawn: boolean
  readonly checkPid: (pid: number) => boolean
  readonly isChildExited: () => boolean
}): Promise<TerminateChildResult> {
  const { child, childPid, isRealSpawn, checkPid, isChildExited } = options
  if (isChildExited()) return { terminated: true }

  const isStillAlive = (): boolean => !isChildExited() && (!isRealSpawn || checkPid(childPid))
  const errors: string[] = []

  if (process.platform === "win32") {
    // On Windows, run `taskkill /PID <pid> /T /F` FIRST so the full process tree is terminated
    // before falling back to process/child kill (which terminates only the parent and can orphan descendants).
    if (isRealSpawn) {
      try {
        const tk = spawnSync("taskkill", ["/PID", String(childPid), "/T", "/F"], {
          stdio: "pipe",
          encoding: "utf8",
          windowsHide: true,
          timeout: 2000,
        })
        if (tk.error !== undefined) {
          errors.push(`taskkill failed: ${redactDiagnosticText(tk.error.message)}`)
        } else if (tk.status !== 0 && isStillAlive()) {
          const detail = (tk.stderr || tk.stdout || `exit ${tk.status}`).trim()
          errors.push(`taskkill exited ${tk.status}${detail.length > 0 ? `: ${redactDiagnosticText(detail)}` : ""}`)
        }
      } catch (error) {
        errors.push(`taskkill threw: ${redactDiagnosticText(messageOf(error))}`)
      }
    }
    if (isStillAlive()) {
      try {
        if (typeof child.kill === "function") {
          const killed = child.kill("SIGKILL")
          if (killed === false) errors.push("child.kill(SIGKILL) returned false")
        } else if (isRealSpawn) {
          process.kill(childPid, "SIGKILL")
        }
      } catch (error) {
        if (errorCode(error) !== "ESRCH") {
          errors.push(`kill fallback failed: ${redactDiagnosticText(messageOf(error))}`)
        }
      }
    }
    const killDeadline = Date.now() + HANDOFF_KILL_WAIT_MS
    while (Date.now() < killDeadline && isStillAlive()) {
      await defaultSleep(20)
    }
  } else {
    try {
      if (typeof child.kill === "function") {
        const killed = child.kill("SIGTERM")
        if (killed === false) errors.push("child.kill(SIGTERM) returned false")
      } else if (isRealSpawn) {
        process.kill(childPid, "SIGTERM")
      }
    } catch (error) {
      if (errorCode(error) !== "ESRCH") {
        errors.push(`SIGTERM failed: ${redactDiagnosticText(messageOf(error))}`)
      }
    }

    const graceDeadline = Date.now() + HANDOFF_TERMINATE_GRACE_MS
    while (Date.now() < graceDeadline && isStillAlive()) {
      await defaultSleep(25)
    }

    if (isStillAlive()) {
      try {
        if (typeof child.kill === "function") {
          const killed = child.kill("SIGKILL")
          if (killed === false) errors.push("child.kill(SIGKILL) returned false")
        } else if (isRealSpawn) {
          process.kill(childPid, "SIGKILL")
        }
      } catch (error) {
        if (errorCode(error) !== "ESRCH") {
          errors.push(`SIGKILL failed: ${redactDiagnosticText(messageOf(error))}`)
        }
      }

      const killDeadline = Date.now() + HANDOFF_KILL_WAIT_MS
      while (Date.now() < killDeadline && isStillAlive()) {
        await defaultSleep(20)
      }
    }
  }

  if (!isStillAlive()) {
    return { terminated: true }
  }
  return {
    terminated: false,
    error:
      errors.length > 0
        ? `worker pid ${childPid} may still be running (${errors.join("; ")})`
        : `worker pid ${childPid} did not exit after termination signals`,
  }
}

export async function scheduleDetachedHandoff(options: ScheduleHandoffOptions): Promise<ScheduleHandoffResult> {
  const checkoutDir = resolve(options.checkoutDir)
  const configDir = resolve(options.configDir)
  const stateDir = resolve(options.stateDir)
  const hostHomeDir = resolve(options.hostHomeDir)
  const checkPid = options.isPidAlive ?? isPidAlive
  const now = options.now ?? Date.now
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_HANDOFF_POLL_INTERVAL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_HANDOFF_STARTUP_TIMEOUT_MS
  const isRealSpawn = options.spawnWorker === undefined
  const spawnWorker = options.spawnWorker ?? defaultSpawnWorker

  const entrypoint = resolveHandoffWorkerEntrypoint(checkoutDir, {
    workerEntrypoint: options.workerEntrypoint,
  })
  const entrypointProblem = validateHandoffEntrypoint(entrypoint, configDir)
  if (entrypointProblem !== null) {
    return { ok: false, error: entrypointProblem }
  }

  const token = randomBytes(16).toString("hex")
  const logPath = options.logPath !== undefined ? resolve(options.logPath) : defaultSyncHandoffLogPath(stateDir, token)
  const startedMs = now()
  const startedAt = new Date(startedMs).toISOString()
  const deadlineAt = new Date(startedMs + timeoutMs).toISOString()
  const statePath = syncHandoffPath(configDir)

  // Atomic single-flight reservation: inspect, open unique private log, and write reservation under lock.
  let logFd: number | undefined
  let reservationError: ScheduleHandoffResult | null = null
  try {
    withHandoffLock(configDir, { checkPid, retryMs: 0 }, () => {
      const existing = inspectSyncHandoff(configDir, { isPidAlive: checkPid })
      if (existing.state === "active") {
        reservationError = {
          ok: false,
          existing: existing.handoff,
          error:
            `A detached oc-sync handoff is already ${existing.handoff.status} ` +
            `(pid ${existing.handoff.pid}, state: ${existing.path}, log: ${existing.handoff.logPath}). ` +
            `End this turn so the existing handoff can finish, or inspect the log before retrying.`,
        }
        return
      }
      if (existing.state === "invalid") {
        reservationError = {
          ok: false,
          error: `Refusing to schedule detached handoff: existing ${existing.path} is invalid (${existing.error}).`,
        }
        return
      }

      try {
        logFd = openPrivateLogFile(logPath, configDir)
      } catch (error) {
        reservationError = {
          ok: false,
          error: `Failed to open detached handoff log file: ${redactDiagnosticText(messageOf(error))}`,
        }
        return
      }

      const reservation: SyncHandoffState = validateSyncHandoff({
        schemaVersion: SYNC_HANDOFF_SCHEMA_VERSION,
        status: "waiting",
        pid: process.pid,
        token,
        claimed: false,
        confirmed: false,
        startedAt,
        deadlineAt,
        triggerSessionId: options.triggerSessionId,
        checkoutDir,
        logPath,
        ...(options.requiredActivation !== undefined ? { requiredActivation: options.requiredActivation } : {}),
      })
      const serialized = `${JSON.stringify(reservation, null, 2)}\n`

      try {
        if (existing.state === "absent") {
          writeExclusivePrivateFile(statePath, serialized)
        } else {
          // Confirmed terminal or dead-PID valid oc-sync record; replace atomically under lock.
          atomicWriteFile(statePath, serialized, { mode: 0o600 })
        }
      } catch (error) {
        closeSync(logFd)
        logFd = undefined
        reservationError = {
          ok: false,
          error: `Failed to reserve detached handoff state at ${statePath}: ${redactDiagnosticText(messageOf(error))}`,
        }
        return
      }

      ACTIVE_SCHEDULER_TOKENS.add(token)
    })
  } catch (error) {
    if (logFd !== undefined) {
      try {
        closeSync(logFd)
      } catch {
        // Ignore.
      }
    }
    if (error instanceof HandoffLockContentionError) {
      return {
        ok: false,
        error: `A detached oc-sync handoff is already being scheduled (${redactDiagnosticText(error.message)}).`,
      }
    }
    return {
      ok: false,
      error: `Failed to acquire detached handoff reservation: ${redactDiagnosticText(messageOf(error))}`,
    }
  }

  const describeReleaseFailure = (res: ReleaseReservationResult): string =>
    res.status === "failed" ? `; additionally ${res.error}` : ""

  const describeTerminationFailure = (res: TerminateChildResult): string =>
    res.terminated ? "" : `; additionally ${res.error}`

  if (reservationError !== null) {
    return reservationError
  }
  if (logFd === undefined) {
    ACTIVE_SCHEDULER_TOKENS.delete(token)
    const released = releaseOwnedReservation(configDir, token, { checkPid, onlyIfUnconfirmed: true })
    return {
      ok: false,
      error: `Failed to initialize detached handoff log descriptor${describeReleaseFailure(released)}.`,
    }
  }

  const sanitizedEnv = stripSessionEnv(options.env ?? process.env)
  const workerArgs: string[] = [
    entrypoint,
    "apply-handoff",
    "--checkout-dir",
    checkoutDir,
    "--config-dir",
    configDir,
    "--home-dir",
    hostHomeDir,
    "--trigger-session",
    options.triggerSessionId,
    "--token",
    token,
    "--log-path",
    logPath,
    "--started-at",
    startedAt,
    "--deadline-at",
    deadlineAt,
    "--poll-interval-ms",
    String(pollIntervalMs),
    "--timeout-ms",
    String(timeoutMs),
  ]
  if (options.binDir !== undefined) {
    workerArgs.push("--bin-dir", resolve(options.binDir))
  }
  if (options.skipModelCheck === true) {
    workerArgs.push("--skip-model-check")
  }

  let child: ChildProcess
  try {
    child = spawnWorker({
      command: process.execPath,
      args: workerArgs,
      cwd: checkoutDir,
      env: sanitizedEnv,
      logFd,
    })
  } catch (error) {
    closeSync(logFd)
    ACTIVE_SCHEDULER_TOKENS.delete(token)
    const released = releaseOwnedReservation(configDir, token, { checkPid, onlyIfUnconfirmed: true })
    return {
      ok: false,
      error: `Failed to spawn detached handoff worker: ${redactDiagnosticText(messageOf(error))}${describeReleaseFailure(released)}`,
    }
  }
  closeSync(logFd)

  const childPid = child.pid
  if (typeof childPid !== "number" || !Number.isSafeInteger(childPid) || childPid <= 0) {
    let spawnErrorMessage: string | undefined
    await new Promise<void>((resolvePromise) => {
      const timer = setTimeout(resolvePromise, 50)
      child.once("error", (err) => {
        spawnErrorMessage = err.message
        clearTimeout(timer)
        resolvePromise()
      })
    })
    try {
      child.unref()
    } catch {
      // Ignore mock ChildProcess without unref.
    }
    ACTIVE_SCHEDULER_TOKENS.delete(token)
    const released = releaseOwnedReservation(configDir, token, { checkPid, onlyIfUnconfirmed: true })
    return {
      ok: false,
      error:
        spawnErrorMessage !== undefined
          ? `Failed to start detached handoff worker: ${redactDiagnosticText(spawnErrorMessage)}${describeReleaseFailure(released)}`
          : `Detached handoff worker did not receive a valid process ID${describeReleaseFailure(released)}.`,
    }
  }

  const childEvents: {
    spawnError: Error | null
    earlyExit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | null
  } = {
    spawnError: null,
    earlyExit: null,
  }
  const onError = (error: Error): void => {
    childEvents.spawnError = error
  }
  const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    childEvents.earlyExit = { code, signal }
  }
  child.once("error", onError)
  child.once("exit", onExit)

  const isChildExited = (): boolean =>
    childEvents.earlyExit !== null ||
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined)

  const describeExit = (): string => {
    const signal = childEvents.earlyExit?.signal ?? child.signalCode ?? null
    const code = childEvents.earlyExit?.code ?? child.exitCode ?? null
    if (signal !== null && signal !== undefined) return `signal ${signal}`
    return `exit code ${code !== null && code !== undefined ? code : "unknown"}`
  }

  const cancelStartup = async (): Promise<{
    readonly reservation: ReleaseReservationResult
    readonly termination: TerminateChildResult
    readonly summary: string
  }> => {
    const reservation = releaseOwnedReservation(configDir, token, { checkPid, onlyIfUnconfirmed: true })
    const termination = await terminateChildProcess({
      child,
      childPid,
      isRealSpawn,
      checkPid,
      isChildExited,
    })
    const parts: string[] = []
    if (termination.terminated) {
      parts.push("terminated worker")
    } else {
      parts.push(`failed to confirm worker termination (${termination.error})`)
    }
    if (reservation.status === "removed") {
      parts.push("cleared reservation")
    } else if (reservation.status === "absent") {
      parts.push("reservation was already absent")
    } else if (reservation.status === "replaced") {
      parts.push("left replacement reservation untouched")
    } else {
      parts.push(`failed to clear reservation (${reservation.error})`)
    }
    return { reservation, termination, summary: parts.join("; ") }
  }

  const verifyDeadline = Date.now() + startupTimeoutMs

  try {
    while (Date.now() <= verifyDeadline) {
      if (childEvents.spawnError !== null) {
        const cancelled = await cancelStartup()
        return {
          ok: false,
          error: `Detached handoff worker failed to start: ${redactDiagnosticText(childEvents.spawnError.message)}; ${cancelled.summary}`,
        }
      }
      try {
        const recorded = readSyncHandoff(configDir)
        if (
          recorded !== null &&
          recorded.token === token &&
          recorded.pid === childPid &&
          recorded.startedAt === startedAt
        ) {
          if (recorded.status === "failed") {
            const term = await terminateChildProcess({ child, childPid, isRealSpawn, checkPid, isChildExited })
            return {
              ok: false,
              error: `Detached handoff worker failed immediately: ${recorded.error ?? "unknown error"}${describeTerminationFailure(term)} (log: ${logPath}).`,
            }
          }
          if (recorded.status === "expired") {
            const term = await terminateChildProcess({ child, childPid, isRealSpawn, checkPid, isChildExited })
            return {
              ok: false,
              error: `Detached handoff worker expired immediately: ${recorded.error ?? "deadline elapsed"}${describeTerminationFailure(term)} (log: ${logPath}).`,
            }
          }
          if (recorded.claimed === true && recorded.status === "waiting") {
            if (isChildExited()) {
              const released = releaseOwnedReservation(configDir, token, { checkPid, onlyIfUnconfirmed: true })
              const snippet = readLogSnippet(logPath)
              return {
                ok: false,
                error: `Detached handoff worker exited prematurely (${describeExit()}) after recording ${recorded.status}${describeReleaseFailure(released)}${snippet.length > 0 ? `: ${snippet}` : ""} (log: ${logPath}).`,
              }
            }

            type ConfirmOutcome =
              | { readonly kind: "confirmed"; readonly handoff: SyncHandoffState }
              | { readonly kind: "exited"; readonly releaseError?: string }
              | { readonly kind: "terminal"; readonly handoff: SyncHandoffState }
              | { readonly kind: "lost"; readonly detail: string }

            let confirmOutcome: ConfirmOutcome
            try {
              confirmOutcome = withHandoffLock(configDir, { checkPid, retryMs: 500 }, (): ConfirmOutcome => {
                let onDisk: SyncHandoffState | null
                try {
                  onDisk = readSyncHandoff(configDir)
                } catch (error) {
                  return {
                    kind: "lost",
                    detail: `reservation became unreadable (${redactDiagnosticText(messageOf(error))})`,
                  }
                }
                if (
                  onDisk === null ||
                  onDisk.token !== token ||
                  onDisk.pid !== childPid ||
                  onDisk.startedAt !== startedAt
                ) {
                  return { kind: "lost", detail: "reservation disappeared or was replaced before confirmation" }
                }
                if (onDisk.status === "failed" || onDisk.status === "expired") {
                  return { kind: "terminal", handoff: onDisk }
                }
                if (onDisk.claimed !== true || onDisk.status !== "waiting") {
                  return {
                    kind: "lost",
                    detail: `unexpected reservation state before confirmation (status=${onDisk.status}, claimed=${String(onDisk.claimed)})`,
                  }
                }
                if (isChildExited()) {
                  let releaseError: string | undefined
                  if (onDisk.confirmed !== true) {
                    try {
                      unlinkSync(statePath)
                    } catch (error) {
                      if (errorCode(error) !== "ENOENT") {
                        releaseError = `failed to unlink reservation (${redactDiagnosticText(messageOf(error))})`
                      }
                    }
                  }
                  return { kind: "exited", ...(releaseError !== undefined ? { releaseError } : {}) }
                }
                const confirmedState = validateSyncHandoff({
                  ...onDisk,
                  claimed: true,
                  confirmed: true,
                })
                atomicWriteFile(statePath, `${JSON.stringify(confirmedState, null, 2)}\n`, { mode: 0o600 })
                return { kind: "confirmed", handoff: confirmedState }
              })
            } catch (error) {
              const cancelled = await cancelStartup()
              return {
                ok: false,
                error:
                  `Failed to confirm detached handoff startup (${redactDiagnosticText(messageOf(error))}); ` +
                  `${cancelled.summary} (log: ${logPath}).`,
              }
            }

            if (confirmOutcome.kind === "confirmed") {
              return { ok: true, statePath, handoff: confirmOutcome.handoff }
            }
            if (confirmOutcome.kind === "exited") {
              const snippet = readLogSnippet(logPath)
              return {
                ok: false,
                error:
                  `Detached handoff worker exited prematurely (${describeExit()}) after recording waiting` +
                  `${confirmOutcome.releaseError !== undefined ? `; additionally ${confirmOutcome.releaseError}` : ""}` +
                  `${snippet.length > 0 ? `: ${snippet}` : ""} (log: ${logPath}).`,
              }
            }
            if (confirmOutcome.kind === "terminal") {
              const term = await terminateChildProcess({ child, childPid, isRealSpawn, checkPid, isChildExited })
              const termNote = describeTerminationFailure(term)
              return {
                ok: false,
                error:
                  confirmOutcome.handoff.status === "failed"
                    ? `Detached handoff worker failed immediately: ${confirmOutcome.handoff.error ?? "unknown error"}${termNote} (log: ${logPath}).`
                    : `Detached handoff worker expired immediately: ${confirmOutcome.handoff.error ?? "deadline elapsed"}${termNote} (log: ${logPath}).`,
              }
            }
            const cancelled = await cancelStartup()
            return {
              ok: false,
              error: `Detached handoff startup confirmation aborted (${confirmOutcome.detail}); ${cancelled.summary} (log: ${logPath}).`,
            }
          }
          if (recorded.status === "applying" || recorded.status === "applied") {
            if (recorded.confirmed !== true || recorded.claimed !== true) {
              const cancelled = await cancelStartup()
              return {
                ok: false,
                error:
                  `Detached handoff worker transitioned to ${recorded.status} before scheduler confirmation; ` +
                  `${cancelled.summary} (log: ${logPath}).`,
              }
            }
            if (recorded.status === "applying") {
              if (isChildExited()) {
                const snippet = readLogSnippet(logPath)
                return {
                  ok: false,
                  error: `Detached handoff worker exited prematurely (${describeExit()}) after recording applying${snippet.length > 0 ? `: ${snippet}` : ""} (log: ${logPath}).`,
                }
              }
              return { ok: true, statePath, handoff: recorded }
            }
            // recorded.status === "applied"
            const nonZeroExit =
              (child.exitCode !== null && child.exitCode !== undefined && child.exitCode !== 0) ||
              (child.signalCode !== null && child.signalCode !== undefined)
            if (nonZeroExit) {
              return {
                ok: false,
                error: `Detached handoff worker exited abnormally (${describeExit()}) (log: ${logPath}).`,
              }
            }
            return { ok: true, statePath, handoff: recorded }
          }
        }
      } catch {
        // Worker may be in the middle of starting; keep polling until verifyDeadline.
      }
      if (isChildExited()) {
        const released = releaseOwnedReservation(configDir, token, { checkPid, onlyIfUnconfirmed: true })
        const snippet = readLogSnippet(logPath)
        return {
          ok: false,
          error: `Detached handoff worker exited prematurely (${describeExit()})${describeReleaseFailure(released)}${snippet.length > 0 ? `: ${snippet}` : ""} (log: ${logPath}).`,
        }
      }
      await defaultSleep(25)
    }

    const exitedBeforeTimeout = isChildExited() || (isRealSpawn && !checkPid(childPid))
    const cancelled = await cancelStartup()
    const snippet = readLogSnippet(logPath)
    if (exitedBeforeTimeout) {
      return {
        ok: false,
        error: `Detached handoff worker (pid ${childPid}) exited before recording handoff state${describeReleaseFailure(cancelled.reservation)}${snippet.length > 0 ? `: ${snippet}` : ""} (log: ${logPath}).`,
      }
    }
    return {
      ok: false,
      error: `Timed out waiting for detached handoff worker (pid ${childPid}) to record ${statePath}; ${cancelled.summary}${snippet.length > 0 ? `: ${snippet}` : ""} (log: ${logPath}).`,
    }
  } finally {
    child.removeListener("error", onError)
    child.removeListener("exit", onExit)
    ACTIVE_SCHEDULER_TOKENS.delete(token)
    try {
      child.unref()
    } catch {
      // Ignore mock ChildProcess without unref.
    }
  }
}

export async function runHandoffWorker(options: HandoffWorkerOptions): Promise<SyncHandoffState> {
  const checkoutDir = resolve(options.checkoutDir)
  const configDir = resolve(options.configDir)
  const stateDir = resolve(options.stateDir)
  const hostHomeDir = resolve(options.hostHomeDir)
  const providedLogPath =
    options.logPath !== undefined
      ? isAbsolute(options.logPath)
        ? resolve(options.logPath)
        : resolve(checkoutDir, options.logPath)
      : undefined
  const pid = options.pid ?? process.pid
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? defaultSleep
  const checkPid = options.isPidAlive ?? isPidAlive
  const log =
    options.log ??
    ((line: string) => {
      process.stdout.write(`${line}\n`)
    })
  const runProbe = options.probeService ?? probeLiveService
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? DEFAULT_HANDOFF_POLL_INTERVAL_MS)
  const timeoutMs = Math.max(0, options.timeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS)
  const startupConfirmTimeoutMs = Math.max(0, options.startupTimeoutMs ?? DEFAULT_HANDOFF_CONFIRM_TIMEOUT_MS)
  const requireReservation = options.requireReservation === true || options.token !== undefined

  let effectiveToken = options.token ?? randomBytes(16).toString("hex")
  let effectiveCheckoutDir = checkoutDir
  let effectiveLogPath = providedLogPath ?? defaultSyncHandoffLogPath(stateDir, effectiveToken)
  let effectiveStartedMs =
    options.startedAt !== undefined && Number.isFinite(Date.parse(options.startedAt))
      ? Date.parse(options.startedAt)
      : now()
  let effectiveStartedAt = options.startedAt ?? new Date(effectiveStartedMs).toISOString()
  let deadlineMs =
    options.deadlineAt !== undefined && Number.isFinite(Date.parse(options.deadlineAt))
      ? Date.parse(options.deadlineAt)
      : effectiveStartedMs + timeoutMs
  let effectiveDeadlineAt = options.deadlineAt ?? new Date(deadlineMs).toISOString()
  let effectiveRequiredActivation: HandoffRequiredActivation | undefined = options.requiredActivation
  let isConfirmed = !requireReservation

  const isDeadlinePassed = (currentMs: number): boolean =>
    currentMs > deadlineMs || (deadlineMs > effectiveStartedMs && currentMs >= deadlineMs)

  const buildBaseState = () =>
    ({
      schemaVersion: SYNC_HANDOFF_SCHEMA_VERSION,
      pid,
      token: effectiveToken,
      claimed: true,
      confirmed: isConfirmed,
      startedAt: effectiveStartedAt,
      deadlineAt: effectiveDeadlineAt,
      triggerSessionId: options.triggerSessionId,
      checkoutDir: effectiveCheckoutDir,
      logPath: effectiveLogPath,
      ...(effectiveRequiredActivation !== undefined ? { requiredActivation: effectiveRequiredActivation } : {}),
    }) as const

  let currentOwnedStatus: "waiting" | "applying" | null = null

  // Step 1: Atomically claim ownership under lock without overwriting foreign, malformed, or already-claimed records.
  try {
    withHandoffLock(configDir, { checkPid, retryMs: 500 }, () => {
      const statePath = syncHandoffPath(configDir)
      if (requireReservation) {
        if (options.token === undefined || options.token.trim().length === 0) {
          throw new HandoffOwnershipLostError(
            "Refusing to run handoff worker without a reservation ownership token.",
          )
        }
        let onDisk: SyncHandoffState | null
        try {
          onDisk = readSyncHandoff(configDir)
        } catch (error) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: existing ${statePath} is invalid (${redactDiagnosticText(messageOf(error))}).`,
          )
        }
        if (onDisk === null) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: no reservation exists at ${statePath}.`,
          )
        }
        if (onDisk.token !== options.token) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: reservation token in ${statePath} does not match.`,
          )
        }
        if (onDisk.status !== "waiting") {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: reservation in ${statePath} is already ${onDisk.status}.`,
          )
        }
        // Only an explicit unclaimed reservation (`claimed === false`) may be claimed;
        // once claimed (or legacy records omitting `claimed`), a second worker must NEVER replace its PID.
        if (onDisk.claimed !== false) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: reservation in ${statePath} is already claimed by pid ${onDisk.pid}.`,
          )
        }
        if (onDisk.confirmed !== false) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: unclaimed reservation in ${statePath} must be explicitly unconfirmed.`,
          )
        }
        // Validate immutable reservation fields supplied to the worker match on-disk reservation exactly.
        const diskCheckoutDir = resolve(onDisk.checkoutDir)
        if (!sameHostPath(checkoutDir, diskCheckoutDir)) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: checkoutDir mismatch (expected ${diskCheckoutDir}, got ${checkoutDir}).`,
          )
        }
        if (options.triggerSessionId !== onDisk.triggerSessionId) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: triggerSessionId mismatch (expected ${onDisk.triggerSessionId}, got ${options.triggerSessionId}).`,
          )
        }
        if (options.startedAt !== undefined && options.startedAt !== onDisk.startedAt) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: startedAt mismatch (expected ${onDisk.startedAt}, got ${options.startedAt}).`,
          )
        }
        if (options.deadlineAt !== undefined && options.deadlineAt !== onDisk.deadlineAt) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: deadlineAt mismatch (expected ${onDisk.deadlineAt}, got ${options.deadlineAt}).`,
          )
        }
        const diskLogPath = resolve(onDisk.logPath)
        if (providedLogPath !== undefined && !sameHostPath(providedLogPath, diskLogPath)) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: logPath mismatch (expected ${diskLogPath}, got ${providedLogPath}).`,
          )
        }
        if (
          options.requiredActivation !== undefined &&
          !isDeepStrictEqual(options.requiredActivation, onDisk.requiredActivation)
        ) {
          throw new HandoffOwnershipLostError(
            "Refusing to run handoff worker: requiredActivation does not match on-disk reservation.",
          )
        }

        effectiveToken = onDisk.token
        effectiveCheckoutDir = diskCheckoutDir
        effectiveLogPath = diskLogPath
        effectiveStartedAt = onDisk.startedAt
        effectiveDeadlineAt = onDisk.deadlineAt
        const parsedDiskStart = Date.parse(onDisk.startedAt)
        if (Number.isFinite(parsedDiskStart)) effectiveStartedMs = parsedDiskStart
        const parsedDiskDeadline = Date.parse(onDisk.deadlineAt)
        if (Number.isFinite(parsedDiskDeadline)) deadlineMs = parsedDiskDeadline
        effectiveRequiredActivation = onDisk.requiredActivation
        isConfirmed = false

        const claimed: SyncHandoffState = validateSyncHandoff({
          ...buildBaseState(),
          status: "waiting",
        })
        atomicWriteFile(statePath, `${JSON.stringify(claimed, null, 2)}\n`, { mode: 0o600 })
        currentOwnedStatus = "waiting"
        return
      }

      // Programmatic call without an explicit reservation token: STILL fail closed on invalid or
      // active foreign/tokenized files, and claim exclusively with a fresh ownership token.
      const existing = inspectSyncHandoff(configDir, { isPidAlive: checkPid })
      if (existing.state === "invalid") {
        throw new HandoffOwnershipLostError(
          `Refusing to run handoff worker: existing ${statePath} is invalid (${existing.error}).`,
        )
      }
      if (existing.state === "active") {
        const sameProcessUntokenizedWaiting =
          existing.handoff.status === "waiting" &&
          existing.handoff.pid === pid &&
          existing.handoff.token === undefined
        if (!sameProcessUntokenizedWaiting) {
          throw new HandoffOwnershipLostError(
            `Refusing to run handoff worker: ${statePath} is actively owned by pid ${existing.handoff.pid} (${existing.handoff.status}).`,
          )
        }
      }
      if (existing.state !== "absent" && existing.handoff.requiredActivation !== undefined) {
        effectiveRequiredActivation = options.requiredActivation ?? existing.handoff.requiredActivation
      }
      isConfirmed = true
      const claimed: SyncHandoffState = validateSyncHandoff({
        ...buildBaseState(),
        status: "waiting",
      })
      const serialized = `${JSON.stringify(claimed, null, 2)}\n`
      if (existing.state === "absent") {
        writeExclusivePrivateFile(statePath, serialized)
      } else {
        atomicWriteFile(statePath, serialized, { mode: 0o600 })
      }
      currentOwnedStatus = "waiting"
    })
  } catch (error) {
    const finishedAt = new Date(now()).toISOString()
    const errorDetail = redactDiagnosticText(messageOf(error))
    log(`[oc-sync handoff] refused: ${errorDetail}`)
    return {
      ...buildBaseState(),
      status: "failed",
      finishedAt,
      error: errorDetail,
    }
  }

  const verifyOwnership = (
    expectedStatus: "waiting" | "applying",
    opts: { readonly requireConfirmed?: boolean } = {},
  ): SyncHandoffState => {
    const requireConfirmed = opts.requireConfirmed ?? true
    let onDisk: SyncHandoffState | null
    try {
      onDisk = readSyncHandoff(configDir)
    } catch (error) {
      throw new HandoffOwnershipLostError(
        `Handoff ownership lost: sync-handoff.json became unreadable (${redactDiagnosticText(messageOf(error))}).`,
      )
    }
    if (
      onDisk === null ||
      onDisk.token !== effectiveToken ||
      onDisk.pid !== pid ||
      onDisk.status !== expectedStatus ||
      onDisk.claimed !== true
    ) {
      throw new HandoffOwnershipLostError(
        `Handoff ownership lost: sync-handoff.json was removed or replaced before ${expectedStatus} transition.`,
      )
    }
    if (requireConfirmed && onDisk.confirmed !== true) {
      throw new HandoffOwnershipLostError(
        `Handoff ownership lost: reservation was not confirmed by scheduler before ${expectedStatus} transition.`,
      )
    }
    return onDisk
  }

  const transitionOwned = (
    expectedStatus: "waiting" | "applying",
    patch: Omit<SyncHandoffState, keyof ReturnType<typeof buildBaseState>>,
    opts: { readonly requireConfirmed?: boolean } = {},
  ): SyncHandoffState =>
    withHandoffLock(configDir, { checkPid, retryMs: 500 }, () => {
      verifyOwnership(expectedStatus, opts)
      const next = validateSyncHandoff({ ...buildBaseState(), ...patch })
      atomicWriteFile(syncHandoffPath(configDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
      if (next.status === "waiting" || next.status === "applying") {
        currentOwnedStatus = next.status
      } else {
        currentOwnedStatus = null
      }
      return next
    })

  try {
    // Phase 2 startup barrier: NEVER probe or start apply while `confirmed !== true`.
    if (!isConfirmed) {
      log(`[oc-sync handoff] pid=${pid} claimed reservation; waiting for scheduler confirmation`)
      const confirmPollMs = Math.max(1, Math.min(pollIntervalMs, 50))
      const confirmDeadlineMs = Math.min(deadlineMs, now() + startupConfirmTimeoutMs)

      while (!isConfirmed) {
        const onDisk = verifyOwnership("waiting", { requireConfirmed: false })
        if (onDisk.confirmed === true) {
          isConfirmed = true
          break
        }
        const currentMs = now()
        if (isDeadlinePassed(currentMs) || currentMs >= confirmDeadlineMs) {
          // Atomically re-check under lock so we never race with scheduler writing confirmed: true.
          const expired = withHandoffLock(configDir, { checkPid, retryMs: 500 }, (): SyncHandoffState | null => {
            const lockedDisk = verifyOwnership("waiting", { requireConfirmed: false })
            if (lockedDisk.confirmed === true && !isDeadlinePassed(now())) {
              isConfirmed = true
              return null
            }
            const finishedAt = new Date(now()).toISOString()
            const next = validateSyncHandoff({
              ...buildBaseState(),
              confirmed: lockedDisk.confirmed === true,
              status: "expired",
              finishedAt,
              summary:
                "Startup confirmation was not received from scheduler before timeout; live configuration was left unchanged.",
              error: isDeadlinePassed(now())
                ? "Handoff deadline elapsed before scheduler confirmed worker startup."
                : "Scheduler did not confirm detached handoff startup before confirmation grace expired.",
            })
            atomicWriteFile(syncHandoffPath(configDir), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
            currentOwnedStatus = null
            return next
          })
          if (expired !== null) {
            log(`[oc-sync handoff] expired before confirmation: ${expired.error}`)
            return expired
          }
          break
        }
        const remaining = confirmDeadlineMs - currentMs
        await sleep(Math.min(confirmPollMs, remaining))
      }
    }

    log(`[oc-sync handoff] pid=${pid} waiting for OpenCode sessions to become idle (deadline=${effectiveDeadlineAt})`)

    let lastStatusDetail = "live service did not become idle before deadline"
    let becameIdle = false

    while (true) {
      verifyOwnership("waiting")
      if (isDeadlinePassed(now())) {
        break
      }

      const status = await runProbe({ stateDir, checkoutDir: effectiveCheckoutDir, configDir })
      verifyOwnership("waiting")

      if (isDeadlinePassed(now())) {
        if (status.state === "running" && status.busySessions.length > 0) {
          lastStatusDetail = `${status.busySessions.length} active session(s) remained busy (${status.busySessions.join(", ")})`
        } else if (status.state === "unreachable") {
          lastStatusDetail = `live service remained unreachable (${redactDiagnosticText(status.reason)})`
        } else {
          lastStatusDetail = "handoff deadline elapsed before idle confirmation completed"
        }
        break
      }

      if (status.state === "not-running") {
        log(`[oc-sync handoff] service is not running (${status.reason}); proceeding to apply`)
        becameIdle = true
        break
      }
      if (status.state === "running" && status.busySessions.length === 0) {
        log(`[oc-sync handoff] service pid=${status.pid} has 0 busy sessions; proceeding to apply`)
        becameIdle = true
        break
      }
      lastStatusDetail =
        status.state === "running"
          ? `${status.busySessions.length} active session(s) remained busy (${status.busySessions.join(", ")})`
          : `live service remained unreachable (${redactDiagnosticText(status.reason)})`

      const remaining = deadlineMs - now()
      if (remaining <= 0) {
        break
      }
      await sleep(Math.min(pollIntervalMs, remaining))
      if (now() >= deadlineMs) {
        break
      }
    }

    if (!becameIdle || isDeadlinePassed(now())) {
      const finishedAt = new Date(now()).toISOString()
      const expired = transitionOwned("waiting", {
        status: "expired",
        finishedAt,
        summary: "Timed out waiting for OpenCode sessions to become idle; live configuration was left unchanged.",
        error: `Handoff deadline expired while ${lastStatusDetail}.`,
      })
      log(`[oc-sync handoff] expired: ${expired.error}`)
      return expired
    }

    transitionOwned("waiting", { status: "applying" })
    // Re-check ownership and deadline immediately before invoking applyMachine.
    verifyOwnership("applying")
    if (isDeadlinePassed(now())) {
      const finishedAt = new Date(now()).toISOString()
      const expired = transitionOwned("applying", {
        status: "expired",
        finishedAt,
        summary: "Timed out waiting for OpenCode sessions to become idle; live configuration was left unchanged.",
        error: "Handoff deadline expired immediately before apply started.",
      })
      log(`[oc-sync handoff] expired: ${expired.error}`)
      return expired
    }

    log("[oc-sync handoff] applying configuration with --restart --no-git --non-interactive")

    const sanitizedEnv = stripSessionEnv(options.env ?? process.env)
    const applied = await options.runApply({
      checkoutDir: effectiveCheckoutDir,
      configDir,
      hostHomeDir,
      ...(options.binDir !== undefined ? { binDir: resolve(options.binDir) } : {}),
      restart: true,
      noGit: true,
      nonInteractive: true,
      skipModelCheck: options.skipModelCheck === true,
      env: sanitizedEnv,
      fromHandoffWorker: true,
      ...(effectiveRequiredActivation !== undefined ? { requiredActivation: effectiveRequiredActivation } : {}),
    })

    const finishedAt = new Date(now()).toISOString()
    const serviceActivationIncomplete =
      applied.pendingRestart?.level === "service" || applied.pendingRestart?.level === "service+desktop"

    if (applied.ok && !serviceActivationIncomplete) {
      const summary =
        applied.pendingRestart !== null
          ? `Applied configuration (activation=${applied.activation}); pending ${applied.pendingRestart.level} restart remains (${applied.pendingRestart.command}).`
          : `Applied configuration and activated changes cleanly (activation=${applied.activation}).`
      const done = transitionOwned("applying", {
        status: "applied",
        finishedAt,
        summary,
        pendingRestart: applied.pendingRestart,
      })
      log(`[oc-sync handoff] applied: ${summary}`)
      return done
    }

    const errorDetail = redactDiagnosticText(
      serviceActivationIncomplete
        ? `Incomplete service activation during detached handoff (pendingRestart=${applied.pendingRestart!.level}: ${applied.pendingRestart!.reason}).`
        : applied.errors.length > 0
          ? applied.errors.join("; ")
          : "oc-sync apply failed during detached handoff.",
    )
    const failed = transitionOwned("applying", {
      status: "failed",
      finishedAt,
      error: errorDetail,
      pendingRestart: applied.pendingRestart,
    })
    log(`[oc-sync handoff] failed: ${errorDetail}`)
    return failed
  } catch (error) {
    const finishedAt = new Date(now()).toISOString()
    const errorDetail = redactDiagnosticText(messageOf(error))
    if (error instanceof HandoffOwnershipLostError) {
      log(`[oc-sync handoff] aborted: ${errorDetail}`)
      return {
        ...buildBaseState(),
        status: "failed",
        finishedAt,
        error: errorDetail,
      }
    }
    log(`[oc-sync handoff] failed with exception: ${errorDetail}`)
    if (currentOwnedStatus !== null) {
      try {
        return transitionOwned(
          currentOwnedStatus,
          {
            status: "failed",
            finishedAt,
            error: errorDetail,
          },
          { requireConfirmed: false },
        )
      } catch {
        // Ownership may have been lost concurrently; never overwrite a foreign record.
      }
    }
    return {
      ...buildBaseState(),
      status: "failed",
      finishedAt,
      error: errorDetail,
    }
  }
}
