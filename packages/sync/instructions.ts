// Shared four-layer instruction build, receipt, and reconciliation engine
// used by `packages/sync/apply.ts`, `packages/sync/doctor.ts`, `packages/sync/init.ts`, and `scripts/instructions.ts`.

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { MachineInventory } from "@opencode-kit/core/inventory"
import {
  compileMachineConfig,
  parseJsonc,
  type CompiledMachine,
  type CompileProbes,
  type MachineManifest,
} from "./engine/index.ts"
import { compileInstructions, loadRuleLayer, resolveLocalMachineRules, type InstructionBuild } from "@opencode-kit/rules"
import { migrateMachineManifest } from "./migrations.ts"
import { createHostProbes } from "./probes.ts"
import { resolveToolkitDir, type SyncSite } from "./site.ts"
import {
  assertPathOutsideSecrets,
  assertSafeBackupDir,
  atomicWriteFile,
  createPrivateBackup,
  emptySyncState,
  isInsideOrEqual,
  machineManifestPath,
  readSafeTextFile,
  readSyncState,
  sameHostPath,
  sha256SafeFile,
  sha256Text,
  writeSyncState,
  type BackupRecord,
  type ManagedArtifact,
  type SyncState,
} from "./state.ts"

export type MachineRulesMode = "local" | "legacy" | "none"

export type SyncInstructionsBuild = InstructionBuild & {
  readonly machineRulesMode: MachineRulesMode
  /** Present when modular Layer 4 is active (`legacyMode === false`) while a legacy `machine-rules.md` also exists. */
  readonly inactiveLegacySource: string | null
}

export type BuildSyncInstructionsOptions = {
  readonly site: Pick<SyncSite, "instructions" | "toolkitDir">
  readonly compiledMachine: MachineInventory
  readonly configDir: string
  readonly checkoutDir: string
  readonly toolkitDir?: string
  readonly rulesDir?: string
  readonly coreRulesDir?: string
  readonly personalRulesDir?: string
}

export type InstructionReceipt = {
  readonly sourceRevision: string | null
  readonly sources: readonly string[]
  readonly machineSource: string | null
  readonly machineRulesMode: MachineRulesMode
  readonly legacyMode: boolean
  readonly live: string
  readonly sharedSHA256: string
  readonly machineSHA256: string
  readonly installedSHA256: string
  readonly bytes: { readonly full: number; readonly primary: number; readonly subagent: number }
  readonly antigravity: Record<string, unknown>
  readonly antigravityMachineSHA256: string | null
}

export type AntigravityMachineRules = {
  readonly path: string
  readonly text: string
  readonly sha256: string
}

export type ReconcileInstructionsOptions = {
  readonly build: SyncInstructionsBuild
  readonly configDir: string
  readonly revision: string | null
  readonly dryRun?: boolean
  readonly skipBackup?: boolean
  readonly updateSyncState?: boolean
  readonly previousState?: SyncState | null
  readonly receiptText?: string
  readonly antigravity?: Record<string, unknown>
  readonly antigravityMachineSHA256?: string | null
  /** Optional read-back verifier override (primarily for tests); defaults to SHA-256 read-back verification. */
  readonly verifyWrite?: (filePath: string, expectedSha256: string, configDir: string) => void
}

