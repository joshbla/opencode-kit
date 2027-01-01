// Safe reverse-order uninstaller for oc-sync managed artifacts.
// Never touches secrets, opencode.db, machine.json, machine-local.md, machine-rules.md, backups,
// OAuth/auth files, shell rc files, or hand-edited unmanaged files.

import { existsSync, lstatSync, readlinkSync, realpathSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import {
  defaultOverrideTarget,
  diffOverride,
  hasInstallMarker,
  removeContextGauge,
  type InstallMarkerOptions,
} from "@opencode-kit/context-gauge/installer"
import { isRecognizedGeneratedInstructions } from "@opencode-kit/core/instruction-fragments"
import { extendPluginPaths, pluginDir, type PluginPathMap } from "@opencode-kit/core/plugin-paths"
import { GENERATED_HEADER, parseJsonc } from "./engine/index.ts"
import {
  defaultBinDir,
  getCliShim,
  hasShimOwnershipMarker,
  listCliShims,
  resolveSupportedPlatform,
  uninstallCliShims,
  type CliShimDefinition,
  type CliShimId,
  type SupportedPlatform,
} from "./cli-shims.ts"
import { EXIT_ERROR, EXIT_OK } from "./migrations.ts"
import {
  removeSyncHandoff,
  syncHandoffPath,
  withHandoffLock,
  type HandoffLockHandle,
} from "./handoff.ts"
import { redactDiagnosticText } from "./probes.ts"
import {
  removeManagedScheduledChecks,
  type ScheduleDependencies,
} from "./schedule.ts"
import {
  hashDirectory,
  hasSkillOwnershipMarker,
  MANAGED_SKILL_MARKER,
  matchesLegacySkillSource,
  uninstallSkills,
  validateSkillName,
} from "./skills.ts"
import { resolveLegacySkillSourceDirs, resolveToolkitDir, type SiteLegacyOwners, type SyncSite } from "./site.ts"
import {
  isInsideOrEqual,
  isProtectedUserPath,
  machineManifestPath,
  readSafeTextFile,
  readSyncState,
  sameHostPath,
  sha256SafeFile,
  syncStatePath,
  type ManagedArtifact,
  type ManagedArtifactKind,
} from "./state.ts"

export { isProtectedUserPath }

const LEGACY_INSTRUCTIONS_GENERATED_BANNER = "<!-- Generated from global-rules.md and machine-rules.md"
const SKILL_COPY_HASH_IGNORE = new Set([MANAGED_SKILL_MARKER])

function hasInstructionsOwnershipBanner(content: string): boolean {
  return isRecognizedGeneratedInstructions(content) || content.startsWith(LEGACY_INSTRUCTIONS_GENERATED_BANNER)
}

export type UninstallDependencies = {
  readonly uninstallCliShims?: typeof uninstallCliShims
  readonly uninstallSkills?: typeof uninstallSkills
  readonly removeContextGauge?: typeof removeContextGauge
  readonly diffDesktopOverride?: (
    sourceDir: string,
    targetDir: string,
    options?: InstallMarkerOptions,
  ) => Omit<ReturnType<typeof diffOverride>, "legacyMarker"> & { readonly legacyMarker?: boolean }
  readonly runScheduleCommand?: ScheduleDependencies["runCommand"]
  readonly getUid?: ScheduleDependencies["getUid"]
  readonly isPidAlive?: (pid: number) => boolean
}

export type RemoveArtifactContext = {
  readonly configDir: string
  readonly checkoutDir?: string
  readonly toolkitDir?: string
  readonly pluginPaths?: PluginPathMap
  readonly extraShims?: readonly CliShimDefinition[]
  readonly homeDir?: string
  readonly binDir: string
  readonly desktopOverrideTarget: string
  readonly platform: SupportedPlatform
  readonly dryRun: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly legacyOwners?: SiteLegacyOwners
  readonly deps?: UninstallDependencies
}

export type UninstallOptions = {
  readonly configDir: string
  readonly checkoutDir?: string
  readonly toolkitDir?: string
  readonly homeDir?: string
  readonly binDir?: string
  readonly desktopOverrideTarget?: string
  readonly dryRun?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly site?: Pick<SyncSite, "legacyOwners" | "toolkitDir" | "pluginPaths" | "extraShims">
  readonly extraShims?: readonly CliShimDefinition[]
  readonly legacyOwners?: SiteLegacyOwners
  readonly deps?: UninstallDependencies
}

export type UninstallAction = {
  readonly kind: ManagedArtifactKind | "sync-state" | "sync-handoff"
  readonly path: string
  readonly status: "removed" | "planned" | "skipped" | "refused"
  readonly detail: string
}

export type UninstallResult = {
  readonly ok: boolean
  readonly exitCode: 0 | 1
  readonly dryRun: boolean
  readonly actions: readonly UninstallAction[]
  readonly errors: readonly string[]
}

type InferredManifestMeta = {
  readonly checkoutDir?: string
  readonly homeDir?: string
  readonly platform?: SupportedPlatform
}

function inferManifestMeta(configDir: string): InferredManifestMeta {
  const manifestPath = machineManifestPath(configDir)
  if (lstatSync(manifestPath, { throwIfNoEntry: false }) === undefined) return {}
  try {
    const parsed = parseJsonc(readSafeTextFile(manifestPath, configDir))
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const checkoutDir =
      typeof record.checkoutDir === "string" && record.checkoutDir.trim().length > 0 && isAbsolute(record.checkoutDir)
        ? resolve(record.checkoutDir)
        : undefined
    const homeDir =
      typeof record.homeDir === "string" && record.homeDir.trim().length > 0 && isAbsolute(record.homeDir)
        ? resolve(record.homeDir)
        : undefined
    const platform =
      record.platform === "darwin" || record.platform === "linux" || record.platform === "win32"
        ? record.platform
        : undefined
    return {
      ...(checkoutDir !== undefined ? { checkoutDir } : {}),
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(platform !== undefined ? { platform } : {}),
    }
  } catch {
    return {}
  }
}

function resolveStrictShimId(
  artifact: ManagedArtifact,
  extraShims?: readonly CliShimDefinition[],
): CliShimId | undefined {
  if (typeof artifact.id !== "string") return undefined
  for (const shim of listCliShims(extraShims)) {
    if (shim.id === artifact.id) return shim.id
  }
  return undefined
}

function parseExpectedSha256(artifact: ManagedArtifact): string | undefined {
  if (typeof artifact.sha256 === "string" && /^[0-9a-f]{64}$/i.test(artifact.sha256)) {
    return artifact.sha256.toLowerCase()
  }
  return undefined
}

function canonicalShimPaths(
  shimId: CliShimId,
  binDir: string,
  platform: SupportedPlatform,
  extraShims?: readonly CliShimDefinition[],
): readonly string[] {
  const shim = getCliShim(shimId, extraShims)
  if (platform === "win32") {
    return [
      resolve(join(binDir, `${shim.commandName}.cmd`)),
      resolve(join(binDir, `${shim.commandName}.ps1`)),
    ]
  }
  return [resolve(join(binDir, shim.commandName))]
}

function uninstallOwnedCanonicalFile(options: {
  readonly artifact: ManagedArtifact
  readonly canonicalPath: string
  readonly configDir: string
  readonly dryRun: boolean
  readonly platform: SupportedPlatform
  readonly hasOwnershipBanner: (content: string) => boolean
  readonly label: string
}): UninstallAction {
  const { artifact, canonicalPath, configDir, dryRun, platform, hasOwnershipBanner, label } = options

  if (!sameHostPath(artifact.path, canonicalPath, platform)) {
    return {
      kind: artifact.kind,
      path: artifact.path,
      status: "refused",
      detail: `Refusing to remove ${label} at ${artifact.path}: path does not match canonical destination ${canonicalPath}.`,
    }
  }

  if (isProtectedUserPath(canonicalPath, configDir)) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Refusing to remove protected user path: ${canonicalPath}`,
    }
  }

  const expectedSha = parseExpectedSha256(artifact)
  if (expectedSha === undefined) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Refusing to remove ${label} at ${canonicalPath}: sync-state.json is missing a valid 64-hex sha256 digest.`,
    }
  }

  const st = lstatSync(canonicalPath, { throwIfNoEntry: false })
  if (st === undefined) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "skipped",
      detail: `${label} at ${canonicalPath} is already absent.`,
    }
  }

  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Refusing to remove ${label} at ${canonicalPath}: path is not a regular file.`,
    }
  }

  let content: string
  let actualSha: string | null
  try {
    content = readSafeTextFile(canonicalPath, configDir)
    actualSha = sha256SafeFile(canonicalPath, configDir)
  } catch (error) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Refusing to remove ${label} at ${canonicalPath}: could not read file (${error instanceof Error ? error.message : String(error)}).`,
    }
  }

  if (actualSha === null || actualSha.toLowerCase() !== expectedSha) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Refusing to remove ${label} at ${canonicalPath}: file has been modified since oc-sync wrote it.`,
    }
  }

  if (!hasOwnershipBanner(content)) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Refusing to remove ${label} at ${canonicalPath}: missing oc-sync ownership header.`,
    }
  }

  if (dryRun) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "planned",
      detail: `Would remove managed ${label} at ${canonicalPath}.`,
    }
  }

  try {
    unlinkSync(canonicalPath)
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "removed",
      detail: `Removed managed ${label} at ${canonicalPath}.`,
    }
  } catch (error) {
    return {
      kind: artifact.kind,
      path: canonicalPath,
      status: "refused",
      detail: `Failed to remove ${label} at ${canonicalPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/**
 * Shared fail-closed artifact removal used by BOTH `uninstallMachine` and pack retirement
 * inside `applyMachine`. Enforces canonical destinations, protected-path rejection,
 * non-symlink parents/targets, content/directory hash integrity, and extra-file refusal.
 */
export function removeManagedArtifact(
  artifact: ManagedArtifact,
  context: RemoveArtifactContext,
): UninstallAction {
  const configDir = resolve(context.configDir)
  const checkoutDir = context.checkoutDir !== undefined ? resolve(context.checkoutDir) : undefined
  const toolkitDir = context.toolkitDir !== undefined ? resolve(context.toolkitDir) : checkoutDir
  const canonicalBinDir = resolve(context.binDir)
  const canonicalDesktopOverrideTarget = resolve(context.desktopOverrideTarget)
  const { platform, dryRun } = context

  const doUninstallShims = context.deps?.uninstallCliShims ?? uninstallCliShims
  const doUninstallSkills = context.deps?.uninstallSkills ?? uninstallSkills
  const doRemoveContextGauge = context.deps?.removeContextGauge ?? removeContextGauge

  const canonicalConfigPath = resolve(join(configDir, "opencode.jsonc"))
  const canonicalAgentsPath = resolve(join(configDir, "AGENTS.md"))
  const canonicalReceiptPath = resolve(join(configDir, "instruction-install.json"))

  if (isProtectedUserPath(artifact.path, configDir)) {
    return {
      kind: artifact.kind,
      path: artifact.path,
      status: "refused",
      detail: `Refusing to remove protected user path: ${artifact.path}`,
    }
  }

  if (artifact.kind === "opencode-config") {
    return uninstallOwnedCanonicalFile({
      artifact,
      canonicalPath: canonicalConfigPath,
      configDir,
      dryRun,
      platform,
      hasOwnershipBanner: (content) => content.startsWith(GENERATED_HEADER),
      label: "opencode.jsonc",
    })
  }

  if (artifact.kind === "instructions") {
    return uninstallOwnedCanonicalFile({
      artifact,
      canonicalPath: canonicalAgentsPath,
      configDir,
      dryRun,
      platform,
      hasOwnershipBanner: hasInstructionsOwnershipBanner,
      label: "AGENTS.md",
    })
  }

  if (artifact.kind === "instruction-receipt") {
    return uninstallOwnedCanonicalFile({
      artifact,
      canonicalPath: canonicalReceiptPath,
      configDir,
      dryRun,
      platform,
      hasOwnershipBanner: (content) => {
        try {
          const parsed = JSON.parse(content) as Record<string, unknown>
          return (
            typeof parsed === "object" &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            typeof parsed.installedSHA256 === "string" &&
            parsed.installedSHA256.length > 0
          )
        } catch {
          return false
        }
      },
      label: "instruction receipt",
    })
  }

  if (artifact.kind === "cli-shim") {
    const shimId = resolveStrictShimId(artifact, context.extraShims)
    if (shimId === undefined) {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove CLI shim artifact at ${artifact.path}: missing or unknown shim id ${JSON.stringify(artifact.id)}.`,
      }
    }
    if (checkoutDir === undefined) {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Cannot uninstall CLI shim ${shimId} at ${artifact.path}: checkoutDir is unknown.`,
      }
    }

    const expectedPaths = canonicalShimPaths(shimId, canonicalBinDir, platform, context.extraShims)
    const matchedExpectedPath = expectedPaths.find((candidate) => sameHostPath(artifact.path, candidate, platform))
    if (matchedExpectedPath === undefined) {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId} at ${artifact.path}: path does not match canonical destination(s) ${expectedPaths.join(", ")}.`,
      }
    }
    const resolvedArtifactPath = matchedExpectedPath

    const protectedTarget = expectedPaths.find((target) => isProtectedUserPath(target, configDir))
    if (protectedTarget !== undefined) {
      return {
        kind: artifact.kind,
        path: protectedTarget,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId}: reconstructed destination ${protectedTarget} is a protected user path.`,
      }
    }

    const binDirStat = lstatSync(canonicalBinDir, { throwIfNoEntry: false })
    if (binDirStat !== undefined && (binDirStat.isSymbolicLink() || !binDirStat.isDirectory())) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId}: bin directory ${canonicalBinDir} is a symlink or not a regular directory.`,
      }
    }

    const expectedSha = parseExpectedSha256(artifact)
    if (expectedSha === undefined) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId} at ${resolvedArtifactPath}: sync-state.json is missing a valid 64-hex sha256 digest.`,
      }
    }

    const st = lstatSync(resolvedArtifactPath, { throwIfNoEntry: false })
    if (st === undefined) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "skipped",
        detail: `CLI shim ${shimId} at ${resolvedArtifactPath} is already absent.`,
      }
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId} at ${resolvedArtifactPath}: path is a symlink or not a regular file.`,
      }
    }

    let content: string
    let actualSha: string | null
    try {
      content = readSafeTextFile(resolvedArtifactPath, configDir)
      actualSha = sha256SafeFile(resolvedArtifactPath, configDir)
    } catch (error) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId} at ${resolvedArtifactPath}: could not read file (${error instanceof Error ? error.message : String(error)}).`,
      }
    }

    if (actualSha === null || actualSha.toLowerCase() !== expectedSha) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId} at ${resolvedArtifactPath}: file has been modified since oc-sync wrote it.`,
      }
    }

    if (!hasShimOwnershipMarker(content, shimId, basename(resolvedArtifactPath), context.legacyOwners?.shimMarkerPrefixes)) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Refusing to remove CLI shim ${shimId} at ${resolvedArtifactPath}: missing oc-sync shim ownership marker.`,
      }
    }

    if (dryRun) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "planned",
        detail: `Would remove managed CLI shim ${shimId} at ${resolvedArtifactPath}.`,
      }
    }

    try {
      if (expectedPaths.length > 1 && context.deps?.uninstallCliShims === undefined) {
        unlinkSync(resolvedArtifactPath)
        return {
          kind: artifact.kind,
          path: resolvedArtifactPath,
          status: "removed",
          detail: `Removed managed CLI shim file ${resolvedArtifactPath}.`,
        }
      }

      const res = doUninstallShims({
        checkoutDir,
        binDir: canonicalBinDir,
        ids: [shimId],
        platform,
        legacyMarkerPrefixes: context.legacyOwners?.shimMarkerPrefixes,
        extraShims: context.extraShims,
      })
      const entry = res.shims[0]
      if (entry === undefined || entry.status === "absent" || entry.status === "not-applicable") {
        return {
          kind: artifact.kind,
          path: resolvedArtifactPath,
          status: "skipped",
          detail: entry?.detail ?? `CLI shim ${shimId} is already absent.`,
        }
      }
      if (entry.status === "removed") {
        return {
          kind: artifact.kind,
          path: resolvedArtifactPath,
          status: "removed",
          detail: entry.detail,
        }
      }
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: entry.detail,
      }
    } catch (error) {
      return {
        kind: artifact.kind,
        path: resolvedArtifactPath,
        status: "refused",
        detail: `Failed to uninstall CLI shim ${shimId}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  if (artifact.kind === "skill") {
    if (typeof artifact.id !== "string") {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove skill artifact at ${artifact.path}: missing skill id in sync-state.json.`,
      }
    }

    let skillName: string
    try {
      skillName = validateSkillName(artifact.id)
    } catch (error) {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove skill artifact at ${artifact.path}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }

    const canonicalSkillPath = resolve(join(configDir, "skills", skillName))
    if (!sameHostPath(artifact.path, canonicalSkillPath, platform)) {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove skill ${skillName} at ${artifact.path}: path does not match canonical destination ${canonicalSkillPath}.`,
      }
    }

    if (isProtectedUserPath(canonicalSkillPath, configDir)) {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "refused",
        detail: `Refusing to remove skill ${skillName}: reconstructed destination ${canonicalSkillPath} is a protected user path.`,
      }
    }

    const skillsParent = join(configDir, "skills")
    const skillsParentStat = lstatSync(skillsParent, { throwIfNoEntry: false })
    if (skillsParentStat !== undefined && (skillsParentStat.isSymbolicLink() || !skillsParentStat.isDirectory())) {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "refused",
        detail: `Refusing to remove skill ${skillName}: ${skillsParent} is not a regular directory.`,
      }
    }

    if (checkoutDir === undefined) {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "refused",
        detail: `Cannot uninstall skill ${skillName} at ${canonicalSkillPath}: checkoutDir is unknown.`,
      }
    }

    const st = lstatSync(canonicalSkillPath, { throwIfNoEntry: false })
    if (st === undefined) {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "skipped",
        detail: `Skill ${skillName} at ${canonicalSkillPath} is already absent.`,
      }
    }

    const expectedSourceDir = resolve(join(toolkitDir!, "skills", skillName))
    const legacySourceDirs = resolveLegacySkillSourceDirs(context.legacyOwners, checkoutDir)
    if (st.isSymbolicLink()) {
      let rawTarget: string
      try {
        rawTarget = readlinkSync(canonicalSkillPath)
      } catch (error) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove skill ${skillName} at ${canonicalSkillPath}: unreadable symlink (${error instanceof Error ? error.message : String(error)}).`,
        }
      }
      const resolvedTarget = resolve(dirname(canonicalSkillPath), rawTarget)
      if (isProtectedUserPath(resolvedTarget, configDir)) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove skill ${skillName} at ${canonicalSkillPath}: symlink points to protected path ${resolvedTarget}.`,
        }
      }
      const matchesExpectedLexical =
        sameHostPath(resolvedTarget, expectedSourceDir, platform) || isInsideOrEqual(expectedSourceDir, resolvedTarget, platform)
      let matchesExpectedReal = matchesExpectedLexical
      if (existsSync(expectedSourceDir) && existsSync(resolvedTarget)) {
        try {
          matchesExpectedReal = isInsideOrEqual(realpathSync.native(expectedSourceDir), realpathSync.native(resolvedTarget), platform)
        } catch {
          matchesExpectedReal = false
        }
      }
      if (
        (!matchesExpectedLexical || !matchesExpectedReal) &&
        !matchesLegacySkillSource(resolvedTarget, skillName, legacySourceDirs, platform)
      ) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove skill ${skillName} at ${canonicalSkillPath}: symlink points to ${resolvedTarget} instead of ${expectedSourceDir}.`,
        }
      }
    } else if (st.isDirectory()) {
      if (!hasSkillOwnershipMarker(canonicalSkillPath, context.legacyOwners?.skillManagedBy)) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove copied skill ${skillName} at ${canonicalSkillPath}: missing valid ${MANAGED_SKILL_MARKER} ownership marker.`,
        }
      }
      const expectedSha = parseExpectedSha256(artifact)
      if (expectedSha === undefined) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove copied skill ${skillName} at ${canonicalSkillPath}: sync-state.json is missing a valid 64-hex sha256 digest.`,
        }
      }
      let actualSha: string
      try {
        actualSha = hashDirectory(canonicalSkillPath, { ignoreNames: SKILL_COPY_HASH_IGNORE })
      } catch (error) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove copied skill ${skillName} at ${canonicalSkillPath}: could not hash directory (${error instanceof Error ? error.message : String(error)}).`,
        }
      }
      if (actualSha.toLowerCase() !== expectedSha) {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "refused",
          detail: `Refusing to remove copied skill ${skillName} at ${canonicalSkillPath}: directory contents have been modified since oc-sync wrote them.`,
        }
      }
    } else {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "refused",
        detail: `Refusing to remove skill ${skillName} at ${canonicalSkillPath}: path is neither a symlink nor a directory.`,
      }
    }

    if (dryRun) {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "planned",
        detail: `Would remove managed skill ${skillName} at ${canonicalSkillPath}.`,
      }
    }

    try {
      const res = doUninstallSkills({
        checkoutDir,
        ...(toolkitDir !== undefined && toolkitDir !== checkoutDir ? { toolkitDir } : {}),
        configDir,
        skills: [skillName],
        platform,
        legacyManagedBy: context.legacyOwners?.skillManagedBy,
        legacySourceDirs,
      })
      const entry = res.skills[0]
      if (entry === undefined || entry.status === "absent") {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "skipped",
          detail: entry?.detail ?? `Skill ${skillName} is already absent.`,
        }
      }
      if (entry.status === "removed") {
        return {
          kind: artifact.kind,
          path: canonicalSkillPath,
          status: "removed",
          detail: entry.detail,
        }
      }
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "refused",
        detail: entry.detail,
      }
    } catch (error) {
      return {
        kind: artifact.kind,
        path: canonicalSkillPath,
        status: "refused",
        detail: `Failed to uninstall skill ${skillName}: ${error instanceof Error ? error.message : String(error)}`,
      }
    }
  }

  if (artifact.kind === "desktop-override") {
    if (artifact.id !== "context-gauge") {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove Desktop override artifact at ${artifact.path}: expected id "context-gauge", got ${JSON.stringify(artifact.id)}.`,
      }
    }

    if (!sameHostPath(artifact.path, canonicalDesktopOverrideTarget, platform)) {
      return {
        kind: artifact.kind,
        path: artifact.path,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${artifact.path}: path does not match canonical target ${canonicalDesktopOverrideTarget}.`,
      }
    }

    if (isProtectedUserPath(canonicalDesktopOverrideTarget, configDir)) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override: ${canonicalDesktopOverrideTarget} is a protected user path.`,
      }
    }

    const parentDir = dirname(canonicalDesktopOverrideTarget)
    const parentStat = lstatSync(parentDir, { throwIfNoEntry: false })
    if (parentStat !== undefined && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: parent directory ${parentDir} is a symlink or not a directory.`,
      }
    }

    const targetStat = lstatSync(canonicalDesktopOverrideTarget, { throwIfNoEntry: false })
    if (targetStat === undefined) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "skipped",
        detail: `Desktop override at ${canonicalDesktopOverrideTarget} is already absent.`,
      }
    }

    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: target is a symlink or not a regular directory.`,
      }
    }

    const legacyContextGaugeMarkers = context.legacyOwners?.contextGaugeMarkers
    if (!hasInstallMarker(canonicalDesktopOverrideTarget, { legacyMarkers: legacyContextGaugeMarkers })) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: missing context-gauge install marker.`,
      }
    }

    let currentDirSha: string
    try {
      currentDirSha = hashDirectory(canonicalDesktopOverrideTarget)
    } catch (error) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: could not verify directory tree (${error instanceof Error ? error.message : String(error)}).`,
      }
    }

    const expectedSha = parseExpectedSha256(artifact)
    if (expectedSha === undefined) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: sync-state.json is missing a valid sha256 digest.`,
      }
    }
    if (currentDirSha.toLowerCase() !== expectedSha) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: directory contents have been modified since oc-sync installed them.`,
      }
    }

    const workspaceSourceDir =
      checkoutDir !== undefined
        ? context.pluginPaths !== undefined && Object.hasOwn(context.pluginPaths, "context-gauge")
          ? join(pluginDir(checkoutDir, "context-gauge", undefined, extendPluginPaths(context.pluginPaths)), "gui")
          : join(pluginDir(toolkitDir!, "context-gauge"), "gui")
        : undefined
    const legacySourceDir =
      checkoutDir !== undefined ? join(checkoutDir, "plugins", "v2", "context-gauge", "gui") : undefined
    const sourceDir =
      workspaceSourceDir !== undefined && existsSync(workspaceSourceDir)
        ? workspaceSourceDir
        : legacySourceDir !== undefined && existsSync(legacySourceDir)
          ? legacySourceDir
          : workspaceSourceDir
    const hasCustomDiff = context.deps?.diffDesktopOverride !== undefined
    const hasSourceDir = sourceDir !== undefined && existsSync(sourceDir)

    if (hasCustomDiff || hasSourceDir) {
      let diff: Omit<ReturnType<typeof diffOverride>, "legacyMarker"> & { readonly legacyMarker?: boolean }
      try {
        diff = hasCustomDiff
          ? context.deps!.diffDesktopOverride!(sourceDir ?? "", canonicalDesktopOverrideTarget, {
              legacyMarkers: legacyContextGaugeMarkers,
            })
          : diffOverride(sourceDir!, canonicalDesktopOverrideTarget, {
              legacyMarkers: legacyContextGaugeMarkers,
            })
      } catch (error) {
        return {
          kind: artifact.kind,
          path: canonicalDesktopOverrideTarget,
          status: "refused",
          detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: failed to inspect override files (${error instanceof Error ? error.message : String(error)}).`,
        }
      }
      if (!diff.hasMarker) {
        return {
          kind: artifact.kind,
          path: canonicalDesktopOverrideTarget,
          status: "refused",
          detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: missing context-gauge install marker.`,
        }
      }
      if (diff.extra.length > 0) {
        return {
          kind: artifact.kind,
          path: canonicalDesktopOverrideTarget,
          status: "refused",
          detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: directory contains extra unmanaged file(s): ${diff.extra.join(", ")}.`,
        }
      }
      if (diff.changed.length > 0) {
        return {
          kind: artifact.kind,
          path: canonicalDesktopOverrideTarget,
          status: "refused",
          detail: `Refusing to remove Desktop override at ${canonicalDesktopOverrideTarget}: override file(s) have been modified: ${diff.changed.join(", ")}.`,
        }
      }
    }

    if (dryRun) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "planned",
        detail: `Would remove managed Desktop override at ${canonicalDesktopOverrideTarget}.`,
      }
    }

    try {
      const detail = doRemoveContextGauge({
        targetDir: canonicalDesktopOverrideTarget,
        ...(hasSourceDir ? { sourceDir } : {}),
        legacyMarkers: legacyContextGaugeMarkers,
        allowLegacyChanges: true,
      })
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "removed",
        detail,
      }
    } catch (error) {
      return {
        kind: artifact.kind,
        path: canonicalDesktopOverrideTarget,
        status: "refused",
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }

  if (artifact.kind === "scheduled-check") {
    const effectiveHomeDir = context.homeDir !== undefined ? resolve(context.homeDir) : homedir()
    const scheduleDeps: ScheduleDependencies = {
      ...(context.deps?.runScheduleCommand !== undefined ? { runCommand: context.deps.runScheduleCommand } : {}),
      ...(context.deps?.getUid !== undefined ? { getUid: context.deps.getUid } : {}),
    }

    let trackedGroup: ManagedArtifact[] = [artifact]
    try {
      const state = readSyncState(configDir)
      if (state !== null) {
        const fromState = state.managedArtifacts.filter((item) => item.kind === "scheduled-check")
        const alreadyIncluded = fromState.some(
          (item) => item.id === artifact.id && sameHostPath(item.path, artifact.path, platform),
        )
        if (fromState.length > 0) {
          trackedGroup = alreadyIncluded ? fromState : [artifact, ...fromState]
        }
      }
    } catch {
      // Keep the explicitly supplied artifact when sync-state.json cannot be read here.
    }

    const outcome = removeManagedScheduledChecks({
      configDir,
      homeDir: effectiveHomeDir,
      platform,
      dryRun,
      env: context.env,
      deps: scheduleDeps,
      trackedArtifacts: trackedGroup,
      updateSyncState: false,
      isProtectedPath: (targetPath) => isProtectedUserPath(targetPath, configDir),
      legacyMarkerPrefixes: context.legacyOwners?.scheduleMarkerPrefixes,
    })

    const matched =
      outcome.items.find(
        (item) =>
          (artifact.id !== undefined && item.id === artifact.id) || sameHostPath(item.path, artifact.path, platform),
      ) ?? outcome.items[0]

    if (matched !== undefined) {
      return {
        kind: matched.kind,
        path: matched.path,
        status: matched.status,
        detail: matched.detail,
      }
    }

    return {
      kind: artifact.kind,
      path: artifact.path,
      status: outcome.ok ? "skipped" : "refused",
      detail: outcome.ok
        ? `Scheduled check at ${artifact.path} is already absent.`
        : outcome.errors.length > 0
          ? outcome.errors.join("; ")
          : `Refusing to remove scheduled-check artifact at ${artifact.path}.`,
    }
  }

  return {
    kind: artifact.kind,
    path: artifact.path,
    status: "refused",
    detail: `Refusing to remove unrecognized artifact kind ${JSON.stringify(artifact.kind)} at ${artifact.path}.`,
  }
}

