// Fast cross-platform health diagnostics for oc-sync doctor.
// Verifies host/pin compatibility, config drift, secret/binary presence (never reading
// secret contents), site patches, native helpers, CLI shims, skills, Desktop overrides,
// sync-state freshness, direct-HTTP live service health (including expected plugin set),
// redacted log tail since boot, and isolated non-secret --smoke verification.

import { spawnSync } from "node:child_process"
import { existsSync, lstatSync } from "node:fs"
import { join, resolve } from "node:path"
import { defaultOverrideTarget, diffOverride, type InstallMarkerOptions } from "@opencode-kit/context-gauge/installer"
import {
  detectHost as defaultDetectHost,
  evaluateCompatibility,
  loadCompatManifest as defaultLoadCompatManifest,
  type HostInfo,
} from "@opencode-kit/core/compat"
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
import { checkCliShims, defaultBinDir, isBinDirOnPath } from "./cli-shims.ts"
import { readPluginEntries } from "./config-layout.ts"
import {
  agentsInstructionsPath,
  buildSyncInstructions,
  instructionReceiptMatches,
  instructionReceiptPath,
  readInstructionReceipt,
} from "./instructions.ts"
import { checkNativeHelpers } from "./native-helpers.ts"
import { inspectSyncHandoff } from "./handoff.ts"
import { getScheduleStatus, type ScheduleDependencies, type ScheduleStatusResult } from "./schedule.ts"
import { checkSkills } from "./skills.ts"
import {
  detectPreserveSymlinks,
  verifyWorkspaceLinks as defaultVerifyWorkspaceLinks,
  type WorkspaceLinksVerification,
} from "./workspace-links.ts"
import {
  resolveNativeOpencodeBinary,
  resolveShimNodePath,
  validateRequiredCliShimIds,
  validateRequiredHelperIds,
  verifyIsolatedModelLoad,
} from "./apply.ts"
import { EXIT_ERROR, EXIT_OK, migrateMachineManifest } from "./migrations.ts"
import {
  createHostProbes,
  probeLiveService,
  readOpencodeLogTail,
  redactDiagnosticText,
  type LiveServiceStatus,
  type ProbeLiveServiceOptions,
} from "./probes.ts"
import {
  machineManifestPath,
  readSafeTextFile,
  readSyncState,
  sameHostPath,
  sha256SafeFile,
  sha256Text,
  type SyncState,
} from "./state.ts"
import {
  parseSitePluginLocation,
  patchesOf,
  resolveLegacySkillSourceDirs,
  resolveSitePluginPaths,
  resolveToolkitDir,
  type PatchCheckResult,
  type SyncSite,
} from "./site.ts"

export type DoctorCheckStatus = "pass" | "warn" | "fail" | "skip"

export type DoctorCheck = {
  readonly id: string
  readonly status: DoctorCheckStatus
  readonly detail: string
  readonly hint?: string
}