export type ReconcileInstructionsResult = {
  readonly agentsPath: string
  readonly receiptPath: string
  readonly agentsChanged: boolean
  readonly receiptChanged: boolean
  readonly agentsHash: string
  readonly receiptHash: string
  readonly receiptText: string
  readonly backups: readonly BackupRecord[]
  readonly managedArtifacts: readonly ManagedArtifact[]
  readonly state: SyncState | null
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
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

export function agentsInstructionsPath(configDir: string): string {
  return join(resolve(configDir), "AGENTS.md")
}

export function instructionReceiptPath(configDir: string): string {
  return join(resolve(configDir), "instruction-install.json")
}

export function antigravityMachineRulesPath(configDir: string): string {
  return join(resolve(configDir), "machine-rules.md")
}

/** Returns the SHA-256 of `<configDir>/machine-rules.md` when it is a regular readable file, else `null`. */
export function currentAntigravityMachineSha256(configDir: string): string | null {
  const resolvedConfigDir = resolve(configDir)
  const filePath = antigravityMachineRulesPath(resolvedConfigDir)
  if (!isRegularFile(filePath)) return null
  try {
    return sha256SafeFile(filePath, resolvedConfigDir)
  } catch {
    return null
  }
}

/**
 * Validates and reads `<configDir>/machine-rules.md`, the exact machine-rules file consumed by
 * the Antigravity protocol-v1 installer. Fails clearly if missing, symlinked, non-regular, or empty,
 * and never creates or modifies the file.
 */
export function readRequiredAntigravityMachineRules(
  configDir: string,
  options?: { readonly opencodeInstalled?: boolean },
): AntigravityMachineRules {
  const resolvedConfigDir = resolve(configDir)
  const requiredPath = antigravityMachineRulesPath(resolvedConfigDir)
  const suffix =
    options?.opencodeInstalled === true
      ? " (OpenCode instructions were installed; machine-rules.md was not created or modified)."
      : " (machine-rules.md was not created or modified)."
  const st = lstatSync(requiredPath, { throwIfNoEntry: false })
  if (st === undefined || st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Antigravity protocol-v1 export requires ${requiredPath} to exist as a non-empty regular file${suffix}`)
  }
  const text = readSafeTextFile(requiredPath, resolvedConfigDir)
  if (text.trim() === "") {
    throw new Error(`Antigravity protocol-v1 export requires ${requiredPath} to be non-empty${suffix}`)
  }
  const sha256 = sha256SafeFile(requiredPath, resolvedConfigDir)
  if (sha256 === null) {
    throw new Error(`Antigravity protocol-v1 export could not hash ${requiredPath}${suffix}`)
  }
  return { path: requiredPath, text, sha256 }
}

/** Returns the first existing legacy `machine-rules.md` path (`<configDir>` before `<checkoutDir>`), or `null`. */
export function findLegacyMachineRulesPath(configDir: string, checkoutDir?: string): string | null {
  const candidates = [
    join(resolve(configDir), "machine-rules.md"),
    ...(checkoutDir !== undefined ? [join(resolve(checkoutDir), "machine-rules.md")] : []),
  ]
  for (const candidate of candidates) {
    if (lstatSync(candidate, { throwIfNoEntry: false }) !== undefined) {
      return candidate
    }
  }
  return null
}

/** Returns true when `<configDir>/machine-local.md` exists (any entry). */
export function hasLocalMachineRulesFile(configDir: string): boolean {
  return lstatSync(join(resolve(configDir), "machine-local.md"), { throwIfNoEntry: false }) !== undefined
}

/**
 * Compiles the four-layer instruction bundle using the already-resolved `CompiledMachine`.
 * Fails closed if `rules/core/`, or `rules/personal/` where the site requires it, is missing, invalid, or empty.
 * Succeeds on fresh modular machines with neither `machine-local.md` nor `machine-rules.md`.
 */
export function buildSyncInstructions(options: BuildSyncInstructionsOptions): SyncInstructionsBuild {
  const configDir = resolve(options.configDir)
  const checkoutDir = resolve(options.checkoutDir)
  const toolkitDir = resolve(
    options.toolkitDir !== undefined
      ? options.toolkitDir
      : resolveToolkitDir(options.site, checkoutDir),
  )
  const coreDir =
    options.coreRulesDir !== undefined
      ? resolve(options.coreRulesDir)
      : options.rulesDir !== undefined
        ? join(resolve(options.rulesDir), "core")
        : join(toolkitDir, "rules", "core")
  const personalDir =
    options.personalRulesDir !== undefined
      ? resolve(options.personalRulesDir)
      : options.rulesDir !== undefined
        ? join(resolve(options.rulesDir), "personal")
        : join(checkoutDir, "rules", "personal")

  const { requirePersonalRules } = options.site.instructions
  const core = loadRuleLayer(coreDir, "core")
  const personal =
    requirePersonalRules || lstatSync(personalDir, { throwIfNoEntry: false }) !== undefined
      ? loadRuleLayer(personalDir, "personal")
      : { fragments: [], sources: [] }
  const local = resolveLocalMachineRules(configDir, checkoutDir)
  const build = compileInstructions({
    coreFragments: core.fragments,
    personalFragments: personal.fragments,
    compiledMachine: options.compiledMachine,
    machineLocal: local.kind === "local" ? local.text : null,
    legacyMachineRules: local.kind === "legacy" ? local.text : null,
    sources: [...core.sources, ...personal.sources],
    machineSource: local.path,
  })

  if (!build.fragments.some((fragment) => fragment.id.startsWith("core."))) {
    throw new Error(`Shared core rules directory contains no rule files: ${coreDir}`)
  }
  if (requirePersonalRules && personal.fragments.length === 0) {
    throw new Error(`Shared personal rules directory contains no rule files: ${personalDir}`)
  }

  const machineRulesMode: MachineRulesMode = build.legacyMode
    ? "legacy"
    : build.machineSource !== null && basename(build.machineSource) === "machine-local.md"
      ? "local"
      : "none"
  const inactiveLegacySource = build.legacyMode ? null : findLegacyMachineRulesPath(configDir, checkoutDir)

  return {
    ...build,
    machineRulesMode,
    inactiveLegacySource,
  }
}

export function readInstructionReceipt(configDir: string): Record<string, unknown> | null {
  const receiptPath = instructionReceiptPath(configDir)
  if (!isRegularFile(receiptPath)) return null
  try {
    const parsed: unknown = JSON.parse(readSafeTextFile(receiptPath, configDir))
    return isJsonObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * Renders `instruction-install.json` with multi-file provenance, legacy-mode metadata, and byte budgets.
 * Preserves an existing `antigravity: "installed"` status only while BOTH `sharedSHA256` AND
 * `antigravityMachineSHA256` (matching the current `<configDir>/machine-rules.md` hash) remain valid.
 */
export function renderInstructionReceipt(
  build: SyncInstructionsBuild,
  configDir: string,
  revision: string | null,
  options?: {
    readonly antigravity?: Record<string, unknown>
    readonly antigravityMachineSHA256?: string | null
  },
): string {
  const resolvedConfigDir = resolve(configDir)
  const previous = readInstructionReceipt(resolvedConfigDir)

  let antigravity: Record<string, unknown> = { status: "pending" }
  let antigravityMachineSHA256: string | null = null

  if (options?.antigravity !== undefined) {
    antigravity = options.antigravity
    antigravityMachineSHA256 = options.antigravityMachineSHA256 ?? null
  } else if (previous !== null && isJsonObject(previous.antigravity)) {
    const prevAntigravity = previous.antigravity
    if (prevAntigravity.status === "installed") {
      const recordedMachineHash = previous.antigravityMachineSHA256
      const currentMachineHash = currentAntigravityMachineSha256(resolvedConfigDir)
      if (
        previous.sharedSHA256 === build.sharedSHA256 &&
        typeof recordedMachineHash === "string" &&
        recordedMachineHash.length > 0 &&
        currentMachineHash === recordedMachineHash
      ) {
        antigravity = prevAntigravity
        antigravityMachineSHA256 = recordedMachineHash
      }
    } else if (
      previous.sharedSHA256 === build.sharedSHA256 &&
      previous.machineSHA256 === build.machineSHA256
    ) {
      antigravity = prevAntigravity
      antigravityMachineSHA256 = null
    }
  }

  const receipt: InstructionReceipt = {
    sourceRevision: revision,
    sources: [...build.sources],
    machineSource: build.machineSource,
    machineRulesMode: build.machineRulesMode,
    legacyMode: build.legacyMode,
    live: agentsInstructionsPath(resolvedConfigDir),
    sharedSHA256: build.sharedSHA256,
    machineSHA256: build.machineSHA256,
    installedSHA256: build.installedSHA256,
    bytes: build.bytes,
    antigravity,
    antigravityMachineSHA256,
  }
  return `${JSON.stringify(receipt, null, 2)}\n`
}

export function instructionReceiptMatches(
  receipt: Record<string, unknown> | null,
  build: SyncInstructionsBuild,
  configDir: string,
): boolean {
  if (receipt === null) return false
  if (isJsonObject(receipt.antigravity) && receipt.antigravity.status === "installed") {
    const recordedMachineHash = receipt.antigravityMachineSHA256
    const currentMachineHash = currentAntigravityMachineSha256(configDir)
    if (
      typeof recordedMachineHash !== "string" ||
      recordedMachineHash.length === 0 ||
      currentMachineHash !== recordedMachineHash
    ) {
      return false
    }
  }
  const machineSourceMatches =
    receipt.machineSource === build.machineSource ||
    (typeof receipt.machineSource === "string" &&
      typeof build.machineSource === "string" &&
      sameHostPath(receipt.machineSource, build.machineSource))
  const liveMatches =
    typeof receipt.live === "string" && sameHostPath(receipt.live, agentsInstructionsPath(configDir))
  return (
    receipt.installedSHA256 === build.installedSHA256 &&
    receipt.sharedSHA256 === build.sharedSHA256 &&
    receipt.machineSHA256 === build.machineSHA256 &&
    machineSourceMatches &&
    receipt.machineRulesMode === build.machineRulesMode &&
    receipt.legacyMode === build.legacyMode &&
    liveMatches &&
    Array.isArray(receipt.sources) &&
    isDeepStrictEqual(receipt.sources, build.sources) &&
    isDeepStrictEqual(receipt.bytes, build.bytes)
  )
}

/** Loads and compiles `<configDir>/machine.json` for instruction preview/diff/install workflows. */
export function loadCompiledMachineForInstructions(options: {
  readonly site: SyncSite
  readonly configDir: string
  readonly probes?: CompileProbes
}): {
  readonly manifest: MachineManifest
  readonly compiled: CompiledMachine
  readonly syncState: SyncState | null
} {
  const configDir = resolve(options.configDir)
  const manifestPath = machineManifestPath(configDir)
  if (lstatSync(manifestPath, { throwIfNoEntry: false }) === undefined) {
    throw new Error(`Machine manifest not found at ${manifestPath}. Run \`oc-sync init\` first.`)
  }
  const syncState = readSyncState(configDir)
  const manifestText = readSafeTextFile(manifestPath, configDir)
  let raw: unknown
  try {
    raw = parseJsonc(manifestText)
  } catch {
    throw new Error(`Failed to parse ${manifestPath}: invalid JSON/JSONC syntax.`)
  }
  const migration = migrateMachineManifest(raw, {
    site: options.site,
    previousKnownPacks: syncState?.knownPacks,
  })
  if (migration.status === "migration-required") {
    throw new Error(`machine.json requires migration: ${migration.reasons.join("; ")}`)
  }
  const manifest = migration.manifest
  const probes = options.probes ?? createHostProbes({ platform: manifest.platform })
  const compiled = compileMachineConfig(manifest, probes, options.site)
  return { manifest, compiled, syncState }
}

