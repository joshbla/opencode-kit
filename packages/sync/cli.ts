#!/usr/bin/env node
// CLI implementation for oc-sync.
// Supports init, apply, check, schedule, doctor, deploy --fleet, uninstall, and parity.

import { lstatSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { isInsideNodeModules, resolveXdgPaths } from "@opencode-kit/core/runtime"
import {
  CompileError,
  compileMachineConfig,
  machinePaths,
  parseJsonc,
  type Surface,
} from "./engine/index.ts"
import { applyMachine, type ApplyResult } from "./apply.ts"
import { runCheck, type CheckResult } from "./check.ts"
import { runDoctor, type DoctorResult } from "./doctor.ts"
import { deployFleet, type FleetDeployResult } from "./fleet.ts"
import {
  runHandoffWorker,
  syncHandoffPath,
} from "./handoff.ts"
import { initMachine, type InitOptions, type InitResult } from "./init.ts"
import {
  EXIT_ERROR,
  EXIT_MIGRATION_REQUIRED,
  EXIT_OK,
  isOverrideDriftError,
  migrateMachineManifest,
} from "./migrations.ts"
import { compareConfigParity, type ParityReport } from "./parity.ts"
import { createHostProbes, redactDiagnosticText } from "./probes.ts"
import {
  DEFAULT_SCHEDULE_INTERVAL_MINUTES,
  getScheduleStatus,
  installSchedule,
  removeSchedule,
  validateScheduleInterval,
  type ScheduleActionResult,
  type ScheduleStatusResult,
} from "./schedule.ts"
import {
  machineManifestPath,
  readSafeTextFile,
  readSyncState,
  SyncStateSchemaVersionError,
} from "./state.ts"
import { genericSite, type SyncSite } from "./site.ts"
import { uninstallMachine, type UninstallResult } from "./uninstall.ts"

const MODULE_FILE = fileURLToPath(import.meta.url)

function defaultCheckoutDir(): string {
  return isInsideNodeModules(MODULE_FILE) ? process.cwd() : resolve(dirname(MODULE_FILE), "../..")
}

export const OC_SYNC_USAGE = `oc-sync — declarative OpenCode machine configuration sync and diagnostics

Usage:
  oc-sync init [--from-existing [path]] [--preset <id>] [--label <name>] [--surface <desktop|headless>] [--no-apply] [--dry-run] [--json]
  oc-sync apply [--dry-run] [--hot-only] [--restart] [--non-interactive] [--no-git] [--skip-model-check] [--json]
  oc-sync check [--notify] [--no-git] [--json]
  oc-sync schedule <install|status|remove> [--interval <minutes>] [--dry-run] [--json]
  oc-sync doctor [--smoke] [--json]
  oc-sync deploy --fleet [--to <alias>] [--fleet-file <path>] [--dry-run] [--hot-only] [--restart] [--concurrency <n>] [--json]
  oc-sync uninstall [--dry-run] [--json]
  oc-sync parity --against <path> [--no-normalize-paths] [--json]

Common options:
  --config-dir <path>    Override OpenCode config directory (default: XDG config/opencode)
  --checkout-dir <path>  Override repository checkout directory
  --home-dir <path>      Override user home directory
  --bin-dir <path>       Override CLI shim target directory
  --json                 Emit machine-readable JSON to stdout
  -h, --help             Show this help message

Exit codes:
  0  Success (including doctor warnings and check drift/updates without hard errors)
  1  Error or check failure
  2  MIGRATION_REQUIRED (schema version, removed pack, or override expect drift)`

export type ParsedOcSyncCommand =
  | { readonly kind: "help" }
  | {
      readonly kind: "init"
      readonly fromExisting: boolean
      readonly existingConfigPath?: string
      readonly preset?: string
      readonly label?: string
      readonly surface?: Surface
      readonly noApply: boolean
      readonly dryRun: boolean
      readonly noGit: boolean
      readonly skipModelCheck: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly homeDir: string
      readonly binDir?: string
      readonly json: boolean
    }
  | {
      readonly kind: "apply"
      readonly dryRun: boolean
      readonly hotOnly: boolean
      readonly restart: boolean
      readonly nonInteractive: boolean
      readonly noGit: boolean
      readonly skipModelCheck: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly homeDir: string
      readonly binDir?: string
      readonly json: boolean
    }
  | {
      readonly kind: "check"
      readonly notify: boolean
      readonly noGit: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly json: boolean
    }
  | {
      readonly kind: "schedule"
      readonly action: "install" | "status" | "remove"
      readonly intervalMinutes: number
      readonly dryRun: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly homeDir: string
      readonly json: boolean
    }
  | {
      readonly kind: "doctor"
      readonly smoke: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly binDir?: string
      readonly json: boolean
    }
  | {
      readonly kind: "deploy"
      readonly fleet: boolean
      readonly to?: string
      readonly fleetFile?: string
      readonly dryRun: boolean
      readonly hotOnly: boolean
      readonly restart: boolean
      readonly concurrency?: number
      readonly homeDir: string
      readonly json: boolean
    }
  | {
      readonly kind: "uninstall"
      readonly dryRun: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly homeDir: string
      readonly binDir?: string
      readonly json: boolean
    }
  | {
      readonly kind: "apply-handoff"
      readonly checkoutDir: string
      readonly configDir: string
      readonly homeDir: string
      readonly binDir?: string
      readonly skipModelCheck: boolean
      readonly triggerSessionId: string
      readonly token: string
      readonly logPath?: string
      readonly startedAt?: string
      readonly deadlineAt?: string
      readonly pollIntervalMs?: number
      readonly timeoutMs?: number
      readonly json: boolean
    }
  | {
      readonly kind: "parity"
      readonly against: string
      readonly normalizeCheckoutPaths: boolean
      readonly checkoutDir: string
      readonly configDir: string
      readonly json: boolean
    }

export type CliIo = {
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}

function takeValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const value = argv[index + 1]
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`Flag ${flag} requires a value.`)
  }
  return { value, nextIndex: index + 1 }
}