export type DoctorDependencies = {
  readonly detectHost?: typeof defaultDetectHost
  readonly loadCompatManifest?: typeof defaultLoadCompatManifest
  readonly verifyWorkspaceLinks?: (checkoutDir: string) => WorkspaceLinksVerification
  readonly checkPatches?: (root: string) => PatchCheckResult
  readonly checkHelpers?: typeof checkNativeHelpers
  readonly checkShims?: typeof checkCliShims
  readonly checkSkills?: typeof checkSkills
  readonly checkSchedule?: (options: {
    readonly checkoutDir: string
    readonly configDir: string
    readonly homeDir: string
    readonly platform: "darwin" | "linux" | "win32"
    readonly env?: NodeJS.ProcessEnv
    readonly deps?: ScheduleDependencies
    readonly legacyMarkerPrefixes?: readonly string[]
  }) => ScheduleStatusResult
  readonly runScheduleCommand?: ScheduleDependencies["runCommand"]
  readonly diffDesktopOverride?: (
    sourceDir: string,
    targetDir: string,
    options?: InstallMarkerOptions,
  ) => Omit<ReturnType<typeof diffOverride>, "legacyMarker"> & { readonly legacyMarker?: boolean }
  readonly probeService?: (options: ProbeLiveServiceOptions) => Promise<LiveServiceStatus>
  readonly readLogTail?: typeof readOpencodeLogTail
  readonly runGit?: (
    args: readonly string[],
    cwd: string,
  ) => { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  readonly smokeCheck?: (options: {
    configDir: string
    opencodeBin: string
  }) => Promise<{ readonly ok: boolean; readonly detail: string }> | { readonly ok: boolean; readonly detail: string }
  readonly isPidAlive?: (pid: number) => boolean
}

export type DoctorOptions = {
  readonly site: SyncSite
  readonly checkoutDir: string
  readonly configDir: string
  readonly binDir?: string
  readonly smoke?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly execArgv?: readonly string[]
  readonly probes?: CompileProbes
  readonly deps?: DoctorDependencies
}

export type DoctorResult = {
  readonly ok: boolean
  readonly status: "ok" | "warn" | "fail"
  readonly exitCode: 0 | 1
  readonly checks: readonly DoctorCheck[]
  readonly summary: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultRunGit(
  args: readonly string[],
  cwd: string,
): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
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

function normalizePluginToken(raw: string): string {
  const trimmed = raw.trim().replace(/[\\/]+$/, "")
  if (trimmed.length === 0) return ""
  let segment = trimmed
  if (trimmed.includes("/") || trimmed.includes("\\")) {
    const parts = trimmed.split(/[\\/]/).filter((part) => part.length > 0)
    segment = parts[parts.length - 1] ?? trimmed
  }
  try {
    segment = decodeURIComponent(segment)
  } catch {
    // Keep raw segment if not valid URI encoding.
  }
  const lower = segment.toLowerCase()
  return lower.startsWith("local.") ? lower.slice("local.".length) : lower
}

function extractExpectedPluginNames(
  compiled: CompiledMachine,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const { spec } of readPluginEntries(compiled.config)) {
    const parsed = parseSitePluginLocation(spec, pluginPaths, fallbackPluginPaths)
    const name = parsed !== null ? parsed.pluginId.toLowerCase() : normalizePluginToken(spec)
    if (name.length > 0 && !seen.has(name)) {
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

function compiledExpectsWorkspaceLayout(
  compiled: CompiledMachine | null,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): boolean {
  if (compiled === null) return false
  return readPluginEntries(compiled.config).some(
    ({ spec }) => parseSitePluginLocation(spec, pluginPaths, fallbackPluginPaths)?.layout === "workspace",
  )
}

function inspectLoadedPlugins(
  plugins: readonly unknown[],
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): {
  readonly loadedIds: Set<string>
  readonly errored: readonly string[]
  readonly staleLegacySources: readonly string[]
} {
  const loadedIds = new Set<string>()
  const errored: string[] = []
  const staleLegacySources: string[] = []
  const seenLegacy = new Set<string>()

  const recordLegacyIfPresent = (candidate: unknown): void => {
    if (typeof candidate !== "string" || candidate.trim().length === 0) return
    if (
      parseSitePluginLocation(candidate, pluginPaths, fallbackPluginPaths)?.layout === "legacy" &&
      !seenLegacy.has(candidate)
    ) {
      seenLegacy.add(candidate)
      staleLegacySources.push(candidate)
    }
  }

  for (const item of plugins) {
    if (typeof item === "string") {
      recordLegacyIfPresent(item)
      const parsed = parseSitePluginLocation(item, pluginPaths, fallbackPluginPaths)
      const normalized = parsed !== null ? parsed.pluginId.toLowerCase() : normalizePluginToken(item)
      if (normalized.length > 0) loadedIds.add(normalized)
      continue
    }
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue
    const record = item as Record<string, unknown>
    for (const key of ["specifier", "path", "source", "url", "entrypoint", "location"]) {
      recordLegacyIfPresent(record[key])
    }
    const rawId =
      typeof record.id === "string"
        ? record.id
        : typeof record.name === "string"
          ? record.name
          : typeof record.specifier === "string"
            ? record.specifier
            : ""
    const parsed = parseSitePluginLocation(rawId, pluginPaths, fallbackPluginPaths)
    const normalized = parsed !== null ? parsed.pluginId.toLowerCase() : normalizePluginToken(rawId)
    const state =
      typeof record.state === "object" && record.state !== null && !Array.isArray(record.state)
        ? (record.state as Record<string, unknown>)
        : undefined
    const status = typeof state?.status === "string" ? state.status.toLowerCase() : undefined
    if (status === "error" || status === "failed") {
      errored.push(rawId || normalized || "unknown-plugin")
      continue
    }
    if (normalized.length > 0) {
      loadedIds.add(normalized)
    }
  }
  return { loadedIds, errored, staleLegacySources }
}

function isExpectedPluginLoaded(expectedName: string, loadedIds: ReadonlySet<string>, site: SyncSite): boolean {
  if (loadedIds.has(expectedName)) return true
  return site.accounts?.loadedPluginIDs?.(expectedName).some((id) => loadedIds.has(id)) === true
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorResult> {
  const { site } = options
  const patches = patchesOf(site)
  const checkoutDir = resolve(options.checkoutDir)
  const toolkitDir = resolve(resolveToolkitDir(site, checkoutDir))
  const configDir = resolve(options.configDir)
  const hasSplitToolkit = !sameHostPath(toolkitDir, checkoutDir)
  const checks: DoctorCheck[] = []

  const runDetectHost = options.deps?.detectHost ?? defaultDetectHost
  const runLoadCompat = options.deps?.loadCompatManifest ?? defaultLoadCompatManifest
  const runVerifyWorkspaceLinks = options.deps?.verifyWorkspaceLinks ?? defaultVerifyWorkspaceLinks
  const runCheckPatches = options.deps?.checkPatches ?? patches.check
  const runCheckHelpers = options.deps?.checkHelpers ?? checkNativeHelpers
  const runCheckShims = options.deps?.checkShims ?? checkCliShims
  const runCheckSkills = options.deps?.checkSkills ?? checkSkills
  const runCheckSchedule = options.deps?.checkSchedule ?? getScheduleStatus
  const runDiffOverride = options.deps?.diffDesktopOverride ?? diffOverride
  const runProbeService = options.deps?.probeService ?? probeLiveService
  const runReadLogTail = options.deps?.readLogTail ?? readOpencodeLogTail
  const runGit = options.deps?.runGit ?? defaultRunGit

  // 1. Host / pin compatibility
  let detectedHostInfo: HostInfo | null = null
  try {
    const compatManifest = runLoadCompat(checkoutDir)
    detectedHostInfo = runDetectHost({
      root: checkoutDir,
      manifest: compatManifest,
      ...(site.compatNestedParents !== undefined ? { nestedParents: site.compatNestedParents } : {}),
    })
    const evaluated = evaluateCompatibility(compatManifest, detectedHostInfo)
    if (evaluated.status === "ok") {
      const version =
        detectedHostInfo.binary.status === "found"
          ? detectedHostInfo.binary.version
          : compatManifest.pinnedVersion
      checks.push({
        id: "host-compat",
        status: "pass",
        detail: `Host OpenCode ${version} and packages match opencode-compat.json (effect ${compatManifest.effectAbi}).`,
      })
    } else if (evaluated.status === "warn") {
      checks.push({
        id: "host-compat",
        status: "warn",
        detail: evaluated.warnings.map((w) => w.message).join("; "),
        hint: "Run `npm run opencode:bump` when ready to certify this OpenCode release.",
      })
    } else {
      checks.push({
        id: "host-compat",
        status: "fail",
        detail: evaluated.errors.map((e) => e.message).join("; "),
        hint: "Run `npm run compat:check` to inspect host and dependency pin mismatches.",
      })
    }
  } catch (error) {
    checks.push({
      id: "host-compat",
      status: "fail",
      detail: `Failed to evaluate host compatibility: ${messageOf(error)}`,
      hint: "Verify opencode-compat.json exists and is readable in the checkout.",
    })
  }

  // 1b. Workspace symlink integrity & Node --preserve-symlinks guard
  const workspaceLinks = runVerifyWorkspaceLinks(checkoutDir)
  if (!workspaceLinks.configuredWorkspaces) {
    checks.push({
      id: "workspace-links",
      status: "skip",
      detail: "Checkout package.json does not declare npm workspaces.",
    })
  } else if (workspaceLinks.ok) {
    checks.push({
      id: "workspace-links",
      status: "pass",
      detail: `All ${workspaceLinks.expectedCount} workspace symlink(s) resolve inside ${checkoutDir}.`,
    })
  } else {
    const sample = workspaceLinks.issues
      .slice(0, 4)
      .map((issue) => `${issue.name} (${issue.status})`)
      .join(", ")
    const more = workspaceLinks.issues.length > 4 ? ` (+${workspaceLinks.issues.length - 4} more)` : ""
    checks.push({
      id: "workspace-links",
      status: "fail",
      detail: `Invalid or missing workspace symlink(s): ${sample}${more}.`,
      hint: "Run `npm install --ignore-scripts` or `oc-sync apply` in the checkout to repair workspace links.",
    })
  }

  const preserveSymlinks = detectPreserveSymlinks({
    env: options.env,
    execArgv: options.execArgv,
  })
  if (preserveSymlinks.active) {
    checks.push({
      id: "node-preserve-symlinks",
      status: "fail",
      detail: `Node --preserve-symlinks is active (${preserveSymlinks.sources.join(", ")}); Node 24 TypeScript type-stripping fails through workspace symlinks when this flag is set.`,
      hint: "Remove --preserve-symlinks / --preserve-symlinks-main from NODE_OPTIONS and launch arguments.",
    })
  } else {
    checks.push({
      id: "node-preserve-symlinks",
      status: "pass",
      detail: "Node --preserve-symlinks is not active.",
    })
  }

  // Read sync-state.json early for drift comparison
  let syncState: SyncState | null = null
  let syncStateError: string | null = null
  try {
    syncState = readSyncState(configDir)
  } catch (error) {
    syncStateError = messageOf(error)
  }

  // 2. machine.json & live opencode.jsonc compilation + drift detection
  const manifestPath = machineManifestPath(configDir)
  const liveConfigPath = join(configDir, "opencode.jsonc")
  let manifest: MachineManifest | null = null
  let compiled: CompiledMachine | null = null
  let activeProbes: CompileProbes | null = null

  if (lstatSync(manifestPath, { throwIfNoEntry: false }) === undefined) {
    checks.push({
      id: "config-drift",
      status: "fail",
      detail: `Machine manifest not found at ${manifestPath}.`,
      hint: "Run `oc-sync init` or `oc-sync init --from-existing`.",
    })
  } else {
    try {
      const manifestText = readSafeTextFile(manifestPath, configDir)
      let raw: unknown
      try {
        raw = parseJsonc(manifestText)
      } catch {
        throw new Error(`Failed to parse ${manifestPath}: invalid JSON/JSONC syntax.`)
      }
      const migration = migrateMachineManifest(raw, {
        site,
        previousKnownPacks: syncState?.knownPacks,
      })
      if (migration.status === "migration-required") {
        checks.push({
          id: "config-drift",
          status: "fail",
          detail: `machine.json requires migration: ${migration.reasons.join("; ")}`,
          hint: migration.guidance.join(" "),
        })
      } else {
        manifest = migration.manifest
        activeProbes = options.probes ?? createHostProbes({ platform: manifest.platform })
        compiled = compileMachineConfig(manifest, activeProbes, site)

        const compiledHash = sha256Text(compiled.renderedJsonc)
        const liveHash = sha256SafeFile(liveConfigPath, configDir)
        if (liveHash === null) {
          checks.push({
            id: "config-drift",
            status: "fail",
            detail: `Compiled config not found at ${liveConfigPath}.`,
            hint: "Run `oc-sync apply` to write opencode.jsonc.",
          })
        } else if (liveHash !== compiledHash) {
          const matchesLastSync =
            syncState !== null && syncState.hashes.compiledConfig === liveHash
          checks.push({
            id: "config-drift",
            status: "fail",
            detail: matchesLastSync
              ? `Live ${liveConfigPath} is stale compared to current checkout/machine.json (live ${liveHash.slice(0, 12)} vs compiled ${compiledHash.slice(0, 12)}).`
              : `External drift detected in ${liveConfigPath} (live ${liveHash.slice(0, 12)} vs compiled ${compiledHash.slice(0, 12)}).`,
            hint: "Run `oc-sync apply --dry-run` to inspect changes or `oc-sync apply` to reconcile.",
          })
        } else if (
          syncState !== null &&
          syncState.hashes.compiledConfig !== null &&
          syncState.hashes.compiledConfig !== liveHash
        ) {
          checks.push({
            id: "config-drift",
            status: "warn",
            detail: `Live ${liveConfigPath} matches compiled output, but sync-state.json records an older hash.`,
            hint: "Run `oc-sync apply` to refresh sync-state.json.",
          })
        } else {
          checks.push({
            id: "config-drift",
            status: "pass",
            detail: `Live opencode.jsonc matches compiled configuration (${compiledHash.slice(0, 12)}).`,
          })
        }
      }
    } catch (error) {
      const detail =
        error instanceof CompileError
          ? error.problems.join("; ")
          : `Failed to verify machine.json / opencode.jsonc: ${redactDiagnosticText(messageOf(error))}`
      checks.push({
        id: "config-drift",
        status: "fail",
        detail,
        hint: "Fix machine.json or install missing prerequisites, then re-run `oc-sync doctor`.",
      })
    }
  }

  // 3. Secrets & required binaries presence (existence & size > 0 ONLY — never read secret contents!)
  if (compiled === null || activeProbes === null) {
    checks.push({
      id: "secrets-binaries",
      status: "skip",
      detail: "Skipped secrets/binaries check because machine.json did not compile.",
    })
  } else {
    const missingSecrets = compiled.requiredSecrets.filter((s) => !activeProbes!.hasSecret(s.path))
    const missingBinaries = compiled.requiredBinaries.filter((b) => !activeProbes!.hasBinary(b.path))
    if (missingSecrets.length === 0 && missingBinaries.length === 0) {
      checks.push({
        id: "secrets-binaries",
        status: "pass",
        detail: `Verified ${compiled.requiredSecrets.length} secret file(s) and ${compiled.requiredBinaries.length} binary requirement(s).`,
      })
    } else {
      const parts: string[] = []
      if (missingSecrets.length > 0) {
        parts.push(`missing/empty secret(s): ${missingSecrets.map((s) => s.path).join(", ")}`)
      }
      if (missingBinaries.length > 0) {
        parts.push(`missing binary(ies): ${missingBinaries.map((b) => `${b.name} (${b.path})`).join(", ")}`)
      }
      checks.push({
        id: "secrets-binaries",
        status: "fail",
        detail: parts.join("; "),
        hint: "Create missing secret files or install missing binaries, or disable the packs that require them.",
      })
    }
  }

  // 4. Site patch integrity
  if (compiled === null) {
    checks.push({
      id: patches.id,
      status: "skip",
      detail: `Skipped ${patches.label} patch check because machine.json did not compile.`,
    })
  } else if (!compiled.requiredPatches) {
    checks.push({
      id: patches.id,
      status: "skip",
      detail: `No active pack requires ${patches.label} patches.`,
    })
  } else {
    try {
      const patchResult = runCheckPatches(checkoutDir)
      if (patchResult.ok) {
        checks.push({
          id: patches.id,
          status: "pass",
          detail: `All ${patchResult.descriptors.length} ${patches.label} patch(es) verified (${patchResult.bundleDigest.slice(0, 12)}).`,
        })
      } else {
        checks.push({
          id: patches.id,
          status: "fail",
          detail: patchResult.errors.join("; ") || patchResult.summary,
          hint: `Run \`oc-sync apply\` (or \`npm run ${patches.applyScript}\`) to re-apply patches.`,
        })
      }
    } catch (error) {
      checks.push({
        id: patches.id,
        status: "fail",
        detail: `Patch check threw an error: ${messageOf(error)}`,
        hint: `Run \`npm run ${patches.checkScript}\` to diagnose.`,
      })
    }
  }

  // 5a. Native helpers
  if (compiled === null || manifest === null) {
    checks.push({
      id: "native-helpers",
      status: "skip",
      detail: "Skipped native helpers check because machine.json did not compile.",
    })
  } else {
    try {
      const helperIds = validateRequiredHelperIds(compiled.requiredHelpers)
      if (helperIds.length === 0) {
        checks.push({
          id: "native-helpers",
          status: "skip",
          detail: "No native helpers required on this host.",
        })
      } else {
        const res = await runCheckHelpers({
          checkoutDir,
          ...(hasSplitToolkit ? { toolkitDir } : {}),
          ...(site.pageNotifier !== undefined ? { pageNotifier: site.pageNotifier } : {}),
          platform: manifest.platform,
          arch: manifest.arch,
          surface: manifest.surface,
          ids: helperIds,
        })
        if (res.ok) {
          checks.push({
            id: "native-helpers",
            status: "pass",
            detail: `All ${helperIds.length} required native helper(s) verified.`,
          })
        } else {
          const bad = res.helpers
            .filter((h) => h.status !== "up-to-date" && h.status !== "not-applicable")
            .map((h) => `${h.id} (${h.status}): ${h.detail}`)
          checks.push({
            id: "native-helpers",
            status: "fail",
            detail: bad.join("; "),
            hint: "Run `oc-sync apply` (or `npm run helpers:build`) to rebuild native helpers.",
          })
        }
      }
    } catch (error) {
      checks.push({
        id: "native-helpers",
        status: "fail",
        detail: `Native helpers check failed: ${messageOf(error)}`,
      })
    }
  }

  // 5b. CLI shims
  if (compiled === null || manifest === null || activeProbes === null) {
    checks.push({
      id: "cli-shims",
      status: "skip",
      detail: "Skipped CLI shims check because machine.json did not compile.",
    })
  } else {
    const targetBinDir = options.binDir !== undefined ? resolve(options.binDir) : defaultBinDir(manifest.homeDir)
    try {
      const shimIds = validateRequiredCliShimIds([...compiled.requiredCliShims, "oc-sync"], site.extraShims)
      const res = runCheckShims({
        stockLauncher: site.stockLauncher,
        legacyMarkerPrefixes: site.legacyOwners?.shimMarkerPrefixes,
        extraShims: site.extraShims,
        checkoutDir,
        binDir: targetBinDir,
        ids: shimIds,
        platform: manifest.platform,
        nodePath: resolveShimNodePath(manifest, activeProbes),
      })
      if (res.ok) {
        checks.push({
          id: "cli-shims",
          status: "pass",
          detail: `All ${shimIds.length} required CLI shim(s) up to date in ${targetBinDir}.`,
        })
      } else {
        const bad = res.shims
          .filter((s) => s.status !== "up-to-date" && s.status !== "not-applicable")
          .map((s) => `${s.id} (${s.status}): ${s.detail}`)
        checks.push({
          id: "cli-shims",
          status: "fail",
          detail: bad.join("; "),
          hint: "Run `oc-sync apply` to reconcile CLI shims.",
        })
      }

      // 5b-ii. Check that installed CLI shims directory is on PATH (especially ~/.local/bin on Windows).
      const hasInstalledShims = res.shims.some((s) => s.status === "up-to-date")
      const explicitEnvHasPath =
        options.env !== undefined &&
        Object.keys(options.env).some((key) => key.toLowerCase() === "path")
      const shouldCheckPath =
        hasInstalledShims &&
        (explicitEnvHasPath || (options.env === undefined && options.binDir === undefined && manifest.platform === process.platform))
      if (shouldCheckPath) {
        const pathCheck = isBinDirOnPath(targetBinDir, {
          env: options.env ?? process.env,
          platform: manifest.platform,
        })
        if (pathCheck.onPath) {
          checks.push({
            id: "cli-shims-path",
            status: "pass",
            detail: `CLI shim directory ${targetBinDir} is on PATH.`,
          })
        } else {
          checks.push({
            id: "cli-shims-path",
            status: "warn",
            detail: `CLI shim directory ${targetBinDir} is not on PATH; installed shims (including \`oc-sync\`) may not be found by name.`,
            hint: pathCheck.hint,
          })
        }
      }
    } catch (error) {
      checks.push({
        id: "cli-shims",
        status: "fail",
        detail: `CLI shims check failed: ${messageOf(error)}`,
      })
    }
  }

  // 5c. Skills
  if (compiled === null || manifest === null) {
    checks.push({
      id: "skills",
      status: "skip",
      detail: "Skipped skills check because machine.json did not compile.",
    })
  } else if (compiled.requiredSkills.length === 0) {
    checks.push({
      id: "skills",
      status: "skip",
      detail: "No skills required by active packs.",
    })
  } else {
    try {
      const res = runCheckSkills({
        checkoutDir,
        ...(toolkitDir !== checkoutDir ? { toolkitDir } : {}),
        configDir,
        skills: compiled.requiredSkills.map((s) => s.id),
        platform: manifest.platform,
        legacyManagedBy: site.legacyOwners?.skillManagedBy,
        legacySourceDirs: resolveLegacySkillSourceDirs(site.legacyOwners, checkoutDir),
      })
      if (res.ok) {
        checks.push({
          id: "skills",
          status: "pass",
          detail: `All ${compiled.requiredSkills.length} required skill(s) verified.`,
        })
      } else {
        const bad = res.skills
          .filter((s) => s.status !== "up-to-date")
          .map((s) => `${s.name} (${s.status}): ${s.detail}`)
        checks.push({
          id: "skills",
          status: "fail",
          detail: bad.join("; "),
          hint: "Run `oc-sync apply` to reconcile skills.",
        })
      }
    } catch (error) {
      checks.push({
        id: "skills",
        status: "fail",
        detail: `Skills check failed: ${messageOf(error)}`,
      })
    }
  }

  // 5d. Desktop context-gauge override
  if (compiled === null || manifest === null) {
    checks.push({
      id: "desktop-overrides",
      status: "skip",
      detail: "Skipped Desktop overrides check because machine.json did not compile.",
    })
  } else if (!compiled.requiredDesktopOverrides.includes("context-gauge")) {
    checks.push({
      id: "desktop-overrides",
      status: "skip",
      detail: "No Desktop overrides required by active packs.",
    })
  } else {
    try {
      const sourceDir =
        site.pluginPaths !== undefined && Object.hasOwn(site.pluginPaths, "context-gauge")
          ? join(pluginDir(checkoutDir, "context-gauge", undefined, extendPluginPaths(site.pluginPaths)), "gui")
          : join(pluginDir(toolkitDir, "context-gauge"), "gui")
      const targetDir = defaultOverrideTarget(manifest.platform, options.env ?? process.env, manifest.homeDir)
      const diff = runDiffOverride(sourceDir, targetDir, {
        legacyMarkers: site.legacyOwners?.contextGaugeMarkers,
      })
      if (diff.installed) {
        checks.push({
          id: "desktop-overrides",
          status: "pass",
          detail: `Desktop context-gauge override matches source at ${targetDir}.`,
        })
      } else {
        const reasons = [
          !diff.hasMarker
            ? "missing marker"
            : diff.legacyMarker
              ? "legacy marker (needs refresh)"
              : undefined,
          diff.missing.length > 0 ? `missing: ${diff.missing.join(", ")}` : undefined,
          diff.changed.length > 0 ? `changed: ${diff.changed.join(", ")}` : undefined,
          diff.extra.length > 0 ? `extra: ${diff.extra.join(", ")}` : undefined,
        ].filter((part): part is string => part !== undefined)
        checks.push({
          id: "desktop-overrides",
          status: "fail",
          detail: `Desktop context-gauge override at ${targetDir} is out of date (${reasons.join("; ")}).`,
          hint: "Run `oc-sync apply` to update the Desktop override.",
        })
      }
    } catch (error) {
      checks.push({
        id: "desktop-overrides",
        status: "fail",
        detail: `Desktop overrides check failed: ${messageOf(error)}`,
      })
    }
  }

  // 5e. Generated instructions (AGENTS.md) and their receipt
  if (compiled === null) {
    checks.push({
      id: "instructions",
      status: "skip",
      detail: "Skipped AGENTS.md check because machine.json did not compile.",
    })
  } else {
    try {
      const build = buildSyncInstructions({
        site,
        compiledMachine: compiled,
        configDir,
        checkoutDir,
      })
      const agentsPath = agentsInstructionsPath(configDir)
      const receiptPath = instructionReceiptPath(configDir)
      const expected = build.installedSHA256
      const live = sha256SafeFile(agentsPath, configDir)
      const receipt = readInstructionReceipt(configDir)
      const receiptMatches = instructionReceiptMatches(receipt, build, configDir)
      const liveReceiptSha = sha256SafeFile(receiptPath, configDir)
      const instructionsArtifact = syncState?.managedArtifacts.find((artifact) => artifact.kind === "instructions")
      const receiptArtifact = syncState?.managedArtifacts.find((artifact) => artifact.kind === "instruction-receipt")
      const tracksInstructions =
        syncState === null ||
        (syncState.hashes.instructions === expected &&
          instructionsArtifact !== undefined &&
          instructionsArtifact.sha256 === expected &&
          receiptArtifact !== undefined &&
          (liveReceiptSha === null || receiptArtifact.sha256 === liveReceiptSha))
      const outdated = [
        ...(!tracksInstructions ? ["sync-state.json"] : []),
        ...(!receiptMatches ? ["instruction-install.json"] : []),
      ]
      if (live !== expected) {
        checks.push({
          id: "instructions",
          status: "fail",
          detail:
            live === null
              ? `Generated instructions not found at ${agentsPath}.`
              : `${agentsPath} does not match its sources (live ${live.slice(0, 12)} vs built ${expected.slice(0, 12)}).`,
          hint: "Run `oc-sync apply` (or `npm run instructions:install`) to rebuild AGENTS.md.",
        })
      } else {
        const warnings: string[] = []
        const hints: string[] = []
        if (outdated.length > 0) {
          warnings.push(`AGENTS.md matches its sources, but ${outdated.join(" and ")} does not record it.`)
          hints.push("Run `oc-sync apply` to refresh the record.")
        }
        if (build.legacyMode) {
          warnings.push(
            `AGENTS.md is compiled in transitional legacy mode from ${build.machineSource} (synthesized machine and MCP inventory is suppressed).`,
          )
          hints.push(
            `Migrate local host facts to ${join(configDir, "machine-local.md")} and run \`oc-sync apply\`.`,
          )
        }
        if (build.inactiveLegacySource !== null) {
          warnings.push(
            `Legacy ${build.inactiveLegacySource} is inactive because ${build.machineSource ?? "modular Layer 4"} takes precedence.`,
          )
          hints.push(
            `Archive or remove ${build.inactiveLegacySource} once no longer needed (it is not overwritten or deleted automatically).`,
          )
        }
        if (warnings.length > 0) {
          checks.push({
            id: "instructions",
            status: "warn",
            detail: warnings.join(" "),
            hint: hints.join(" "),
          })
        } else {
          const sourceSummary =
            build.machineSource !== null
              ? `${build.sources.length} shared rule source(s), ${compiled.activePacks.length} active pack(s), and ${build.machineSource}`
              : `${build.sources.length} shared rule source(s) and ${compiled.activePacks.length} active pack(s) (no local notes)`
          checks.push({
            id: "instructions",
            status: "pass",
            detail: `AGENTS.md matches ${sourceSummary} (${expected.slice(0, 12)}).`,
          })
        }
      }
    } catch (error) {
      checks.push({
        id: "instructions",
        status: "fail",
        detail: `Instructions check failed: ${redactDiagnosticText(messageOf(error))}`,
        hint:
          toolkitDir !== checkoutDir
            ? site.instructions.requirePersonalRules
              ? `Ensure ${join(toolkitDir, "rules", "core")} and ${join(checkoutDir, "rules", "personal")} exist and are valid.`
              : `Ensure ${join(toolkitDir, "rules", "core")} exists and is valid.`
            : site.instructions.requirePersonalRules
              ? "Ensure rules/core/ and rules/personal/ exist and are valid in the checkout."
              : "Ensure rules/core/ exists and is valid in the checkout.",
      })
    }
  }

  // 6. sync-state.json status (pendingRestart + appliedCommit vs checkout HEAD)
  if (syncStateError !== null) {
    checks.push({
      id: "sync-state",
      status: "fail",
      detail: `sync-state.json is invalid: ${syncStateError}`,
      hint: "Run `oc-sync apply` to regenerate sync-state.json.",
    })
  } else if (syncState === null) {
    checks.push({
      id: "sync-state",
      status: "warn",
      detail: "sync-state.json does not exist yet.",
      hint: "Run `oc-sync apply` to record managed state.",
    })
  } else {
    const warnings: string[] = []
    const hints: string[] = []
    if (syncState.pendingRestart !== null) {
      const desktopSuffix =
        syncState.pendingRestart.level === "service+desktop" &&
        !syncState.pendingRestart.command.toLowerCase().includes("desktop")
          ? ", then quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)"
          : ""
      warnings.push(
        `Pending ${syncState.pendingRestart.level} restart: ${syncState.pendingRestart.reason}`,
      )
      hints.push(`Run: ${syncState.pendingRestart.command}${desktopSuffix}`)
    }
    if (syncState.appliedCommit !== null && existsSync(join(checkoutDir, ".git"))) {
      const head = runGit(["rev-parse", "HEAD"], checkoutDir)
      if (head.exitCode === 0) {
        const currentHead = head.stdout.trim()
        if (currentHead.length > 0 && currentHead !== syncState.appliedCommit) {
          warnings.push(
            `Applied commit (${syncState.appliedCommit.slice(0, 12)}) is behind checkout HEAD (${currentHead.slice(0, 12)}).`,
          )
          hints.push("Run `oc-sync apply` to reconcile with the current checkout.")
        }
      }
    }
    if (warnings.length > 0) {
      checks.push({
        id: "sync-state",
        status: "warn",
        detail: warnings.join("; "),
        hint: hints.join(" "),
      })
    } else {
      checks.push({
        id: "sync-state",
        status: "pass",
        detail: `sync-state.json is clean (${syncState.managedArtifacts.length} managed artifact(s), no pending restart).`,
      })
    }
  }

  // 6a. Detached handoff status (reported when sync-handoff.json is present)
  const inspectedHandoff = inspectSyncHandoff(configDir, {
    ...(options.deps?.isPidAlive !== undefined ? { isPidAlive: options.deps.isPidAlive } : {}),
  })
  if (inspectedHandoff.state === "applied") {
    checks.push({
      id: "sync-handoff",
      status: "pass",
      detail: `Last detached handoff completed (${inspectedHandoff.handoff.summary ?? inspectedHandoff.handoff.finishedAt ?? inspectedHandoff.handoff.startedAt}).`,
    })
  } else if (inspectedHandoff.state === "active") {
    checks.push({
      id: "sync-handoff",
      status: "warn",
      detail: `Detached handoff is currently ${inspectedHandoff.handoff.status} (pid ${inspectedHandoff.handoff.pid}; deadline ${inspectedHandoff.handoff.deadlineAt}; log: ${inspectedHandoff.handoff.logPath}).`,
      hint: "End active chats so the detached handoff can finish applying and restarting.",
    })
  } else if (inspectedHandoff.state === "stale") {
    checks.push({
      id: "sync-handoff",
      status: "warn",
      detail: `Stale detached handoff in ${inspectedHandoff.path}: worker pid ${inspectedHandoff.handoff.pid} is no longer running while status was ${inspectedHandoff.handoff.status}.`,
      hint: `Inspect ${inspectedHandoff.handoff.logPath} and re-run \`oc-sync apply --restart\`.`,
    })
  } else if (inspectedHandoff.state === "expired") {
    checks.push({
      id: "sync-handoff",
      status: "warn",
      detail: `Last detached handoff expired without modifying live files (${inspectedHandoff.handoff.error ?? inspectedHandoff.handoff.deadlineAt}).`,
      hint: "Re-run `oc-sync apply --restart` when ready to end the chat turn, or run `oc-sync apply` from an external terminal when idle.",
    })
  } else if (inspectedHandoff.state === "failed") {
    checks.push({
      id: "sync-handoff",
      status: "fail",
      detail: `Last detached handoff failed: ${inspectedHandoff.handoff.error ?? "unknown error"} (log: ${inspectedHandoff.handoff.logPath}).`,
      hint: `Inspect ${inspectedHandoff.handoff.logPath} and re-run \`oc-sync apply --restart\`.`,
    })
  } else if (inspectedHandoff.state === "invalid") {
    checks.push({
      id: "sync-handoff",
      status: "fail",
      detail: `sync-handoff.json is invalid: ${inspectedHandoff.error}`,
      hint: `Inspect or remove ${inspectedHandoff.path}.`,
    })
  }

  // 6b. Optional scheduled check health (only checked when installed/tracked)
  if (manifest === null) {
    checks.push({
      id: "scheduled-check",
      status: "skip",
      detail: "Skipped scheduled check inspection because machine.json did not load.",
    })
  } else {
    try {
      const scheduleStatus = runCheckSchedule({
        checkoutDir,
        configDir,
        homeDir: manifest.homeDir,
        platform: manifest.platform,
        env: options.env,
        legacyMarkerPrefixes: site.legacyOwners?.scheduleMarkerPrefixes,
        ...(options.deps?.runScheduleCommand !== undefined
          ? { deps: { runCommand: options.deps.runScheduleCommand } }
          : {}),
      })
      if (!scheduleStatus.installed) {
        checks.push({
          id: "scheduled-check",
          status: "skip",
          detail: scheduleStatus.detail,
        })
      } else if (scheduleStatus.healthy) {
        checks.push({
          id: "scheduled-check",
          status: "pass",
          detail: scheduleStatus.detail,
        })
      } else {
        checks.push({
          id: "scheduled-check",
          status: "warn",
          detail: scheduleStatus.detail,
          ...(scheduleStatus.hint !== undefined ? { hint: scheduleStatus.hint } : {}),
        })
      }
    } catch (error) {
      checks.push({
        id: "scheduled-check",
        status: "warn",
        detail: `Could not inspect scheduled check status: ${redactDiagnosticText(messageOf(error))}`,
      })
    }
  }

  // 7. Live service health via direct HTTP (including expected plugin comparison) + redacted opencode.log tail
  if (manifest === null) {
    checks.push({
      id: "live-service",
      status: "skip",
      detail: "Skipped live service check because machine.json did not load.",
    })
    checks.push({
      id: "service-logs",
      status: "skip",
      detail: "Skipped service log check because machine.json did not load.",
    })
  } else {
    const paths = machinePaths(manifest)
    const service = await runProbeService({
      stateDir: paths.state,
      checkoutDir,
      configDir,
      includePlugins: true,
    })
    if (service.state === "not-running") {
      checks.push({
        id: "live-service",
        status: "skip",
        detail: `OpenCode service is not running (${service.reason}).`,
      })
    } else if (service.state === "unreachable") {
      checks.push({
        id: "live-service",
        status: "fail",
        detail: `OpenCode service is unreachable${service.pid !== undefined ? ` (pid ${service.pid})` : ""}: ${redactDiagnosticText(service.reason)}`,
        hint: "Inspect opencode.log or restart the service with `opencode service restart`.",
      })
    } else if (service.pluginsError !== undefined) {
      checks.push({
        id: "live-service",
        status: "fail",
        detail: `OpenCode service ${service.version} (pid ${service.pid}) failed /api/plugin check: ${redactDiagnosticText(service.pluginsError)}`,
        hint: "Inspect opencode.log for plugin load errors.",
      })
    } else {
      const splitPluginPaths = resolveSitePluginPaths(site, checkoutDir)
      const basePluginPaths = extendPluginPaths(site.pluginPaths)
      const loadedList = service.plugins ?? []
      const { loadedIds, errored, staleLegacySources } = inspectLoadedPlugins(loadedList, splitPluginPaths, basePluginPaths)
      const expectedNames = compiled !== null ? extractExpectedPluginNames(compiled, splitPluginPaths, basePluginPaths) : []
      const missingPlugins = expectedNames.filter((name) => !isExpectedPluginLoaded(name, loadedIds, site))
      const expectsWorkspace = compiledExpectsWorkspaceLayout(compiled, splitPluginPaths, basePluginPaths)
      const staleLegacy = expectsWorkspace ? staleLegacySources : []

      if (missingPlugins.length > 0 || errored.length > 0 || staleLegacy.length > 0) {
        const problems: string[] = []
        if (missingPlugins.length > 0) {
          problems.push(`missing expected plugin(s): ${missingPlugins.join(", ")}`)
        }
        if (errored.length > 0) {
          problems.push(`errored plugin(s): ${errored.join(", ")}`)
        }
        if (staleLegacy.length > 0) {
          problems.push(`stale legacy plugins/v2/* source(s): ${staleLegacy.join(", ")}`)
        }
        checks.push({
          id: "live-service",
          status: "fail",
          detail: `OpenCode service ${service.version} (pid ${service.pid}) plugin mismatch: ${problems.join("; ")}.`,
          hint: "Restart the OpenCode service (`opencode service restart`) and inspect opencode.log.",
        })
      } else {
        checks.push({
          id: "live-service",
          status: "pass",
          detail: `OpenCode service ${service.version} running (pid ${service.pid}, ${loadedList.length} plugin(s), ${service.busySessions.length} busy session(s)).`,
        })
      }
    }

    try {
      const logTail = runReadLogTail(paths.data, { configDir })
      if (!logTail.exists) {
        checks.push({
          id: "service-logs",
          status: "skip",
          detail: `No log file found at ${logTail.path}.`,
        })
      } else if (logTail.errorLines.length > 0) {
        const sanitizedLines = logTail.errorLines.map(redactDiagnosticText)
        const hasPluginFailure = sanitizedLines.some((line) =>
          /plugin.*fail|failed to load/i.test(line),
        )
        checks.push({
          id: "service-logs",
          status: hasPluginFailure ? "fail" : "warn",
          detail: `Found ${sanitizedLines.length} error line(s) since last serve boot in ${logTail.path}: ${sanitizedLines[sanitizedLines.length - 1]}`,
          hint: `Inspect ${logTail.path} for full details.`,
        })
      } else {
        checks.push({
          id: "service-logs",
          status: "pass",
          detail: `No error lines found in ${logTail.path} since last serve boot (${logTail.linesScanned} line(s) scanned).`,
        })
      }
    } catch (error) {
      checks.push({
        id: "service-logs",
        status: "warn",
        detail: `Could not read OpenCode log tail: ${redactDiagnosticText(messageOf(error))}`,
      })
    }
  }

  // 8. Optional --smoke check (same isolated non-secret native binary validator as apply!)
  if (options.smoke === true) {
    const binResolution = resolveNativeOpencodeBinary(checkoutDir, {
      ...(options.deps?.detectHost !== undefined ? { detectHost: options.deps.detectHost } : {}),
      ...(site.stockLauncher !== undefined ? { stockLauncher: site.stockLauncher } : {}),
    })

    if (options.deps?.smokeCheck !== undefined) {
      const smoke = await options.deps.smokeCheck({
        configDir,
        opencodeBin: binResolution.ok ? binResolution.path : "opencode",
      })
      checks.push({
        id: "smoke",
        status: smoke.ok ? "pass" : "fail",
        detail: redactDiagnosticText(smoke.detail),
      })
    } else if (!binResolution.ok) {
      checks.push({
        id: "smoke",
        status: "fail",
        detail: `Cannot run --smoke: ${binResolution.reason}`,
        hint: "Install OpenCode CLI/Desktop or set V2_TEST_BINARY_PATH.",
      })
    } else if (lstatSync(liveConfigPath, { throwIfNoEntry: false }) === undefined) {
      checks.push({
        id: "smoke",
        status: "fail",
        detail: `Cannot run --smoke: live config not found at ${liveConfigPath}.`,
        hint: "Run `oc-sync apply` to generate opencode.jsonc first.",
      })
    } else {
      const smoke = verifyIsolatedModelLoad({
        site,
        configPath: liveConfigPath,
        configDir,
        opencodeBin: binResolution.path,
        checkoutDir,
      })
      checks.push({
        id: "smoke",
        status: smoke.ok ? "pass" : "fail",
        detail: redactDiagnosticText(smoke.detail),
      })
    }
  }

  const counts = { pass: 0, warn: 0, fail: 0, skip: 0 }
  for (const check of checks) {
    counts[check.status] += 1
  }
  const status: "ok" | "warn" | "fail" =
    counts.fail > 0 ? "fail" : counts.warn > 0 ? "warn" : "ok"
  const ok = counts.fail === 0
  const summary = `Doctor ${status}: ${counts.pass} pass, ${counts.warn} warn, ${counts.fail} fail, ${counts.skip} skip.`

  return {
    ok,
    status,
    exitCode: ok ? EXIT_OK : EXIT_ERROR,
    checks,
    summary,
  }
}