function backupUnmanagedInstructionFile(options: {
  readonly originalPath: string
  readonly nextContent: string
  readonly previousManagedHash: string | null | undefined
  readonly backupDir: string
  readonly backupFilename: string
  readonly configDir: string
  readonly dryRun: boolean
}): BackupRecord | null {
  const { originalPath, nextContent, previousManagedHash, backupDir, backupFilename, configDir, dryRun } = options
  const st = lstatSync(originalPath, { throwIfNoEntry: false })
  if (st === undefined) return null

  if (st.isSymbolicLink()) {
    const rawTarget = readlinkSync(originalPath)
    const resolvedTarget = resolve(dirname(originalPath), rawTarget)
    if (isInsideSecretsDir(resolvedTarget, configDir)) {
      throw new Error(
        `Refusing to replace ${originalPath}: symlink points inside secrets directory (${resolvedTarget}).`,
      )
    }
    assertPathOutsideSecrets(originalPath, configDir)
    const targetStat = statSync(originalPath, { throwIfNoEntry: false })
    if (targetStat !== undefined && !targetStat.isFile()) {
      throw new Error(
        `Refusing to replace ${originalPath}: symlink target ${resolvedTarget} is not a regular file.`,
      )
    }
    if (!dryRun) {
      assertSafeBackupDir(backupDir, configDir)
    }
    return createPrivateBackup(originalPath, backupDir, backupFilename, { configDir, dryRun })
  }

  if (!st.isFile()) {
    throw new Error(`Refusing to replace ${originalPath}: path exists and is not a regular file.`)
  }

  const currentHash = sha256SafeFile(originalPath, configDir)
  const nextHash = sha256Text(nextContent)
  if (currentHash === nextHash) return null
  if (
    typeof previousManagedHash === "string" &&
    previousManagedHash.length > 0 &&
    currentHash === previousManagedHash
  ) {
    return null
  }
  if (!dryRun) {
    assertSafeBackupDir(backupDir, configDir)
  }
  return createPrivateBackup(originalPath, backupDir, backupFilename, { configDir, dryRun })
}