function defaultConfigDirFor(homeDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveXdgPaths(env, process.platform, homeDir).config
}

export function parseOcSyncArgs(
  argv: readonly string[],
  defaults: {
    readonly checkoutDir?: string
    readonly homeDir?: string
    readonly configDir?: string
    readonly env?: NodeJS.ProcessEnv
    readonly site?: Pick<SyncSite, "presets">
  } = {},
): ParsedOcSyncCommand {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    return { kind: "help" }
  }

  const subcommand = argv[0]
  if (argv.includes("-h") || argv.includes("--help")) {
    return { kind: "help" }
  }

  let checkoutDir = defaults.checkoutDir !== undefined ? resolve(defaults.checkoutDir) : defaultCheckoutDir()
  let homeDir = defaults.homeDir !== undefined ? resolve(defaults.homeDir) : homedir()
  let explicitConfigDir = defaults.configDir !== undefined ? resolve(defaults.configDir) : undefined
  let binDir: string | undefined
  let json = false
  let dryRun = false
  let hotOnly = false
  let restart = false
  let nonInteractive = false
  let noGit = false
  let notify = false
  let skipModelCheck = false
  let smoke = false
  let fleet = false
  let to: string | undefined
  let fleetFile: string | undefined
  let concurrency: number | undefined
  let intervalMinutes: number | undefined
  let scheduleAction: "install" | "status" | "remove" | undefined
  let fromExisting = false
  let existingConfigPath: string | undefined
  let preset: string | undefined
  let label: string | undefined
  let surface: Surface | undefined
  let noApply = false
  let against: string | undefined
  let normalizeCheckoutPaths = true
  let triggerSessionId: string | undefined
  let token: string | undefined
  let logPath: string | undefined
  let startedAt: string | undefined
  let deadlineAt: string | undefined
  let pollIntervalMs: number | undefined
  let timeoutMs: number | undefined

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === "--json") {
      json = true
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--hot-only") {
      hotOnly = true
    } else if (arg === "--restart") {
      restart = true
    } else if (arg === "--non-interactive") {
      nonInteractive = true
    } else if (arg === "--no-git") {
      noGit = true
    } else if (arg === "--notify") {
      notify = true
    } else if (arg === "--skip-model-check") {
      skipModelCheck = true
    } else if (arg === "--smoke") {
      smoke = true
    } else if (arg === "--fleet") {
      fleet = true
    } else if (arg === "--no-apply") {
      noApply = true
    } else if (arg === "--no-normalize-paths") {
      normalizeCheckoutPaths = false
    } else if (arg === "--from-existing") {
      fromExisting = true
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        existingConfigPath = resolve(next)
        i += 1
      }
    } else if (arg === "--config-dir") {
      const taken = takeValue(argv, i, arg)
      explicitConfigDir = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--checkout-dir") {
      const taken = takeValue(argv, i, arg)
      checkoutDir = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--home-dir") {
      const taken = takeValue(argv, i, arg)
      homeDir = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--bin-dir") {
      const taken = takeValue(argv, i, arg)
      binDir = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--preset") {
      const taken = takeValue(argv, i, arg)
      const presetIDs = defaults.site?.presets === undefined ? [] : defaults.site.presets.ids
      if (!presetIDs.includes(taken.value)) {
        throw new Error(presetIDs.length === 0
          ? `Unknown preset ${JSON.stringify(taken.value)}. This checkout defines no presets.`
          : `Unknown preset ${JSON.stringify(taken.value)}. Valid presets: ${presetIDs.join(", ")}.`)
      }
      preset = taken.value
      i = taken.nextIndex
    } else if (arg === "--label") {
      const taken = takeValue(argv, i, arg)
      label = taken.value
      i = taken.nextIndex
    } else if (arg === "--surface") {
      const taken = takeValue(argv, i, arg)
      if (taken.value !== "desktop" && taken.value !== "headless") {
        throw new Error(`Invalid --surface ${JSON.stringify(taken.value)}; expected desktop or headless.`)
      }
      surface = taken.value
      i = taken.nextIndex
    } else if (arg === "--to") {
      const taken = takeValue(argv, i, arg)
      to = taken.value
      i = taken.nextIndex
    } else if (arg === "--fleet-file") {
      const taken = takeValue(argv, i, arg)
      fleetFile = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--concurrency") {
      const taken = takeValue(argv, i, arg)
      if (!/^[1-9]\d*$/.test(taken.value)) {
        throw new Error(`--concurrency must be a positive integer, got ${JSON.stringify(taken.value)}.`)
      }
      concurrency = Number(taken.value)
      i = taken.nextIndex
    } else if (arg === "--interval") {
      const taken = takeValue(argv, i, arg)
      if (!/^[1-9]\d*$/.test(taken.value)) {
        throw new Error(`--interval must be a positive integer number of minutes, got ${JSON.stringify(taken.value)}.`)
      }
      intervalMinutes = validateScheduleInterval(Number(taken.value))
      i = taken.nextIndex
    } else if (arg === "--against") {
      const taken = takeValue(argv, i, arg)
      against = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--trigger-session") {
      const taken = takeValue(argv, i, arg)
      triggerSessionId = taken.value
      i = taken.nextIndex
    } else if (arg === "--token") {
      const taken = takeValue(argv, i, arg)
      token = taken.value
      i = taken.nextIndex
    } else if (arg === "--log-path") {
      const taken = takeValue(argv, i, arg)
      logPath = resolve(taken.value)
      i = taken.nextIndex
    } else if (arg === "--started-at") {
      const taken = takeValue(argv, i, arg)
      startedAt = taken.value
      i = taken.nextIndex
    } else if (arg === "--deadline-at") {
      const taken = takeValue(argv, i, arg)
      deadlineAt = taken.value
      i = taken.nextIndex
    } else if (arg === "--poll-interval-ms") {
      const taken = takeValue(argv, i, arg)
      if (!/^[1-9]\d*$/.test(taken.value)) {
        throw new Error(`--poll-interval-ms must be a positive integer, got ${JSON.stringify(taken.value)}.`)
      }
      pollIntervalMs = Number(taken.value)
      i = taken.nextIndex
    } else if (arg === "--timeout-ms") {
      const taken = takeValue(argv, i, arg)
      if (!/^\d+$/.test(taken.value)) {
        throw new Error(`--timeout-ms must be a non-negative integer, got ${JSON.stringify(taken.value)}.`)
      }
      timeoutMs = Number(taken.value)
      i = taken.nextIndex
    } else if (
      subcommand === "schedule" &&
      scheduleAction === undefined &&
      (arg === "install" || arg === "status" || arg === "remove")
    ) {
      scheduleAction = arg
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)} for oc-sync ${subcommand}.`)
    }
  }

  const configDir = explicitConfigDir ?? defaultConfigDirFor(homeDir, defaults.env)

  if (subcommand === "init") {
    return {
      kind: "init",
      fromExisting,
      existingConfigPath,
      preset,
      label,
      surface,
      noApply,
      dryRun,
      noGit,
      skipModelCheck,
      checkoutDir,
      configDir,
      homeDir,
      binDir,
      json,
    }
  }
  if (subcommand === "apply") {
    return {
      kind: "apply",
      dryRun,
      hotOnly,
      restart,
      nonInteractive,
      noGit,
      skipModelCheck,
      checkoutDir,
      configDir,
      homeDir,
      binDir,
      json,
    }
  }
  if (subcommand === "check") {
    return { kind: "check", notify, noGit, checkoutDir, configDir, json }
  }
  if (subcommand === "schedule") {
    if (scheduleAction === undefined) {
      throw new Error("`oc-sync schedule` requires an action: install, status, or remove.")
    }
    return {
      kind: "schedule",
      action: scheduleAction,
      intervalMinutes: intervalMinutes ?? DEFAULT_SCHEDULE_INTERVAL_MINUTES,
      dryRun,
      checkoutDir,
      configDir,
      homeDir,
      json,
    }
  }
  if (subcommand === "doctor") {
    return { kind: "doctor", smoke, checkoutDir, configDir, binDir, json }
  }
  if (subcommand === "deploy") {
    if (!fleet) {
      throw new Error("`oc-sync deploy` requires `--fleet`.")
    }
    return { kind: "deploy", fleet, to, fleetFile, dryRun, hotOnly, restart, concurrency, homeDir, json }
  }
  if (subcommand === "uninstall") {
    return { kind: "uninstall", dryRun, checkoutDir, configDir, homeDir, binDir, json }
  }
  if (subcommand === "apply-handoff") {
    if (dryRun) {
      throw new Error("`oc-sync apply-handoff` does not support `--dry-run`.")
    }
    const unsupportedHandoffFlags: string[] = []
    if (hotOnly) unsupportedHandoffFlags.push("--hot-only")
    if (restart) unsupportedHandoffFlags.push("--restart")
    if (nonInteractive) unsupportedHandoffFlags.push("--non-interactive")
    if (noGit) unsupportedHandoffFlags.push("--no-git")
    if (notify) unsupportedHandoffFlags.push("--notify")
    if (smoke) unsupportedHandoffFlags.push("--smoke")
    if (fleet) unsupportedHandoffFlags.push("--fleet")
    if (noApply) unsupportedHandoffFlags.push("--no-apply")
    if (!normalizeCheckoutPaths) unsupportedHandoffFlags.push("--no-normalize-paths")
    if (fromExisting) unsupportedHandoffFlags.push("--from-existing")
    if (preset !== undefined) unsupportedHandoffFlags.push("--preset")
    if (label !== undefined) unsupportedHandoffFlags.push("--label")
    if (surface !== undefined) unsupportedHandoffFlags.push("--surface")
    if (to !== undefined) unsupportedHandoffFlags.push("--to")
    if (fleetFile !== undefined) unsupportedHandoffFlags.push("--fleet-file")
    if (concurrency !== undefined) unsupportedHandoffFlags.push("--concurrency")
    if (intervalMinutes !== undefined) unsupportedHandoffFlags.push("--interval")
    if (against !== undefined) unsupportedHandoffFlags.push("--against")
    if (unsupportedHandoffFlags.length > 0) {
      throw new Error(
        `\`oc-sync apply-handoff\` does not support ${unsupportedHandoffFlags.map((flag) => `\`${flag}\``).join(", ")}.`,
      )
    }
    if (triggerSessionId === undefined || triggerSessionId.trim().length === 0) {
      throw new Error("`oc-sync apply-handoff` requires `--trigger-session <id>`.")
    }
    if (token === undefined || token.trim().length === 0) {
      throw new Error("`oc-sync apply-handoff` requires `--token <token>`.")
    }
    return {
      kind: "apply-handoff",
      checkoutDir,
      configDir,
      homeDir,
      binDir,
      skipModelCheck,
      triggerSessionId,
      token,
      logPath,
      startedAt,
      deadlineAt,
      pollIntervalMs,
      timeoutMs,
      json,
    }
  }
  if (subcommand === "parity") {
    if (against === undefined) {
      throw new Error("`oc-sync parity` requires `--against <path>`.")
    }
    return { kind: "parity", against, normalizeCheckoutPaths, checkoutDir, configDir, json }
  }

  throw new Error(`Unknown oc-sync subcommand ${JSON.stringify(subcommand)}. Run \`oc-sync --help\` for usage.`)
}