export function uninstallMachine(options: UninstallOptions): UninstallResult {
  const dryRun = options.dryRun === true
  const configDir = resolve(options.configDir)
  const statePath = syncStatePath(configDir)
  const handoffFile = syncHandoffPath(configDir)
  const actions: UninstallAction[] = []
  const errors: string[] = []

  const runUninstall = (handoffLock?: HandoffLockHandle): UninstallResult => {
    const handoffOpts = {
      ...(options.deps?.isPidAlive !== undefined ? { isPidAlive: options.deps.isPidAlive } : {}),
      ...(handoffLock !== undefined ? { lock: handoffLock } : {}),
    }

    const hasHandoffFile = lstatSync(handoffFile, { throwIfNoEntry: false }) !== undefined

    // Preflight sync-handoff.json BEFORE removing any managed artifact so an active live
    // worker or invalid/symlinked sync-handoff.json fails cleanly with zero mutations.
    if (hasHandoffFile) {
      const handoffPreflight = removeSyncHandoff(configDir, {
        ...handoffOpts,
        dryRun: true,
      })
      if (handoffPreflight.status === "refused") {
        actions.push(handoffPreflight)
        errors.push(handoffPreflight.detail)
        return {
          ok: false,
          exitCode: EXIT_ERROR,
          dryRun,
          actions,
          errors,
        }
      }
    }

    const state = readSyncState(configDir)

    if (state === null || state === undefined) {
      if (hasHandoffFile) {
        const handoffAction = removeSyncHandoff(configDir, {
          ...handoffOpts,
          dryRun,
        })
        actions.push(handoffAction)
        if (handoffAction.status === "refused") {
          errors.push(handoffAction.detail)
        }
      }
      actions.push({
        kind: "sync-state",
        path: statePath,
        status: "skipped",
        detail: `No sync-state.json found at ${statePath}; nothing managed to uninstall.`,
      })
      return {
        ok: errors.length === 0,
        exitCode: errors.length === 0 ? EXIT_OK : EXIT_ERROR,
        dryRun,
        actions,
        errors,
      }
    }

    const manifestMeta = inferManifestMeta(configDir)
    const checkoutDir = options.checkoutDir !== undefined ? resolve(options.checkoutDir) : manifestMeta.checkoutDir
    const toolkitDir =
      options.toolkitDir !== undefined
        ? resolve(options.toolkitDir)
        : checkoutDir !== undefined
          ? resolve(resolveToolkitDir(options.site, checkoutDir))
          : undefined
    const inferredHomeDir = options.homeDir !== undefined ? resolve(options.homeDir) : (manifestMeta.homeDir ?? homedir())
    const inferredPlatform: SupportedPlatform = manifestMeta.platform ?? resolveSupportedPlatform()

    const canonicalBinDir =
      options.binDir !== undefined ? resolve(options.binDir) : resolve(defaultBinDir(inferredHomeDir))
    const canonicalDesktopOverrideTarget = resolve(
      options.desktopOverrideTarget ?? defaultOverrideTarget(inferredPlatform, options.env ?? process.env, inferredHomeDir),
    )

    const effectiveLegacyOwners = options.legacyOwners ?? options.site?.legacyOwners
    const effectiveExtraShims = options.extraShims ?? options.site?.extraShims
    const context: RemoveArtifactContext = {
      configDir,
      ...(checkoutDir !== undefined ? { checkoutDir } : {}),
      ...(toolkitDir !== undefined && toolkitDir !== checkoutDir ? { toolkitDir } : {}),
      ...(options.site?.pluginPaths !== undefined ? { pluginPaths: options.site.pluginPaths } : {}),
      ...(effectiveExtraShims !== undefined ? { extraShims: effectiveExtraShims } : {}),
      homeDir: inferredHomeDir,
      binDir: canonicalBinDir,
      desktopOverrideTarget: canonicalDesktopOverrideTarget,
      platform: inferredPlatform,
      dryRun,
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(effectiveLegacyOwners !== undefined ? { legacyOwners: effectiveLegacyOwners } : {}),
      ...(options.deps !== undefined ? { deps: options.deps } : {}),
    }

    const reversed = [...state.managedArtifacts].reverse()
    const scheduledArtifacts = reversed.filter((artifact) => artifact.kind === "scheduled-check")
    const scheduleDeps: ScheduleDependencies = {
      ...(options.deps?.runScheduleCommand !== undefined ? { runCommand: options.deps.runScheduleCommand } : {}),
      ...(options.deps?.getUid !== undefined ? { getUid: options.deps.getUid } : {}),
    }
    let handledScheduledGroup = false

    for (const artifact of reversed) {
      if (artifact.kind === "scheduled-check") {
        if (handledScheduledGroup) continue
        handledScheduledGroup = true
        const outcome = removeManagedScheduledChecks({
          configDir,
          homeDir: inferredHomeDir,
          platform: inferredPlatform,
          dryRun,
          env: options.env,
          deps: scheduleDeps,
          trackedArtifacts: scheduledArtifacts,
          updateSyncState: false,
          isProtectedPath: (targetPath) => isProtectedUserPath(targetPath, configDir),
          legacyMarkerPrefixes: effectiveLegacyOwners?.scheduleMarkerPrefixes,
        })
        for (const item of outcome.items) {
          actions.push({
            kind: item.kind,
            path: item.path,
            status: item.status,
            detail: item.detail,
          })
        }
        if (!outcome.ok) {
          if (outcome.errors.length > 0) {
            errors.push(...outcome.errors)
          } else {
            for (const item of outcome.items) {
              if (item.status === "refused") errors.push(item.detail)
            }
          }
        }
        continue
      }
      const action = removeManagedArtifact(artifact, context)
      actions.push(action)
      if (action.status === "refused") {
        errors.push(action.detail)
      }
    }

    if (hasHandoffFile || lstatSync(handoffFile, { throwIfNoEntry: false }) !== undefined) {
      const handoffAction = removeSyncHandoff(configDir, {
        ...handoffOpts,
        dryRun,
      })
      actions.push(handoffAction)
      if (handoffAction.status === "refused") {
        errors.push(handoffAction.detail)
      }
    }

    if (errors.length === 0) {
      if (dryRun) {
        actions.push({
          kind: "sync-state",
          path: statePath,
          status: "planned",
          detail: `Would remove ${statePath}.`,
        })
      } else if (existsSync(statePath)) {
        try {
          unlinkSync(statePath)
          actions.push({
            kind: "sync-state",
            path: statePath,
            status: "removed",
            detail: `Removed ${statePath}.`,
          })
        } catch (error) {
          const detail = `Failed to remove ${statePath}: ${error instanceof Error ? error.message : String(error)}`
          actions.push({ kind: "sync-state", path: statePath, status: "refused", detail })
          errors.push(detail)
        }
      } else {
        actions.push({
          kind: "sync-state",
          path: statePath,
          status: "skipped",
          detail: `${statePath} is already absent.`,
        })
      }
    } else {
      actions.push({
        kind: "sync-state",
        path: statePath,
        status: "skipped",
        detail: `Preserved ${statePath} because ${errors.length} artifact(s) could not be removed cleanly.`,
      })
    }

    return {
      ok: errors.length === 0,
      exitCode: errors.length === 0 ? EXIT_OK : EXIT_ERROR,
      dryRun,
      actions,
      errors,
    }
  }

  // Dry-run remains strictly read-only; if configDir does not exist yet, avoid creating it just to lock.
  if (dryRun || lstatSync(configDir, { throwIfNoEntry: false }) === undefined) {
    return runUninstall(undefined)
  }

  // Hold `.sync-handoff.lock` across preflight, managed artifact removal, and final handoff/state
  // cleanup so a concurrent scheduler cannot create a new handoff while artifacts are being removed.
  try {
    return withHandoffLock(
      configDir,
      { checkPid: options.deps?.isPidAlive, retryMs: 300 },
      (lock) => runUninstall(lock),
    )
  } catch (error) {
    const detail = `Refusing to uninstall while handoff lock is unavailable: ${redactDiagnosticText(error instanceof Error ? error.message : String(error))}`
    actions.push({
      kind: "sync-handoff",
      path: handoffFile,
      status: "refused",
      detail,
    })
    errors.push(detail)
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      dryRun,
      actions,
      errors,
    }
  }
}