function upsertManagedInstructionArtifacts(
  previous: readonly ManagedArtifact[],
  next: readonly ManagedArtifact[],
): ManagedArtifact[] {
  const nextKinds = new Set(next.map((artifact) => artifact.kind))
  return [
    ...previous.filter((artifact) => !nextKinds.has(artifact.kind)),
    ...next,
  ]
}

type FileRollbackSnapshot =
  | { readonly kind: "absent" }
  | { readonly kind: "file"; readonly bytes: Buffer; readonly mode: number }
  | { readonly kind: "symlink"; readonly target: string }

function captureRollbackSnapshot(filePath: string, configDir: string): FileRollbackSnapshot {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (st === undefined) return { kind: "absent" }
  if (st.isSymbolicLink()) return { kind: "symlink", target: readlinkSync(filePath) }
  if (st.isFile()) {
    assertPathOutsideSecrets(filePath, configDir)
    return { kind: "file", bytes: readFileSync(filePath), mode: st.mode & 0o777 }
  }
  return { kind: "absent" }
}

function restoreRollbackSnapshot(filePath: string, snapshot: FileRollbackSnapshot): void {
  try {
    if (snapshot.kind === "absent") {
      rmSync(filePath, { force: true })
    } else if (snapshot.kind === "file") {
      atomicWriteFile(filePath, snapshot.bytes, { mode: snapshot.mode })
    } else {
      rmSync(filePath, { force: true })
      symlinkSync(snapshot.target, filePath)
    }
  } catch {
    // Best-effort rollback: never mask the primary failure.
  }
}