function formatApplyText(result: ApplyResult): string {
  const lines: string[] = []
  const statusLabel = result.ok
    ? result.handoffScheduled
      ? "ok (handoff scheduled)"
      : "ok"
    : result.exitCode === EXIT_MIGRATION_REQUIRED
      ? "MIGRATION_REQUIRED"
      : "failed"
  lines.push(
    `oc-sync apply${result.dryRun ? " (dry-run)" : ""}: ${statusLabel} (activation=${result.activation})`,
  )
  for (const step of result.steps) {
    lines.push(`  [${step.status}] ${step.name}: ${step.detail}`)
  }
  if (result.handoffScheduled && result.handoff !== undefined) {
    lines.push(`Detached handoff (pid ${result.handoff.pid}, status=${result.handoff.status}):`)
    lines.push(`  Log: ${result.handoff.logPath}`)
  }
  if (result.backups.length > 0) {
    lines.push("Pre-cutover backups:")
    for (const backup of result.backups) {
      lines.push(`  - ${backup.original} -> ${backup.backup}`)
      lines.push(`    Rollback: ${backup.rollbackCommand}`)
    }
  }
  if (result.pendingRestart !== null) {
    lines.push(`Pending restart (${result.pendingRestart.level}): ${result.pendingRestart.reason}`)
    lines.push(`  Command: ${result.pendingRestart.command}`)
    if (
      result.pendingRestart.level === "service+desktop" &&
      !result.pendingRestart.command.toLowerCase().includes("desktop")
    ) {
      lines.push("  Desktop: quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)")
    }
  }
  if (result.newOptionalPacks.length > 0) {
    lines.push(`New optional packs available: ${result.newOptionalPacks.join(", ")}`)
  }
  if (result.errors.length > 0) {
    lines.push("Errors:")
    for (const err of result.errors) lines.push(`  - ${err}`)
  }
  if (result.guidance.length > 0) {
    lines.push("Next steps:")
    for (const item of result.guidance) lines.push(`  - ${item}`)
  }
  return `${lines.join("\n")}\n`
}