function defaultVerifyInstalledBytes(filePath: string, expectedSha256: string, configDir: string): void {
  const actualSha256 = sha256SafeFile(filePath, configDir)
  if (actualSha256 !== expectedSha256) {
    throw new Error(
      `Installed file read-back verification failed for ${filePath} (expected ${expectedSha256.slice(0, 12)}, got ${actualSha256 === null ? "missing" : actualSha256.slice(0, 12)}).`,
    )
  }
}

/**
 * Backs up unmanaged `AGENTS.md` and `instruction-install.json` under `<configDir>/backups/pre-cutover/`
 * before installation. Shared by `reconcileInstructions` and `apply.ts` Step 5.
 */
export function backupUnmanagedInstructionFiles(options: {
  readonly build: SyncInstructionsBuild
  readonly receiptText: string
  readonly configDir: string
  readonly previousState: SyncState | null
  readonly dryRun: boolean
}): BackupRecord[] {
  const configDir = resolve(options.configDir)
  const agentsPath = agentsInstructionsPath(configDir)
  const receiptPath = instructionReceiptPath(configDir)
  const backupDir = join(configDir, "backups", "pre-cutover")
  const previousReceiptHash = options.previousState?.managedArtifacts.find(
    (artifact) => artifact.kind === "instruction-receipt",
  )?.sha256

  const backups: BackupRecord[] = []
  const agentsBackup = backupUnmanagedInstructionFile({
    originalPath: agentsPath,
    nextContent: options.build.text,
    previousManagedHash: options.previousState?.hashes.instructions,
    backupDir,
    backupFilename: "AGENTS.md",
    configDir,
    dryRun: options.dryRun,
  })
  if (agentsBackup !== null) backups.push(agentsBackup)

  const receiptBackup = backupUnmanagedInstructionFile({
    originalPath: receiptPath,
    nextContent: options.receiptText,
    previousManagedHash: previousReceiptHash,
    backupDir,
    backupFilename: "instruction-install.json",
    configDir,
    dryRun: options.dryRun,
  })
  if (receiptBackup !== null) backups.push(receiptBackup)

  return backups
}

/**
 * Shared atomic instruction installation and reconciliation helper used by both `apply.ts` and
 * `scripts/instructions.ts`: performs pre-cutover backup (unless `skipBackup: true`), writes
 * `<configDir>/AGENTS.md` and `<configDir>/instruction-install.json` atomically with `0600` mode,
 * verifies installed bytes from disk via SHA-256 read-back, updates `<configDir>/sync-state.json`
 * (when `updateSyncState !== false`), and performs best-effort rollback on partial failure.
 */
export function reconcileInstructions(options: ReconcileInstructionsOptions): ReconcileInstructionsResult {
  const configDir = resolve(options.configDir)
  const dryRun = options.dryRun === true
  const skipBackup = options.skipBackup === true
  const updateSyncState = options.updateSyncState !== false
  const verifyWrite = options.verifyWrite ?? defaultVerifyInstalledBytes
  const previousState = options.previousState !== undefined ? options.previousState : readSyncState(configDir)

  const agentsPath = agentsInstructionsPath(configDir)
  const receiptPath = instructionReceiptPath(configDir)
  const agentsHash = options.build.installedSHA256
  const receiptText =
    options.receiptText ??
    renderInstructionReceipt(options.build, configDir, options.revision, {
      ...(options.antigravity !== undefined ? { antigravity: options.antigravity } : {}),
      ...(options.antigravityMachineSHA256 !== undefined
        ? { antigravityMachineSHA256: options.antigravityMachineSHA256 }
        : {}),
    })
  const receiptHash = sha256Text(receiptText)

  const backups = skipBackup
    ? []
    : backupUnmanagedInstructionFiles({
        build: options.build,
        receiptText,
        configDir,
        previousState,
        dryRun,
      })

  const existingAgentsHash = isRegularFile(agentsPath) ? sha256SafeFile(agentsPath, configDir) : null
  const agentsChanged = existingAgentsHash !== agentsHash
  const existingReceiptHash = isRegularFile(receiptPath) ? sha256SafeFile(receiptPath, configDir) : null
  const receiptChanged = existingReceiptHash !== receiptHash

  const managedArtifacts: readonly ManagedArtifact[] = [
    { kind: "instructions", path: agentsPath, sha256: agentsHash },
    { kind: "instruction-receipt", path: receiptPath, sha256: receiptHash },
  ]

  let nextState: SyncState | null = previousState
  if (!dryRun) {
    const agentsSnapshot = agentsChanged ? captureRollbackSnapshot(agentsPath, configDir) : null
    const receiptSnapshot = receiptChanged ? captureRollbackSnapshot(receiptPath, configDir) : null
    let wroteAgents = false
    let wroteReceipt = false

    try {
      if (agentsChanged) {
        atomicWriteFile(agentsPath, options.build.text, { mode: 0o600 })
        wroteAgents = true
        verifyWrite(agentsPath, agentsHash, configDir)
      }
      if (receiptChanged) {
        atomicWriteFile(receiptPath, receiptText, { mode: 0o600 })
        wroteReceipt = true
        defaultVerifyInstalledBytes(receiptPath, receiptHash, configDir)
      }
      if (updateSyncState) {
        const base = previousState ?? emptySyncState()
        const candidateState: SyncState = {
          ...base,
          hashes: {
            ...base.hashes,
            instructions: agentsHash,
          },
          managedArtifacts: upsertManagedInstructionArtifacts(base.managedArtifacts, managedArtifacts),
        }
        if (previousState === null || !isDeepStrictEqual(previousState, candidateState)) {
          writeSyncState(configDir, candidateState)
        }
        nextState = candidateState
      }
    } catch (error) {
      if (wroteReceipt && receiptSnapshot !== null) {
        restoreRollbackSnapshot(receiptPath, receiptSnapshot)
      }
      if (wroteAgents && agentsSnapshot !== null) {
        restoreRollbackSnapshot(agentsPath, agentsSnapshot)
      }
      throw error
    }
  }

  return {
    agentsPath,
    receiptPath,
    agentsChanged,
    receiptChanged,
    agentsHash,
    receiptHash,
    receiptText,
    backups,
    managedArtifacts,
    state: nextState,
  }
}

/**
 * Atomically updates the `antigravity` status and `antigravityMachineSHA256` hash in
 * `<configDir>/instruction-install.json` (`0600`) and refreshes `sync-state.json`.
 */
export function updateInstructionReceiptAntigravity(
  configDir: string,
  antigravity: Record<string, unknown>,
  antigravityMachineSHA256: string | null,
): SyncState | null {
  const resolvedConfigDir = resolve(configDir)
  const receiptPath = instructionReceiptPath(resolvedConfigDir)
  const existing = readInstructionReceipt(resolvedConfigDir) ?? {}
  const updated = {
    ...existing,
    antigravity,
    antigravityMachineSHA256,
  }
  atomicWriteFile(receiptPath, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 })
  return syncInstructionReceiptArtifactHash(resolvedConfigDir)
}

/**
 * Refreshes the `instruction-receipt` artifact sha256 in `sync-state.json` after an external step
 * (such as Antigravity export) updates `instruction-install.json`.
 */
export function syncInstructionReceiptArtifactHash(configDir: string): SyncState | null {
  const resolvedConfigDir = resolve(configDir)
  const state = readSyncState(resolvedConfigDir)
  if (state === null) return null
  const receiptPath = instructionReceiptPath(resolvedConfigDir)
  if (!isRegularFile(receiptPath)) return state
  const receiptHash = sha256SafeFile(receiptPath, resolvedConfigDir)
  if (receiptHash === null) return state

  const nextState: SyncState = {
    ...state,
    managedArtifacts: upsertManagedInstructionArtifacts(state.managedArtifacts, [
      { kind: "instruction-receipt", path: receiptPath, sha256: receiptHash },
    ]),
  }
  if (!isDeepStrictEqual(state, nextState)) {
    writeSyncState(resolvedConfigDir, nextState)
  }
  return nextState
}