function formatDoctorText(result: DoctorResult): string {
  const lines: string[] = [result.summary]
  for (const check of result.checks) {
    lines.push(`  [${check.status}] ${check.id}: ${check.detail}`)
    if (check.hint !== undefined) {
      lines.push(`         hint: ${check.hint}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function formatCheckText(result: CheckResult): string {
  const lines: string[] = [`oc-sync check: ${result.summary}`]
  for (const reason of result.reasons) {
    lines.push(`  [action] ${reason.kind}: ${reason.detail}`)
    if (reason.hint !== undefined) {
      lines.push(`           hint: ${reason.hint}`)
    }
  }
  for (const warning of result.warnings) {
    lines.push(`  [warn] ${warning}`)
  }
  if (result.notification !== undefined) {
    lines.push(`  [notify] ${result.notification.detail}`)
  }
  return `${lines.join("\n")}\n`
}

function formatScheduleActionText(result: ScheduleActionResult): string {
  const lines: string[] = [
    `oc-sync schedule ${result.action}${result.dryRun ? " (dry-run)" : ""}: ${result.status} — ${result.detail}`,
  ]
  for (const file of result.files) {
    lines.push(`  - ${file}`)
  }
  for (const warning of result.warnings) {
    lines.push(`  [warn] ${warning}`)
  }
  for (const err of result.errors) {
    lines.push(`  [error] ${err}`)
  }
  return `${lines.join("\n")}\n`
}

function formatScheduleStatusText(result: ScheduleStatusResult): string {
  const lines: string[] = [`oc-sync schedule status: ${result.detail}`]
  for (const file of result.files) {
    const stateLabel = file.exists ? (file.managed ? "managed" : "unmanaged") : "absent"
    lines.push(`  - ${file.id}: ${stateLabel} (${file.path})`)
  }
  if (result.hint !== undefined) {
    lines.push(`  hint: ${result.hint}`)
  }
  for (const warning of result.warnings) {
    lines.push(`  [warn] ${warning}`)
  }
  return `${lines.join("\n")}\n`
}

function formatFleetText(result: FleetDeployResult): string {
  const lines: string[] = [
    `oc-sync deploy --fleet: ${result.ok ? "ok" : result.exitCode === EXIT_MIGRATION_REQUIRED ? "MIGRATION_REQUIRED" : "failed"} (${result.hosts.length} host(s))`,
  ]
  for (const host of result.hosts) {
    const status = host.ok ? "ok" : host.exitCode === EXIT_MIGRATION_REQUIRED ? "migration-required" : "failed"
    lines.push(`  [${status}] ${host.alias} (exit ${host.exitCode})${host.error !== undefined ? `: ${host.error}` : ""}`)
  }
  return `${lines.join("\n")}\n`
}

function formatUninstallText(result: UninstallResult): string {
  const lines: string[] = [
    `oc-sync uninstall${result.dryRun ? " (dry-run)" : ""}: ${result.ok ? "ok" : "failed"}`,
  ]
  for (const action of result.actions) {
    lines.push(`  [${action.status}] ${action.kind}: ${action.detail}`)
  }
  if (result.errors.length > 0) {
    lines.push("Errors:")
    for (const err of result.errors) lines.push(`  - ${err}`)
  }
  return `${lines.join("\n")}\n`
}

function formatParityText(report: ParityReport): string {
  const lines: string[] = [`oc-sync parity: ${report.parityOk ? "ok" : "discrepancies found"} (${report.summary})`]
  if (report.intentionalUpgrades.length > 0) {
    lines.push("Intentional upgrades:")
    for (const item of report.intentionalUpgrades) {
      lines.push(`  [+] ${item.section}.${item.key}: ${item.detail}`)
    }
  }
  if (report.discrepancies.length > 0) {
    lines.push("Discrepancies:")
    for (const item of report.discrepancies) {
      lines.push(`  [!] ${item.section}.${item.key}: ${item.detail}`)
    }
  }
  return `${lines.join("\n")}\n`
}

function formatInitText(initResult: InitResult, applyResult: ApplyResult | null, dryRun: boolean): string {
  const actionSummary = dryRun
    ? `would write ${initResult.manifestPath}`
    : initResult.wroteManifest
      ? `wrote ${initResult.manifestPath}`
      : `${initResult.manifestPath} unchanged`
  const lines: string[] = [
    `oc-sync init (${initResult.mode}${dryRun ? ", dry-run" : ""}): ${actionSummary}`,
  ]
  if (initResult.compiled !== null) {
    lines.push(
      `Compiled packs (${initResult.compiled.activePacks.length}): ${initResult.compiled.activePacks.join(", ")}`,
    )
  }
  if (initResult.migrationRequired === true) {
    lines.push("Status: MIGRATION_REQUIRED — existing machine.json has an incompatible schema; apply was not run.")
  } else if (!initResult.ok) {
    lines.push("Status: validation incomplete — apply was not run.")
  }
  if (initResult.blockingReasons !== undefined && initResult.blockingReasons.length > 0) {
    lines.push("Blocking reasons:")
    for (const reason of initResult.blockingReasons) lines.push(`  - ${reason}`)
  }
  if (initResult.warnings.length > 0) {
    lines.push("Warnings:")
    for (const warning of initResult.warnings) lines.push(`  - ${warning}`)
  }
  if (initResult.compileProblems.length > 0) {
    lines.push("Unresolved prerequisites before apply:")
    for (const problem of initResult.compileProblems) lines.push(`  - ${problem}`)
  }
  if (applyResult !== null) {
    lines.push(formatApplyText(applyResult).trimEnd())
  }
  if (initResult.checklist.length > 0) {
    lines.push("Human-Only Checklist:")
    for (const item of initResult.checklist) {
      const suffix = item.path !== undefined ? ` (${item.path})` : ""
      lines.push(`  - [${item.category}] ${item.title}${suffix}: ${item.detail}`)
    }
  }
  return `${lines.join("\n")}\n`
}

export async function runOcSyncCli(
  argv: readonly string[],
  io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  defaults?: {
    readonly checkoutDir?: string
    readonly homeDir?: string
    readonly configDir?: string
    readonly env?: NodeJS.ProcessEnv
    readonly bootstrapNpmInstalled?: boolean
    readonly bootstrapLockfileHash?: string | null
    readonly workerEntrypoint?: string
    /** What this repository configures. Without it, only the engine's own features work. */
    readonly site?: SyncSite
  },
): Promise<0 | 1 | 2> {
  const site = defaults?.site === undefined ? genericSite : defaults.site
  let command: ParsedOcSyncCommand
  try {
    command = parseOcSyncArgs(argv, defaults)
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : String(error)}\n`)
    return EXIT_ERROR
  }

  if (command.kind === "help") {
    io.stdout(`${OC_SYNC_USAGE}\n`)
    return EXIT_OK
  }

  if (command.kind === "apply") {
    const result = await applyMachine({
      site,
      checkoutDir: command.checkoutDir,
      configDir: command.configDir,
      hostHomeDir: command.homeDir,
      dryRun: command.dryRun,
      hotOnly: command.hotOnly,
      restart: command.restart,
      nonInteractive: command.nonInteractive,
      noGit: command.noGit,
      skipModelCheck: command.skipModelCheck,
      binDir: command.binDir,
      env: defaults?.env,
      bootstrapNpmInstalled: defaults?.bootstrapNpmInstalled,
      bootstrapLockfileHash: defaults?.bootstrapLockfileHash,
      workerEntrypoint: defaults?.workerEntrypoint,
    })
    io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatApplyText(result))
    return result.exitCode
  }

  if (command.kind === "apply-handoff") {
    const effectiveEnv = defaults?.env ?? process.env
    let stateDir = resolveXdgPaths(effectiveEnv, process.platform, command.homeDir).state
    const manifestFile = machineManifestPath(command.configDir)
    if (lstatSync(manifestFile, { throwIfNoEntry: false }) !== undefined) {
      try {
        const parsed = parseJsonc(readSafeTextFile(manifestFile, command.configDir))
        const migration = migrateMachineManifest(parsed, { site })
        if (migration.status !== "migration-required") {
          stateDir = machinePaths(migration.manifest).state
        }
      } catch {
        // Fall back to default XDG stateDir; applyMachine will validate machine.json and record any failure.
      }
    }
    const outcome = await runHandoffWorker({
      checkoutDir: command.checkoutDir,
      configDir: command.configDir,
      stateDir,
      hostHomeDir: command.homeDir,
      binDir: command.binDir,
      skipModelCheck: command.skipModelCheck,
      triggerSessionId: command.triggerSessionId,
      token: command.token,
      requireReservation: true,
      ...(command.logPath !== undefined ? { logPath: command.logPath } : {}),
      startedAt: command.startedAt,
      deadlineAt: command.deadlineAt,
      pollIntervalMs: command.pollIntervalMs,
      timeoutMs: command.timeoutMs,
      env: effectiveEnv,
      log: (line) => (command.json ? io.stderr(`${line}\n`) : io.stdout(`${line}\n`)),
      runApply: (applyOpts) =>
        applyMachine({
          site,
          ...applyOpts,
          workerEntrypoint: defaults?.workerEntrypoint,
        }),
    })
    if (command.json) {
      io.stdout(`${JSON.stringify({ statePath: syncHandoffPath(command.configDir), handoff: outcome }, null, 2)}\n`)
    }
    return outcome.status === "applied" ? EXIT_OK : EXIT_ERROR
  }

  if (command.kind === "check") {
    const result = await runCheck({
      site,
      checkoutDir: command.checkoutDir,
      configDir: command.configDir,
      noGit: command.noGit,
      notify: command.notify,
      env: defaults?.env,
    })
    io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatCheckText(result))
    return result.exitCode
  }

  if (command.kind === "schedule") {
    if (command.action === "install") {
      const result = installSchedule({
        checkoutDir: command.checkoutDir,
        configDir: command.configDir,
        homeDir: command.homeDir,
        intervalMinutes: command.intervalMinutes,
        dryRun: command.dryRun,
        env: defaults?.env,
        legacyMarkerPrefixes: site.legacyOwners?.scheduleMarkerPrefixes,
      })
      io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatScheduleActionText(result))
      return result.exitCode
    }
    if (command.action === "remove") {
      const result = removeSchedule({
        configDir: command.configDir,
        homeDir: command.homeDir,
        dryRun: command.dryRun,
        env: defaults?.env,
        legacyMarkerPrefixes: site.legacyOwners?.scheduleMarkerPrefixes,
      })
      io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatScheduleActionText(result))
      return result.exitCode
    }
    const result = getScheduleStatus({
      checkoutDir: command.checkoutDir,
      configDir: command.configDir,
      homeDir: command.homeDir,
      env: defaults?.env,
      legacyMarkerPrefixes: site.legacyOwners?.scheduleMarkerPrefixes,
    })
    io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatScheduleStatusText(result))
    return result.exitCode
  }

  if (command.kind === "doctor") {
    const result = await runDoctor({
      site,
      checkoutDir: command.checkoutDir,
      configDir: command.configDir,
      binDir: command.binDir,
      smoke: command.smoke,
      env: defaults?.env,
    })
    io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatDoctorText(result))
    return result.exitCode
  }

  if (command.kind === "deploy") {
    try {
      const result = await deployFleet({
        fleetFile: command.fleetFile,
        homeDir: command.homeDir,
        to: command.to,
        dryRun: command.dryRun,
        hotOnly: command.hotOnly,
        restart: command.restart,
        concurrency: command.concurrency,
      })
      io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatFleetText(result))
      return result.exitCode
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (command.json) {
        io.stdout(`${JSON.stringify({ ok: false, exitCode: EXIT_ERROR, error: message, hosts: [] }, null, 2)}\n`)
      } else {
        io.stderr(`${message}\n`)
      }
      return EXIT_ERROR
    }
  }

  if (command.kind === "uninstall") {
    const result = uninstallMachine({
      site,
      configDir: command.configDir,
      checkoutDir: command.checkoutDir,
      homeDir: command.homeDir,
      binDir: command.binDir,
      dryRun: command.dryRun,
      env: defaults?.env,
      legacyOwners: site.legacyOwners,
    })
    io.stdout(command.json ? `${JSON.stringify(result, null, 2)}\n` : formatUninstallText(result))
    return result.exitCode
  }

  if (command.kind === "parity") {
    const againstPath = command.against
    if (lstatSync(againstPath, { throwIfNoEntry: false }) === undefined) {
      const msg = `Existing config file not found: ${againstPath}`
      if (command.json) {
        io.stdout(`${JSON.stringify({ ok: false, exitCode: EXIT_ERROR, error: msg }, null, 2)}\n`)
      } else {
        io.stderr(`${msg}\n`)
      }
      return EXIT_ERROR
    }

    const manifestFile = machineManifestPath(command.configDir)
    if (lstatSync(manifestFile, { throwIfNoEntry: false }) === undefined) {
      const msg = `Machine manifest not found at ${manifestFile}; run \`oc-sync init\` first.`
      if (command.json) {
        io.stdout(`${JSON.stringify({ ok: false, exitCode: EXIT_ERROR, error: msg }, null, 2)}\n`)
      } else {
        io.stderr(`${msg}\n`)
      }
      return EXIT_ERROR
    }

    try {
      const existingText = readSafeTextFile(againstPath, command.configDir)
      let existingRaw: unknown
      try {
        existingRaw = parseJsonc(existingText)
      } catch {
        throw new Error(`Failed to parse ${againstPath}: invalid JSON/JSONC syntax.`)
      }
      if (typeof existingRaw !== "object" || existingRaw === null || Array.isArray(existingRaw)) {
        throw new Error(`Existing config ${againstPath} must be a JSON/JSONC object.`)
      }
      const syncState = readSyncState(command.configDir)
      const manifestText = readSafeTextFile(manifestFile, command.configDir)
      let manifestRaw: unknown
      try {
        manifestRaw = parseJsonc(manifestText)
      } catch {
        throw new Error(`Failed to parse ${manifestFile}: invalid JSON/JSONC syntax.`)
      }
      const migration = migrateMachineManifest(manifestRaw, {
        site,
        previousKnownPacks: syncState?.knownPacks,
      })
      if (migration.status === "migration-required") {
        if (command.json) {
          io.stdout(`${JSON.stringify({ ok: false, ...migration }, null, 2)}\n`)
        } else {
          io.stderr(`MIGRATION_REQUIRED: ${migration.reasons.join("; ")}\n`)
        }
        return EXIT_MIGRATION_REQUIRED
      }
      const probes = createHostProbes({ platform: migration.manifest.platform })
      const compiled = compileMachineConfig(migration.manifest, probes, site)
      const report = compareConfigParity(
        existingRaw as Record<string, unknown>,
        compiled.config as Record<string, unknown>,
        {
          normalizeCheckoutPaths: command.normalizeCheckoutPaths,
          parity: site.parity,
          pluginPaths: site.pluginPaths,
          toolkitDir: site.toolkitDir,
          checkoutDir: command.checkoutDir,
        },
      )
      io.stdout(command.json ? `${JSON.stringify(report, null, 2)}\n` : formatParityText(report))
      return report.parityOk ? EXIT_OK : EXIT_ERROR
    } catch (error) {
      const code =
        isOverrideDriftError(error) || error instanceof SyncStateSchemaVersionError
          ? EXIT_MIGRATION_REQUIRED
          : EXIT_ERROR
      const rawMsg =
        error instanceof CompileError
          ? error.problems.join("; ")
          : error instanceof Error
            ? error.message
            : String(error)
      const msg = redactDiagnosticText(rawMsg)
      if (command.json) {
        io.stdout(`${JSON.stringify({ ok: false, exitCode: code, error: msg }, null, 2)}\n`)
      } else {
        io.stderr(`${msg}\n`)
      }
      return code
    }
  }

  // subcommand === "init"
  try {
    const fromExistingValue: string | boolean | undefined =
      command.existingConfigPath !== undefined
        ? command.existingConfigPath
        : command.fromExisting
          ? true
          : undefined
    const initOptions: InitOptions = {
      site,
      checkoutDir: command.checkoutDir,
      configDir: command.configDir,
      homeDir: command.homeDir,
      ...(fromExistingValue !== undefined ? { fromExisting: fromExistingValue } : {}),
      ...(command.preset !== undefined ? { preset: command.preset } : {}),
      ...(command.label !== undefined ? { label: command.label } : {}),
      ...(command.surface !== undefined ? { surface: command.surface } : {}),
      dryRun: command.dryRun,
    }
    const initResult = initMachine(initOptions)
    let applyResult: ApplyResult | null = null
    // Never auto-run apply when init did not pass validation or during --dry-run (no manifest written).
    if (!command.noApply && !command.dryRun && initResult.ok) {
      applyResult = await applyMachine({
      site,
        checkoutDir: command.checkoutDir,
        configDir: command.configDir,
        hostHomeDir: command.homeDir,
        dryRun: false,
        noGit: command.noGit,
        skipModelCheck: command.skipModelCheck,
        binDir: command.binDir,
        env: defaults?.env,
        bootstrapNpmInstalled: defaults?.bootstrapNpmInstalled,
        bootstrapLockfileHash: defaults?.bootstrapLockfileHash,
        workerEntrypoint: defaults?.workerEntrypoint,
      })
    }
    const exitCode: 0 | 1 | 2 = initResult.migrationRequired === true
      ? EXIT_MIGRATION_REQUIRED
      : !initResult.ok
        ? EXIT_ERROR
        : applyResult !== null
          ? applyResult.exitCode
          : EXIT_OK
    if (command.json) {
      io.stdout(`${JSON.stringify({ init: initResult, apply: applyResult }, null, 2)}\n`)
    } else {
      io.stdout(formatInitText(initResult, applyResult, command.dryRun))
    }
    return exitCode
  } catch (error) {
    const message = redactDiagnosticText(error instanceof Error ? error.message : String(error))
    if (command.json) {
      io.stdout(`${JSON.stringify({ ok: false, exitCode: EXIT_ERROR, error: message }, null, 2)}\n`)
    } else {
      io.stderr(`${message}\n`)
    }
    return EXIT_ERROR
  }
}

if (import.meta.main) {
  const exitCode = await runOcSyncCli(process.argv.slice(2), undefined, { env: process.env })
  process.exitCode = exitCode
}
