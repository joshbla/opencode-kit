// Opt-in OS-scheduled read-only checks (`oc-sync schedule install|remove|status`).
// Manages native user-level schedulers on macOS (LaunchAgent), Linux (systemd user timer), and
// Windows (Scheduled Task XML via schtasks.exe invoking node.exe directly without cmd.exe).
// Never installed automatically by `oc-sync apply`.
// Owns the single authoritative verification, unregistration, rollback, and removal lifecycle
// shared by both `oc-sync schedule remove` and `oc-sync uninstall`.

import { spawnSync } from "node:child_process"
import { lstatSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, posix, resolve, win32 } from "node:path"
import { resolveSupportedPlatform, type SupportedPlatform } from "./cli-shims.ts"
import { EXIT_ERROR, EXIT_OK } from "./migrations.ts"
import { redactDiagnosticText } from "./probes.ts"
import {
  atomicWriteFile,
  emptySyncState,
  isProtectedUserPath,
  readSafeTextFile,
  readSyncState,
  sameHostPath,
  sha256SafeFile,
  sha256Text,
  writeSyncState,
  type ManagedArtifact,
  type SyncState,
} from "./state.ts"

export const DEFAULT_SCHEDULE_INTERVAL_MINUTES = 60
export const MIN_SCHEDULE_INTERVAL_MINUTES = 1
export const MAX_SCHEDULE_INTERVAL_MINUTES = 10080

const SCHEDULE_MARKER_SUFFIX = "-managed-schedule: "
export const SCHEDULE_MARKER_PREFIX = `oc-sync${SCHEDULE_MARKER_SUFFIX}`
export const DARWIN_LAUNCHAGENT_LABEL = "com.opencode-kit.oc-sync-check"
export const LINUX_SYSTEMD_UNIT_BASE = "opencode-oc-sync-check"
export const WIN32_TASK_NAME = "OpenCode-oc-sync-check"
export const WIN32_TASK_XML_FILENAME = "scheduled-check-task.xml"
export const WIN32_TASK_DESCRIPTION =
  "Periodic read-only OpenCode configuration drift and update check (oc-sync check --notify)."

export type ScheduledArtifactId =
  | "darwin-launchagent"
  | "linux-systemd-service"
  | "linux-systemd-timer"
  | "win32-task"

export const SCHEDULE_ARTIFACT_IDS: readonly ScheduledArtifactId[] = [
  "darwin-launchagent",
  "linux-systemd-service",
  "linux-systemd-timer",
  "win32-task",
]

export type ScheduleCommandResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly errorCode?: string
}

export type ScheduleDependencies = {
  readonly runCommand?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => ScheduleCommandResult
  readonly getUid?: () => number | null
  readonly writeSyncState?: (configDir: string, state: SyncState) => string
}

export type ScheduleTargetFile = {
  readonly id: ScheduledArtifactId
  readonly path: string
  readonly mode: number
}

export type RenderedScheduleFile = {
  readonly id: ScheduledArtifactId
  readonly path: string
  readonly mode: number
  readonly content: string
  readonly sha256: string
}

export type ScheduleInstallOptions = {
  readonly checkoutDir: string
  readonly configDir: string
  readonly homeDir?: string
  readonly nodePath?: string
  readonly intervalMinutes?: number
  readonly platform?: SupportedPlatform
  readonly dryRun?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly deps?: ScheduleDependencies
  /** Exact legacy schedule marker prefixes accepted alongside `SCHEDULE_MARKER_PREFIX`. */
  readonly legacyMarkerPrefixes?: readonly string[]
}

export type ScheduleRemoveOptions = {
  readonly configDir: string
  readonly homeDir?: string
  readonly platform?: SupportedPlatform
  readonly dryRun?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly deps?: ScheduleDependencies
  /** Exact legacy schedule marker prefixes accepted alongside `SCHEDULE_MARKER_PREFIX`. */
  readonly legacyMarkerPrefixes?: readonly string[]
}

export type ScheduleStatusOptions = {
  readonly checkoutDir?: string
  readonly configDir: string
  readonly homeDir?: string
  readonly platform?: SupportedPlatform
  readonly env?: NodeJS.ProcessEnv
  readonly deps?: ScheduleDependencies
  /** Exact legacy schedule marker prefixes accepted alongside `SCHEDULE_MARKER_PREFIX`. */
  readonly legacyMarkerPrefixes?: readonly string[]
}

export type ScheduleActionResult = {
  readonly ok: boolean
  readonly exitCode: 0 | 1
  readonly action: "install" | "remove"
  readonly dryRun: boolean
  readonly platform: SupportedPlatform
  readonly status: "installed" | "removed" | "absent" | "planned" | "failed"
  readonly intervalMinutes?: number
  readonly files: readonly string[]
  readonly detail: string
  readonly warnings: readonly string[]
  readonly errors: readonly string[]
}

export type ScheduleFileStatus = {
  readonly id: ScheduledArtifactId
  readonly path: string
  readonly exists: boolean
  readonly managed: boolean
  readonly tracked: boolean
  readonly hashMatchesState: boolean | null
}

export type ScheduleStatusResult = {
  readonly ok: boolean
  readonly exitCode: 0 | 1
  readonly platform: SupportedPlatform
  readonly installed: boolean
  readonly active: boolean
  readonly healthy: boolean
  readonly trackedInSyncState: boolean
  readonly intervalMinutes: number | null
  readonly files: readonly ScheduleFileStatus[]
  readonly detail: string
  readonly hint?: string
  readonly warnings: readonly string[]
  readonly errors: readonly string[]
}

export type ScheduledCheckRemovalItemStatus = "removed" | "planned" | "skipped" | "refused"

export type ScheduledCheckRemovalItem = {
  readonly kind: "scheduled-check"
  readonly id?: ScheduledArtifactId
  readonly path: string
  readonly status: ScheduledCheckRemovalItemStatus
  readonly detail: string
}

export type RemoveManagedScheduledChecksOptions = {
  readonly configDir: string
  readonly homeDir?: string
  readonly platform?: SupportedPlatform
  readonly dryRun?: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly deps?: ScheduleDependencies
  readonly trackedArtifacts?: readonly ManagedArtifact[]
  readonly updateSyncState?: boolean
  readonly isProtectedPath?: (targetPath: string) => boolean
  /** Exact legacy schedule marker prefixes accepted alongside `SCHEDULE_MARKER_PREFIX`. */
  readonly legacyMarkerPrefixes?: readonly string[]
}

export type RemoveManagedScheduledChecksResult = {
  readonly ok: boolean
  readonly absent: boolean
  readonly items: readonly ScheduledCheckRemovalItem[]
  readonly removedFiles: readonly string[]
  readonly warnings: readonly string[]
  readonly errors: readonly string[]
}

function defaultRunCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): ScheduleCommandResult {
  const result = spawnSync(command, [...args], {
    encoding: "utf8",
    shell: false,
    timeout: 15_000,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    return {
      exitCode: 1,
      stdout: result.stdout === null ? "" : result.stdout,
      stderr: result.error.message,
      ...(typeof code === "string" ? { errorCode: code } : {}),
    }
  }
  return {
    exitCode: result.status === null ? 1 : result.status,
    stdout: result.stdout === null ? "" : result.stdout,
    stderr: result.stderr === null ? "" : result.stderr,
  }
}

function defaultGetUid(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatCommandFailure(result: ScheduleCommandResult): string {
  const stderr = result.stderr.trim()
  if (stderr.length > 0) return redactDiagnosticText(stderr)
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return redactDiagnosticText(stdout)
  return `exit ${result.exitCode}`
}

function isWindowsDriveOrUncPath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
}

function validateSchedulePath(value: string, label: string, platform: SupportedPlatform): void {
  if (value === "" || /[\0\r\n]/.test(value)) {
    throw new Error(`${label} must be a non-empty single-line path without NUL bytes.`)
  }
  if (platform === "win32") {
    if (!win32.isAbsolute(value) && !posix.isAbsolute(value)) {
      throw new Error(`${label} must be an absolute path: ${JSON.stringify(value)}`)
    }
    if (value.includes("%")) {
      throw new Error(
        `${label} cannot contain "%" for Windows Task Scheduler (Task Scheduler expands %VAR% references in <Command> and <Arguments>): ${JSON.stringify(value)}`,
      )
    }
  } else if (!posix.isAbsolute(value)) {
    throw new Error(`${label} must be an absolute POSIX path: ${JSON.stringify(value)}`)
  }
}

export function validateScheduleInterval(intervalMinutes: number): number {
  if (
    !Number.isSafeInteger(intervalMinutes) ||
    intervalMinutes < MIN_SCHEDULE_INTERVAL_MINUTES ||
    intervalMinutes > MAX_SCHEDULE_INTERVAL_MINUTES
  ) {
    throw new Error(
      `--interval must be an integer between ${MIN_SCHEDULE_INTERVAL_MINUTES} and ${MAX_SCHEDULE_INTERVAL_MINUTES} minutes, got ${String(intervalMinutes)}.`,
    )
  }
  return intervalMinutes
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
}

function unescapeXml(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}

/** Exact inverse of quoteWindowsProcessArg (Windows CommandLineToArgvW rules). */
function splitWindowsProcessArgs(commandLine: string): string[] {
  const args: string[] = []
  let i = 0
  while (i < commandLine.length) {
    while (i < commandLine.length && /\s/.test(commandLine[i]!)) i += 1
    if (i >= commandLine.length) break
    let current = ""
    let inQuotes = false
    while (i < commandLine.length) {
      const ch = commandLine[i]!
      if (!inQuotes && /\s/.test(ch)) break
      if (ch === "\\") {
        let backslashes = 0
        while (i < commandLine.length && commandLine[i] === "\\") {
          backslashes += 1
          i += 1
        }
        if (i < commandLine.length && commandLine[i] === '"') {
          current += "\\".repeat(Math.floor(backslashes / 2))
          if (backslashes % 2 === 1) {
            current += '"'
          } else {
            inQuotes = !inQuotes
          }
          i += 1
        } else {
          current += "\\".repeat(backslashes)
        }
      } else if (ch === '"') {
        inQuotes = !inQuotes
        i += 1
      } else {
        current += ch
        i += 1
      }
    }
    args.push(current)
  }
  return args
}

function matchesExpectedWindowsTaskXml(
  xml: string,
  configDir: string,
  checkoutDir?: string,
): boolean {
  if (!xml.includes(`<Description>${WIN32_TASK_DESCRIPTION}</Description>`)) {
    return false
  }
  const argsMatch = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(xml)
  if (argsMatch === null) return false
  const argv = splitWindowsProcessArgs(unescapeXml(argsMatch[1]!.trim()))
  if (argv.length < 5 || argv[1] !== "check" || argv[2] !== "--notify") {
    return false
  }
  const scriptArg = argv[0]!
  if (checkoutDir !== undefined) {
    const expectedScript = isWindowsDriveOrUncPath(checkoutDir)
      ? win32.join(checkoutDir, "scripts", "oc-sync.ts")
      : posix.join(checkoutDir, "scripts", "oc-sync.ts")
    if (!sameHostPath(scriptArg, expectedScript, "win32")) return false
  } else if (!scriptArg.toLowerCase().endsWith("\\scripts\\oc-sync.ts") && !scriptArg.toLowerCase().endsWith("/scripts/oc-sync.ts")) {
    return false
  }
  const flagValue = (flag: string): string | null => {
    const idx = argv.indexOf(flag)
    if (idx === -1 || idx + 1 >= argv.length) return null
    return argv[idx + 1]!
  }
  const recordedConfigDir = flagValue("--config-dir")
  if (recordedConfigDir === null || !sameHostPath(recordedConfigDir, configDir, "win32")) return false
  if (checkoutDir !== undefined) {
    const recordedCheckoutDir = flagValue("--checkout-dir")
    if (recordedCheckoutDir === null || !sameHostPath(recordedCheckoutDir, checkoutDir, "win32")) return false
  }
  return true
}

/** Quotes an argument for systemd ExecStart= (escaping \, ", % specifiers, and $ env expansion). */
export function quoteSystemdArg(value: string): string {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("%", "%%")
    .replaceAll("$", () => "$$")
  return `"${escaped}"`
}

/** Quotes an argument for Windows CreateProcessW / CommandLineToArgvW (no cmd.exe). */
export function quoteWindowsProcessArg(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) {
    return value
  }
  let out = '"'
  let backslashes = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (ch === "\\") {
      backslashes += 1
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"'
      backslashes = 0
    } else {
      if (backslashes > 0) {
        out += "\\".repeat(backslashes)
        backslashes = 0
      }
      out += ch
    }
  }
  if (backslashes > 0) {
    out += "\\".repeat(backslashes * 2)
  }
  out += '"'
  return out
}

function expectedMarkerLine(id: ScheduledArtifactId, prefix: string = SCHEDULE_MARKER_PREFIX): string {
  if (id === "darwin-launchagent") {
    return `<!-- ${prefix}${DARWIN_LAUNCHAGENT_LABEL} -->`
  }
  if (id === "linux-systemd-service") {
    return `# ${prefix}${LINUX_SYSTEMD_UNIT_BASE}.service`
  }
  if (id === "linux-systemd-timer") {
    return `# ${prefix}${LINUX_SYSTEMD_UNIT_BASE}.timer`
  }
  return `<!-- ${prefix}${WIN32_TASK_NAME} -->`
}

export function hasScheduleOwnershipMarker(
  content: string,
  id: ScheduledArtifactId,
  legacyMarkerPrefixes: readonly string[] = [],
): boolean {
  const accepted = new Set([
    expectedMarkerLine(id, SCHEDULE_MARKER_PREFIX),
    ...legacyMarkerPrefixes.map((prefix) => expectedMarkerLine(id, prefix)),
  ])
  return content.split(/\r?\n/).some((line) => accepted.has(line))
}

function parseExpectedSha256(artifact: ManagedArtifact): string | undefined {
  if (typeof artifact.sha256 === "string" && /^[0-9a-f]{64}$/i.test(artifact.sha256)) {
    return artifact.sha256.toLowerCase()
  }
  return undefined
}

function resolveLinuxSystemdUserDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  const rawXdg = typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : ""
  const base = rawXdg.length > 0 && posix.isAbsolute(rawXdg) ? rawXdg : posix.join(homeDir, ".config")
  return posix.join(base, "systemd", "user")
}

export function resolveScheduleTargets(options: {
  readonly platform: SupportedPlatform
  readonly homeDir: string
  readonly configDir: string
  readonly env?: NodeJS.ProcessEnv
}): readonly ScheduleTargetFile[] {
  const { platform, homeDir, configDir } = options
  const env = options.env === undefined ? process.env : options.env
  if (platform === "darwin") {
    return [
      {
        id: "darwin-launchagent",
        path: posix.join(homeDir, "Library", "LaunchAgents", `${DARWIN_LAUNCHAGENT_LABEL}.plist`),
        mode: 0o644,
      },
    ]
  }
  if (platform === "linux") {
    const unitDir = resolveLinuxSystemdUserDir(homeDir, env)
    return [
      {
        id: "linux-systemd-service",
        path: posix.join(unitDir, `${LINUX_SYSTEMD_UNIT_BASE}.service`),
        mode: 0o644,
      },
      {
        id: "linux-systemd-timer",
        path: posix.join(unitDir, `${LINUX_SYSTEMD_UNIT_BASE}.timer`),
        mode: 0o644,
      },
    ]
  }
  const winPath = isWindowsDriveOrUncPath(configDir)
    ? win32.join(configDir, WIN32_TASK_XML_FILENAME)
    : posix.join(configDir, WIN32_TASK_XML_FILENAME)
  return [
    {
      id: "win32-task",
      path: winPath,
      mode: 0o600,
    },
  ]
}

function formatOcSyncScriptPath(checkoutDir: string, platform: SupportedPlatform): string {
  if (platform === "win32" && isWindowsDriveOrUncPath(checkoutDir)) {
    return win32.join(checkoutDir, "scripts", "oc-sync.ts")
  }
  return posix.join(checkoutDir, "scripts", "oc-sync.ts")
}

export function renderScheduleFiles(options: {
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly configDir: string
  readonly homeDir: string
  readonly nodePath: string
  readonly intervalMinutes: number
  readonly env?: NodeJS.ProcessEnv
}): readonly RenderedScheduleFile[] {
  const { platform, checkoutDir, configDir, homeDir, nodePath, env } = options
  const intervalMinutes = validateScheduleInterval(options.intervalMinutes)
  validateSchedulePath(checkoutDir, "checkoutDir", platform)
  validateSchedulePath(configDir, "configDir", platform)
  validateSchedulePath(nodePath, "nodePath", platform)
  if (platform !== "win32") {
    validateSchedulePath(homeDir, "homeDir", platform)
  }

  const scriptPath = formatOcSyncScriptPath(checkoutDir, platform)
  const argv = [
    scriptPath,
    "check",
    "--notify",
    "--checkout-dir",
    checkoutDir,
    "--config-dir",
    configDir,
  ]
  const targets = resolveScheduleTargets({ platform, homeDir, configDir, env })

  if (platform === "darwin") {
    const target = targets[0]!
    const programArgs = [nodePath, ...argv]
      .map((arg) => `    <string>${escapeXml(arg)}</string>`)
      .join("\n")
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      expectedMarkerLine("darwin-launchagent"),
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key>",
      `  <string>${DARWIN_LAUNCHAGENT_LABEL}</string>`,
      "  <key>ProgramArguments</key>",
      "  <array>",
      programArgs,
      "  </array>",
      "  <key>StartInterval</key>",
      `  <integer>${intervalMinutes * 60}</integer>`,
      "  <key>RunAtLoad</key>",
      "  <false/>",
      "  <key>ProcessType</key>",
      "  <string>Background</string>",
      "</dict>",
      "</plist>",
      "",
    ].join("\n")
    return [{ ...target, content, sha256: sha256Text(content) }]
  }

  if (platform === "linux") {
    const serviceTarget = targets[0]!
    const timerTarget = targets[1]!
    const execStart = [nodePath, ...argv].map(quoteSystemdArg).join(" ")
    const serviceContent = [
      expectedMarkerLine("linux-systemd-service"),
      "[Unit]",
      "Description=OpenCode read-only configuration drift and update check",
      "",
      "[Service]",
      "Type=oneshot",
      `ExecStart=${execStart}`,
      "",
    ].join("\n")
    const timerContent = [
      expectedMarkerLine("linux-systemd-timer"),
      "[Unit]",
      `Description=Run OpenCode read-only drift and update check every ${intervalMinutes} minute(s)`,
      "",
      "[Timer]",
      "OnBootSec=5min",
      `OnUnitActiveSec=${intervalMinutes}min`,
      "Persistent=true",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n")
    return [
      { ...serviceTarget, content: serviceContent, sha256: sha256Text(serviceContent) },
      { ...timerTarget, content: timerContent, sha256: sha256Text(timerContent) },
    ]
  }

  const target = targets[0]!
  const escapedArgs = argv.map(quoteWindowsProcessArg).join(" ")
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    expectedMarkerLine("win32-task"),
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${WIN32_TASK_DESCRIPTION}</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <TimeTrigger>",
    "      <Repetition>",
    `        <Interval>PT${intervalMinutes}M</Interval>`,
    "        <StopAtDurationEnd>false</StopAtDurationEnd>",
    "      </Repetition>",
    "      <StartBoundary>2025-01-01T00:00:00</StartBoundary>",
    "      <Enabled>true</Enabled>",
    "    </TimeTrigger>",
    "    <RegistrationTrigger>",
    "      <Enabled>true</Enabled>",
    "    </RegistrationTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(nodePath)}</Command>`,
    `      <Arguments>${escapeXml(escapedArgs)}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n")
  return [{ ...target, content, sha256: sha256Text(content) }]
}

/**
 * Parses locale-independent `<Enabled>` flags from `schtasks.exe /Query /TN ... /XML` output.
 * Returns `"enabled"`, `"disabled"`, or `"invalid"` if the output is not a Task Scheduler XML document.
 */
export function parseWindowsTaskXmlEnabled(xml: string): "enabled" | "disabled" | "invalid" {
  if (!/<Task\b/i.test(xml)) {
    return "invalid"
  }
  const settingsMatch = /<Settings\b[^>]*>([\s\S]*?)<\/Settings>/i.exec(xml)
  if (settingsMatch !== null) {
    const enabledMatch = /<Enabled\b[^>]*>\s*(true|false)\s*<\/Enabled>/i.exec(settingsMatch[1]!)
    if (enabledMatch !== null && enabledMatch[1]!.toLowerCase() === "false") {
      return "disabled"
    }
  }
  const triggersMatch = /<Triggers\b[^>]*>([\s\S]*?)<\/Triggers>/i.exec(xml)
  if (triggersMatch !== null) {
    const triggerFlags = [...triggersMatch[1]!.matchAll(/<Enabled\b[^>]*>\s*(true|false)\s*<\/Enabled>/gi)]
    if (triggerFlags.length > 0 && triggerFlags.every((m) => m[1]!.toLowerCase() === "false")) {
      return "disabled"
    }
  }
  return "enabled"
}

function parseIntervalFromContent(content: string, platform: SupportedPlatform): number | null {
  if (platform === "darwin") {
    const match = /<key>StartInterval<\/key>\s*<integer>(\d+)<\/integer>/.exec(content)
    if (match === null) return null
    const seconds = Number(match[1])
    return Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : null
  }
  if (platform === "linux") {
    const match = /^OnUnitActiveSec=(\d+)min$/m.exec(content)
    return match !== null ? Number(match[1]) : null
  }
  const match = /<Interval>PT(\d+)M<\/Interval>/.exec(content)
  return match !== null ? Number(match[1]) : null
}

function formatLinuxSystemdUnavailable(result: ScheduleCommandResult): string {
  if (result.errorCode === "ENOENT") {
    return "systemctl was not found on PATH. On systems without systemd user timers, run `oc-sync check --notify` via cron instead."
  }
  const detail = formatCommandFailure(result)
  return `systemd user instance is not active (${detail}). Ensure \`systemd --user\` is running (or enable linger with \`loginctl enable-linger $USER\`), or schedule \`oc-sync check --notify\` via cron instead.`
}

function isKnownAbsentSchedulerResult(platform: SupportedPlatform, result: ScheduleCommandResult): boolean {
  if (result.errorCode !== undefined) return false
  const combined = `${result.stdout}\n${result.stderr}`
  if (platform === "darwin") {
    if (result.exitCode === 3 || result.exitCode === 113) return true
    return /could not find (?:specified )?service|no such process|not loaded|does not exist/i.test(combined)
  }
  if (platform === "linux") {
    if (/failed to connect to bus|no medium|not booted with systemd|permission denied|access denied/i.test(combined)) {
      return false
    }
    return /does not exist|not loaded|no such file|not found|unit .* could not be found|no files found/i.test(combined)
  }
  if (/0x80070005|access is denied|permission denied/i.test(combined)) {
    return false
  }
  return /0x80070002|ERROR_FILE_NOT_FOUND|cannot find the file|cannot find the path|does not exist|not found/i.test(combined)
}

/**
 * Locale-independent Windows absent-task check: accepts known error codes/messages directly,
 * and otherwise queries `schtasks.exe /Query /FO CSV /NH` (whose first column is the untranslated
 * task path `\\<TaskName>`) to prove the task is absent regardless of OS display language.
 */
function isWindowsTaskProvablyAbsent(
  result: ScheduleCommandResult,
  runCommand: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => ScheduleCommandResult,
  env: NodeJS.ProcessEnv,
): boolean {
  if (result.errorCode !== undefined) return false
  if (isKnownAbsentSchedulerResult("win32", result)) return true
  const combined = `${result.stdout}\n${result.stderr}`
  if (/0x80070005|access is denied|permission denied/i.test(combined)) {
    return false
  }
  const listing = runCommand("schtasks.exe", ["/Query", "/FO", "CSV", "/NH"], env)
  if (listing.errorCode !== undefined || listing.exitCode !== 0) {
    return false
  }
  const lines = listing.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return true
  const expectedLower = WIN32_TASK_NAME.toLowerCase()
  for (const line of lines) {
    const firstField = /^"([^"]*)"/.exec(line)
    if (firstField === null) return false
    const normalizedName = firstField[1]!.replace(/^\\+/, "").toLowerCase()
    if (normalizedName === expectedLower) return false
  }
  return true
}

function updateSyncStateScheduledArtifacts(
  configDir: string,
  scheduledArtifacts: readonly ManagedArtifact[],
  writeState: (dir: string, state: SyncState) => string = writeSyncState,
): void {
  const existing = readSyncState(configDir)
  if (existing === null) {
    if (scheduledArtifacts.length === 0) return
    const next: SyncState = {
      ...emptySyncState(),
      managedArtifacts: [...scheduledArtifacts],
    }
    writeState(configDir, next)
    return
  }
  const preserved = existing.managedArtifacts.filter((item) => item.kind !== "scheduled-check")
  writeState(configDir, {
    ...existing,
    managedArtifacts: [...preserved, ...scheduledArtifacts],
  })
}

function checkTargetWriteOwnership(
  targetPath: string,
  id: ScheduledArtifactId,
  configDir: string,
  trackedReceipt: ManagedArtifact | undefined,
  legacyMarkerPrefixes?: readonly string[],
): string | null {
  const parent = dirname(targetPath)
  const parentStat = lstatSync(parent, { throwIfNoEntry: false })
  if (parentStat !== undefined && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
    return `Refusing to write scheduled check into ${parent}: path is a symlink or not a directory.`
  }
  const existing = lstatSync(targetPath, { throwIfNoEntry: false })
  if (existing === undefined) return null
  if (existing.isSymbolicLink() || !existing.isFile()) {
    return `Refusing to overwrite ${targetPath}: existing path is a symlink or not a regular file.`
  }
  let current: string
  let actualSha: string | null
  try {
    current = readSafeTextFile(targetPath, configDir)
    actualSha = sha256SafeFile(targetPath, configDir)
  } catch (error) {
    return `Refusing to overwrite ${targetPath}: could not read existing file (${messageOf(error)}).`
  }
  if (!hasScheduleOwnershipMarker(current, id, legacyMarkerPrefixes)) {
    return `Refusing to overwrite unmanaged file at ${targetPath} (missing ${SCHEDULE_MARKER_PREFIX}marker).`
  }
  if (trackedReceipt === undefined) {
    return `Refusing to overwrite unowned scheduled check file at ${targetPath}: no matching receipt in sync-state.json.`
  }
  const expectedSha = parseExpectedSha256(trackedReceipt)
  if (expectedSha === undefined) {
    return `Refusing to overwrite ${targetPath}: sync-state.json receipt is missing a valid 64-hex sha256 digest.`
  }
  if (!sameHostPath(trackedReceipt.path, targetPath)) {
    return `Refusing to overwrite ${targetPath}: sync-state.json receipt points to ${trackedReceipt.path}.`
  }
  if (actualSha === null || actualSha.toLowerCase() !== expectedSha) {
    return `Refusing to overwrite ${targetPath}: file has been modified since oc-sync wrote it.`
  }
  return null
}

function verifyLiveOsRegistrationOwnership(options: {
  readonly platform: SupportedPlatform
  readonly env: NodeJS.ProcessEnv
  readonly runCommand: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => ScheduleCommandResult
  readonly darwinUid: number | null
  readonly targets: readonly ScheduleTargetFile[]
  readonly configDir: string
  readonly checkoutDir?: string
  readonly expectOwned: boolean
  readonly legacyMarkerPrefixes?: readonly string[]
}): string | null {
  const { platform, env, runCommand, darwinUid, targets, configDir, checkoutDir, expectOwned, legacyMarkerPrefixes } = options
  if (platform === "darwin") {
    if (darwinUid === null) {
      return "Cannot inspect LaunchAgent: unable to determine macOS user UID."
    }
    const target = `gui/${darwinUid}/${DARWIN_LAUNCHAGENT_LABEL}`
    const probe = runCommand("launchctl", ["print", target], env)
    if (probe.errorCode === "ENOENT") {
      return "launchctl was not found on PATH; cannot verify LaunchAgent."
    }
    if (probe.exitCode === 0) {
      if (!expectOwned) {
        return `Refusing to replace existing unowned LaunchAgent ${DARWIN_LAUNCHAGENT_LABEL} in gui/${darwinUid} (not tracked in sync-state.json).`
      }
      const plistPath = targets[0]!.path
      if (!probe.stdout.includes(plistPath) || !probe.stdout.includes("oc-sync.ts")) {
        return `Refusing to modify foreign LaunchAgent ${DARWIN_LAUNCHAGENT_LABEL} in gui/${darwinUid}: live registration does not match managed plist ${plistPath}.`
      }
      return null
    }
    if (isKnownAbsentSchedulerResult("darwin", probe)) {
      return null
    }
    return `Could not verify existing LaunchAgent ${DARWIN_LAUNCHAGENT_LABEL} (exit ${probe.exitCode}): ${formatCommandFailure(probe)}`
  }

  if (platform === "linux") {
    const unitSpecs: ReadonlyArray<{ readonly id: ScheduledArtifactId; readonly unit: string }> = [
      { id: "linux-systemd-timer", unit: `${LINUX_SYSTEMD_UNIT_BASE}.timer` },
      { id: "linux-systemd-service", unit: `${LINUX_SYSTEMD_UNIT_BASE}.service` },
    ]
    for (const { id, unit } of unitSpecs) {
      const probe = runCommand("systemctl", ["--user", "cat", unit], env)
      if (probe.errorCode === "ENOENT" || /failed to connect to bus|no medium|not booted with systemd/i.test(probe.stderr)) {
        return formatLinuxSystemdUnavailable(probe)
      }
      if (probe.exitCode === 0) {
        if (!expectOwned) {
          return `Refusing to overwrite existing unowned systemd unit ${unit} (not tracked in sync-state.json).`
        }
        if (!hasScheduleOwnershipMarker(probe.stdout, id, legacyMarkerPrefixes)) {
          return `Refusing to modify foreign systemd unit ${unit}: live registration is missing the ${SCHEDULE_MARKER_PREFIX}marker.`
        }
        continue
      }
      if (!isKnownAbsentSchedulerResult("linux", probe)) {
        return `Could not inspect existing systemd unit ${unit} (exit ${probe.exitCode}): ${formatCommandFailure(probe)}`
      }
    }
    return null
  }

  const probe = runCommand("schtasks.exe", ["/Query", "/TN", WIN32_TASK_NAME, "/XML"], env)
  if (probe.errorCode === "ENOENT") {
    return "schtasks.exe was not found on PATH; cannot verify Windows Scheduled Task."
  }
  if (probe.exitCode === 0) {
    if (!expectOwned) {
      return `Refusing to overwrite existing unowned Windows Scheduled Task ${WIN32_TASK_NAME} (not tracked in sync-state.json).`
    }
    if (!matchesExpectedWindowsTaskXml(probe.stdout, configDir, checkoutDir)) {
      return `Refusing to modify foreign Windows Scheduled Task ${WIN32_TASK_NAME}: live task action does not match expected checkout/config paths for ${configDir}.`
    }
    return null
  }
  if (isWindowsTaskProvablyAbsent(probe, runCommand, env)) {
    return null
  }
  return `Could not verify existing Windows Scheduled Task ${WIN32_TASK_NAME} (exit ${probe.exitCode}): ${formatCommandFailure(probe)}`
}

function probeLinuxPriorTimerState(
  env: NodeJS.ProcessEnv,
  runCommand: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => ScheduleCommandResult,
): { readonly ok: true; readonly enabled: boolean; readonly active: boolean } | { readonly ok: false; readonly error: string } {
  const timerUnit = `${LINUX_SYSTEMD_UNIT_BASE}.timer`

  const enProbe = runCommand("systemctl", ["--user", "is-enabled", timerUnit], env)
  if (enProbe.errorCode === "ENOENT" || /failed to connect to bus|no medium|not booted with systemd/i.test(enProbe.stderr)) {
    return { ok: false, error: formatLinuxSystemdUnavailable(enProbe) }
  }
  const enOut = enProbe.stdout.trim().toLowerCase()
  let enabled: boolean
  if (enProbe.exitCode === 0 && enOut === "enabled") {
    enabled = true
  } else if (
    enOut === "disabled" ||
    enOut === "static" ||
    enOut === "indirect" ||
    enOut === "not-found" ||
    isKnownAbsentSchedulerResult("linux", enProbe)
  ) {
    enabled = false
  } else {
    return {
      ok: false,
      error: `Could not establish prior systemd timer enablement state for ${timerUnit} (exit ${enProbe.exitCode}): ${formatCommandFailure(enProbe)}`,
    }
  }

  const actProbe = runCommand("systemctl", ["--user", "is-active", timerUnit], env)
  if (actProbe.errorCode === "ENOENT" || /failed to connect to bus|no medium|not booted with systemd/i.test(actProbe.stderr)) {
    return { ok: false, error: formatLinuxSystemdUnavailable(actProbe) }
  }
  const actOut = actProbe.stdout.trim().toLowerCase()
  let active: boolean
  if (actProbe.exitCode === 0 && actOut === "active") {
    active = true
  } else if (
    actOut === "inactive" ||
    actOut === "dead" ||
    actOut === "failed" ||
    actOut === "deactivating" ||
    isKnownAbsentSchedulerResult("linux", actProbe)
  ) {
    active = false
  } else {
    return {
      ok: false,
      error: `Could not establish prior systemd timer active state for ${timerUnit} (exit ${actProbe.exitCode}): ${formatCommandFailure(actProbe)}`,
    }
  }

  return { ok: true, enabled, active }
}

function rollbackLinuxSystemdRegistration(options: {
  readonly env: NodeJS.ProcessEnv
  readonly runCommand: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => ScheduleCommandResult
  readonly snapshots: readonly FileSnapshot[]
  readonly priorEnabled: boolean
  readonly priorActive: boolean
  readonly warnings: string[]
}): void {
  const { env, runCommand, snapshots, priorEnabled, priorActive, warnings } = options
  const timerUnit = `${LINUX_SYSTEMD_UNIT_BASE}.timer`

  // Undo any new/partial enablement or activation BEFORE deleting or replacing unit files.
  if (!priorEnabled && !priorActive) {
    const undo = runCommand("systemctl", ["--user", "disable", "--now", timerUnit], env)
    if (undo.exitCode !== 0 && !isKnownAbsentSchedulerResult("linux", undo)) {
      warnings.push(`Could not undo partial systemd timer enablement during rollback: ${formatCommandFailure(undo)}`)
    }
  } else if (!priorEnabled) {
    const undo = runCommand("systemctl", ["--user", "disable", timerUnit], env)
    if (undo.exitCode !== 0 && !isKnownAbsentSchedulerResult("linux", undo)) {
      warnings.push(`Could not undo partial systemd timer enable during rollback: ${formatCommandFailure(undo)}`)
    }
  } else if (!priorActive) {
    const undo = runCommand("systemctl", ["--user", "stop", timerUnit], env)
    if (undo.exitCode !== 0 && !isKnownAbsentSchedulerResult("linux", undo)) {
      warnings.push(`Could not stop systemd timer during rollback: ${formatCommandFailure(undo)}`)
    }
  }

  restoreFileSnapshots(snapshots, warnings)
  const reload = runCommand("systemctl", ["--user", "daemon-reload"], env)
  if (reload.exitCode !== 0) {
    warnings.push(`Could not reload previous systemd units during rollback: ${formatCommandFailure(reload)}`)
  }

  if (priorEnabled && priorActive) {
    const restore = runCommand("systemctl", ["--user", "enable", "--now", timerUnit], env)
    if (restore.exitCode !== 0) {
      warnings.push(`Could not restore prior systemd timer state during rollback: ${formatCommandFailure(restore)}`)
    }
  } else if (priorEnabled) {
    const restore = runCommand("systemctl", ["--user", "enable", timerUnit], env)
    if (restore.exitCode !== 0) {
      warnings.push(`Could not restore prior systemd timer enablement during rollback: ${formatCommandFailure(restore)}`)
    }
  } else if (priorActive) {
    const restore = runCommand("systemctl", ["--user", "start", timerUnit], env)
    if (restore.exitCode !== 0) {
      warnings.push(`Could not restart prior systemd timer during rollback: ${formatCommandFailure(restore)}`)
    }
  }
}

/**
 * Fail-closed native OS scheduler unregistration.
 * Only explicit "not found / not loaded / does not exist" results are treated as already absent.
 * Missing binaries (`ENOENT`), unreachable daemons, missing UID, or arbitrary non-zero exits fail closed.
 */
export function unregisterScheduledCheck(options: {
  readonly platform: SupportedPlatform
  readonly env?: NodeJS.ProcessEnv
  readonly deps?: ScheduleDependencies
}): { readonly ok: boolean; readonly warnings: readonly string[]; readonly error?: string } {
  const env = options.env === undefined ? process.env : options.env
  const runCommand = options.deps?.runCommand === undefined ? defaultRunCommand : options.deps.runCommand
  const getUid = options.deps?.getUid === undefined ? defaultGetUid : options.deps.getUid
  const warnings: string[] = []

  if (options.platform === "darwin") {
    const uid = getUid()
    if (uid === null) {
      return {
        ok: false,
        warnings,
        error: "Cannot unregister LaunchAgent: unable to determine macOS user UID.",
      }
    }
    const target = `gui/${uid}/${DARWIN_LAUNCHAGENT_LABEL}`
    const bootout = runCommand("launchctl", ["bootout", target], env)
    if (bootout.errorCode === "ENOENT") {
      return {
        ok: false,
        warnings,
        error: "launchctl was not found on PATH; cannot unregister LaunchAgent.",
      }
    }
    if (bootout.exitCode !== 0 && !isKnownAbsentSchedulerResult("darwin", bootout)) {
      return {
        ok: false,
        warnings,
        error: `launchctl bootout ${target} failed (exit ${bootout.exitCode}): ${formatCommandFailure(bootout)}`,
      }
    }
    return { ok: true, warnings }
  }

  if (options.platform === "linux") {
    const timerUnit = `${LINUX_SYSTEMD_UNIT_BASE}.timer`
    const disable = runCommand("systemctl", ["--user", "disable", "--now", timerUnit], env)
    if (disable.errorCode === "ENOENT" || /failed to connect to bus|no medium|not booted with systemd/i.test(disable.stderr)) {
      return {
        ok: false,
        warnings,
        error: formatLinuxSystemdUnavailable(disable),
      }
    }
    if (disable.exitCode !== 0 && !isKnownAbsentSchedulerResult("linux", disable)) {
      return {
        ok: false,
        warnings,
        error: `systemctl --user disable --now ${timerUnit} failed (exit ${disable.exitCode}): ${formatCommandFailure(disable)}`,
      }
    }
    return { ok: true, warnings }
  }

  const del = runCommand("schtasks.exe", ["/Delete", "/TN", WIN32_TASK_NAME, "/F"], env)
  if (del.errorCode === "ENOENT") {
    return {
      ok: false,
      warnings,
      error: "schtasks.exe was not found on PATH; cannot unregister Windows Scheduled Task.",
    }
  }
  if (del.exitCode !== 0 && !isWindowsTaskProvablyAbsent(del, runCommand, env)) {
    return {
      ok: false,
      warnings,
      error: `schtasks.exe /Delete failed (exit ${del.exitCode}): ${formatCommandFailure(del)}`,
    }
  }
  return { ok: true, warnings }
}

type FileSnapshot =
  | { readonly path: string; readonly existed: false }
  | { readonly path: string; readonly existed: true; readonly content: Buffer; readonly mode: number }

function restoreFileSnapshots(snapshots: readonly FileSnapshot[], warnings: string[]): void {
  for (const snap of snapshots) {
    try {
      if (snap.existed) {
        atomicWriteFile(snap.path, snap.content, { mode: snap.mode })
      } else {
        rmSync(snap.path, { force: true })
      }
    } catch (error) {
      warnings.push(`Rollback failed for ${snap.path}: ${messageOf(error)}`)
    }
  }
}

export function installSchedule(options: ScheduleInstallOptions): ScheduleActionResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  const dryRun = options.dryRun === true
  const env = options.env === undefined ? process.env : options.env
  const homeDir = options.homeDir !== undefined ? resolve(options.homeDir) : homedir()
  const checkoutDir = platform === process.platform ? resolve(options.checkoutDir) : options.checkoutDir
  const configDir = resolve(options.configDir)
  const nodePath = options.nodePath === undefined ? process.execPath : options.nodePath
  const runCommand = options.deps?.runCommand === undefined ? defaultRunCommand : options.deps.runCommand
  const getUid = options.deps?.getUid === undefined ? defaultGetUid : options.deps.getUid
  const writeState = options.deps?.writeSyncState === undefined ? writeSyncState : options.deps.writeSyncState

  let intervalMinutes: number
  let rendered: readonly RenderedScheduleFile[]
  try {
    intervalMinutes = validateScheduleInterval(
      options.intervalMinutes === undefined ? DEFAULT_SCHEDULE_INTERVAL_MINUTES : options.intervalMinutes,
    )
    rendered = renderScheduleFiles({
      platform,
      checkoutDir,
      configDir,
      homeDir,
      nodePath,
      intervalMinutes,
      env,
    })
  } catch (error) {
    const message = messageOf(error)
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun,
      platform,
      status: "failed",
      files: [],
      detail: message,
      warnings: [],
      errors: [message],
    }
  }

  const filePaths = rendered.map((file) => file.path)
  const errors: string[] = []
  const warnings: string[] = []

  let existingTracked: readonly ManagedArtifact[] = []
  try {
    const state = readSyncState(configDir)
    if (state !== null) {
      existingTracked = state.managedArtifacts.filter((a) => a.kind === "scheduled-check")
    }
  } catch (error) {
    const msg = `Cannot install scheduled check: failed to read sync-state.json (${messageOf(error)}).`
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: msg,
      warnings,
      errors: [msg],
    }
  }

  const trackedById = new Map<string, ManagedArtifact>()
  for (const artifact of existingTracked) {
    if (artifact.id !== undefined) trackedById.set(artifact.id, artifact)
  }

  for (const file of rendered) {
    const safetyError = checkTargetWriteOwnership(
      file.path,
      file.id,
      configDir,
      trackedById.get(file.id),
      options.legacyMarkerPrefixes,
    )
    if (safetyError !== null) errors.push(safetyError)
  }
  if (errors.length > 0) {
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: errors.join("; "),
      warnings,
      errors,
    }
  }

  if (dryRun) {
    return {
      ok: true,
      exitCode: EXIT_OK,
      action: "install",
      dryRun: true,
      platform,
      status: "planned",
      intervalMinutes,
      files: filePaths,
      detail: `Would install ${platform} scheduled check every ${intervalMinutes} minute(s): ${filePaths.join(", ")}.`,
      warnings,
      errors: [],
    }
  }

  // Preflight OS scheduler availability before writing files so we never leave orphan units.
  if (platform === "linux") {
    const probe = runCommand("systemctl", ["--user", "show-environment"], env)
    if (probe.exitCode !== 0) {
      const msg = formatLinuxSystemdUnavailable(probe)
      return {
        ok: false,
        exitCode: EXIT_ERROR,
        action: "install",
        dryRun: false,
        platform,
        status: "failed",
        intervalMinutes,
        files: filePaths,
        detail: msg,
        warnings,
        errors: [msg],
      }
    }
  }
  let darwinUid: number | null = null
  if (platform === "darwin") {
    darwinUid = getUid()
    if (darwinUid === null) {
      const msg = "Cannot register LaunchAgent: unable to determine macOS user UID."
      return {
        ok: false,
        exitCode: EXIT_ERROR,
        action: "install",
        dryRun: false,
        platform,
        status: "failed",
        intervalMinutes,
        files: filePaths,
        detail: msg,
        warnings,
        errors: [msg],
      }
    }
  }

  const hadOwnedInstall = rendered.every((file) => trackedById.has(file.id))
  const liveOwnershipError = verifyLiveOsRegistrationOwnership({
    platform,
    env,
    runCommand,
    darwinUid,
    targets: rendered,
    configDir,
    checkoutDir,
    expectOwned: hadOwnedInstall,
    legacyMarkerPrefixes: options.legacyMarkerPrefixes,
  })
  if (liveOwnershipError !== null) {
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun: false,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: liveOwnershipError,
      warnings,
      errors: [liveOwnershipError],
    }
  }

  // Capture prior Linux systemd enablement/activation state fail-closed before mutating anything.
  let priorLinuxEnabled = false
  let priorLinuxActive = false
  if (platform === "linux") {
    const priorState = probeLinuxPriorTimerState(env, runCommand)
    if (!priorState.ok) {
      return {
        ok: false,
        exitCode: EXIT_ERROR,
        action: "install",
        dryRun: false,
        platform,
        status: "failed",
        intervalMinutes,
        files: filePaths,
        detail: priorState.error,
        warnings,
        errors: [priorState.error],
      }
    }
    priorLinuxEnabled = priorState.enabled
    priorLinuxActive = priorState.active
  }

  // Snapshot existing owned definition files before writing so any failure rolls back cleanly.
  const snapshots: FileSnapshot[] = []
  try {
    for (const file of rendered) {
      const st = lstatSync(file.path, { throwIfNoEntry: false })
      if (st !== undefined) {
        snapshots.push({
          path: file.path,
          existed: true,
          content: readFileSync(file.path),
          mode: st.mode & 0o777,
        })
      } else {
        snapshots.push({ path: file.path, existed: false })
      }
    }
  } catch (error) {
    const msg = `Failed to snapshot existing scheduled check file(s): ${messageOf(error)}`
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun: false,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: msg,
      warnings,
      errors: [msg],
    }
  }

  try {
    for (const file of rendered) {
      mkdirSync(dirname(file.path), { recursive: true })
      atomicWriteFile(file.path, file.content, { mode: file.mode })
    }
  } catch (error) {
    restoreFileSnapshots(snapshots, warnings)
    const msg = `Failed to write scheduled check file(s): ${messageOf(error)}`
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun: false,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: msg,
      warnings,
      errors: [msg],
    }
  }

  // Register with native OS scheduler
  let registerError: string | null = null
  let bootedOutExistingDarwin = false
  if (platform === "darwin" && darwinUid !== null) {
    const domain = `gui/${darwinUid}`
    const serviceTarget = `${domain}/${DARWIN_LAUNCHAGENT_LABEL}`
    if (hadOwnedInstall) {
      const bootout = runCommand("launchctl", ["bootout", serviceTarget], env)
      if (bootout.exitCode === 0) {
        bootedOutExistingDarwin = true
      } else if (!isKnownAbsentSchedulerResult("darwin", bootout)) {
        registerError = `launchctl bootout ${serviceTarget} failed (exit ${bootout.exitCode}): ${formatCommandFailure(bootout)}`
      }
    }
    if (registerError === null) {
      const bootstrap = runCommand("launchctl", ["bootstrap", domain, rendered[0]!.path], env)
      if (bootstrap.exitCode !== 0) {
        registerError = `launchctl bootstrap ${domain} failed (exit ${bootstrap.exitCode}): ${formatCommandFailure(bootstrap)}`
      }
    }
  } else if (platform === "linux") {
    const reload = runCommand("systemctl", ["--user", "daemon-reload"], env)
    if (reload.exitCode !== 0) {
      registerError = `systemctl --user daemon-reload failed: ${formatCommandFailure(reload)}`
    } else {
      const enable = runCommand("systemctl", ["--user", "enable", "--now", `${LINUX_SYSTEMD_UNIT_BASE}.timer`], env)
      if (enable.exitCode !== 0) {
        registerError = `systemctl --user enable --now ${LINUX_SYSTEMD_UNIT_BASE}.timer failed: ${formatCommandFailure(enable)}`
      }
    }
  } else {
    const create = runCommand(
      "schtasks.exe",
      ["/Create", "/TN", WIN32_TASK_NAME, "/XML", rendered[0]!.path, "/F"],
      env,
    )
    if (create.exitCode !== 0) {
      registerError = `schtasks.exe /Create failed (exit ${create.exitCode}): ${formatCommandFailure(create)}`
    }
  }

  if (registerError !== null) {
    if (platform === "linux") {
      rollbackLinuxSystemdRegistration({
        env,
        runCommand,
        snapshots,
        priorEnabled: priorLinuxEnabled,
        priorActive: priorLinuxActive,
        warnings,
      })
    } else {
      restoreFileSnapshots(snapshots, warnings)
      if (platform === "darwin" && darwinUid !== null && bootedOutExistingDarwin) {
        const rebootstrap = runCommand("launchctl", ["bootstrap", `gui/${darwinUid}`, rendered[0]!.path], env)
        if (rebootstrap.exitCode !== 0) {
          warnings.push(`Could not restore previous LaunchAgent after failed update: ${formatCommandFailure(rebootstrap)}`)
        }
      }
    }
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun: false,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: registerError,
      warnings,
      errors: [registerError],
    }
  }

  const artifacts: ManagedArtifact[] = rendered.map((file) => ({
    kind: "scheduled-check",
    id: file.id,
    path: file.path,
    sha256: file.sha256,
  }))
  try {
    updateSyncStateScheduledArtifacts(configDir, artifacts, writeState)
  } catch (error) {
    const persistError = `Failed to persist scheduled check receipt in sync-state.json: ${messageOf(error)}`
    if (!hadOwnedInstall) {
      // Unregister BEFORE restoring/deleting definition files so systemd/launchd/schtasks
      // can cleanly disable symlinks and active registrations while definitions exist on disk.
      const undo = unregisterScheduledCheck({ platform, env, deps: options.deps })
      warnings.push(...undo.warnings)
      if (!undo.ok && undo.error !== undefined) {
        warnings.push(`Could not undo new OS scheduler registration during rollback: ${undo.error}`)
      }
      restoreFileSnapshots(snapshots, warnings)
      if (platform === "linux") {
        const reload = runCommand("systemctl", ["--user", "daemon-reload"], env)
        if (reload.exitCode !== 0) {
          warnings.push(`Could not reload systemd units during rollback: ${formatCommandFailure(reload)}`)
        }
      }
    } else if (platform === "darwin" && darwinUid !== null) {
      const domain = `gui/${darwinUid}`
      runCommand("launchctl", ["bootout", `${domain}/${DARWIN_LAUNCHAGENT_LABEL}`], env)
      restoreFileSnapshots(snapshots, warnings)
      const rebootstrap = runCommand("launchctl", ["bootstrap", domain, rendered[0]!.path], env)
      if (rebootstrap.exitCode !== 0) {
        warnings.push(`Could not restore previous LaunchAgent during rollback: ${formatCommandFailure(rebootstrap)}`)
      }
    } else if (platform === "linux") {
      rollbackLinuxSystemdRegistration({
        env,
        runCommand,
        snapshots,
        priorEnabled: priorLinuxEnabled,
        priorActive: priorLinuxActive,
        warnings,
      })
    } else {
      restoreFileSnapshots(snapshots, warnings)
      const restore = runCommand(
        "schtasks.exe",
        ["/Create", "/TN", WIN32_TASK_NAME, "/XML", rendered[0]!.path, "/F"],
        env,
      )
      if (restore.exitCode !== 0) {
        warnings.push(`Could not restore previous Windows Scheduled Task during rollback: ${formatCommandFailure(restore)}`)
      }
    }
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "install",
      dryRun: false,
      platform,
      status: "failed",
      intervalMinutes,
      files: filePaths,
      detail: persistError,
      warnings,
      errors: [persistError],
    }
  }

  return {
    ok: true,
    exitCode: EXIT_OK,
    action: "install",
    dryRun: false,
    platform,
    status: "installed",
    intervalMinutes,
    files: filePaths,
    detail: `Installed ${platform} scheduled read-only check every ${intervalMinutes} minute(s).`,
    warnings,
    errors: [],
  }
}

/**
 * Single authoritative atomic removal lifecycle for scheduled-check artifacts,
 * shared by both `oc-sync schedule remove` and `oc-sync uninstall`.
 *
 * Guarantees:
 * 1. Atomic multi-file preflight across ALL scheduled-check artifacts and canonical targets
 *    (verifying canonical path, protected-path safety, regular file, sync-state sha256 receipt,
 *    and ownership marker) BEFORE unregistering or deleting any file.
 * 2. Fail-closed OS unregistration BEFORE deleting any file or clearing sync-state.json.
 * 3. Still checks/unregisters the OS scheduler when definition files on disk are already absent.
 */
export function removeManagedScheduledChecks(
  options: RemoveManagedScheduledChecksOptions,
): RemoveManagedScheduledChecksResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  const dryRun = options.dryRun === true
  const env = options.env === undefined ? process.env : options.env
  const homeDir = options.homeDir !== undefined ? resolve(options.homeDir) : homedir()
  const configDir = resolve(options.configDir)
  const runCommand = options.deps?.runCommand === undefined ? defaultRunCommand : options.deps.runCommand
  const writeState = options.deps?.writeSyncState === undefined ? writeSyncState : options.deps.writeSyncState

  const targets = resolveScheduleTargets({ platform, homeDir, configDir, env })
  const targetById = new Map<ScheduledArtifactId, ScheduleTargetFile>()
  for (const target of targets) {
    targetById.set(target.id, target)
  }

  let trackedArtifacts: readonly ManagedArtifact[]
  if (options.trackedArtifacts !== undefined) {
    trackedArtifacts = options.trackedArtifacts
  } else {
    try {
      const state = readSyncState(configDir)
      trackedArtifacts = state === null ? [] : state.managedArtifacts.filter((a) => a.kind === "scheduled-check")
    } catch (error) {
      const detail = `Cannot remove scheduled check: failed to read sync-state.json (${messageOf(error)}).`
      return {
        ok: false,
        absent: false,
        items: targets.map((t) => ({
          kind: "scheduled-check",
          id: t.id,
          path: t.path,
          status: "refused",
          detail,
        })),
        removedFiles: [],
        warnings: [],
        errors: [detail],
      }
    }
  }

  type PreflightOutcome =
    | {
        readonly ok: true
        readonly target: ScheduleTargetFile
        readonly artifact: ManagedArtifact
        readonly exists: boolean
      }
    | {
        readonly ok: false
        readonly id?: ScheduledArtifactId
        readonly path: string
        readonly detail: string
      }

  const artifactOutcomes: PreflightOutcome[] = []
  const validatedIds = new Set<ScheduledArtifactId>()

  for (const artifact of trackedArtifacts) {
    const scheduleId = SCHEDULE_ARTIFACT_IDS.find(
      (candidate): candidate is ScheduledArtifactId => candidate === artifact.id,
    )
    if (scheduleId === undefined) {
      artifactOutcomes.push({
        ok: false,
        path: artifact.path,
        detail: `Refusing to remove scheduled-check artifact at ${artifact.path}: missing or unknown schedule id ${JSON.stringify(artifact.id)}.`,
      })
      continue
    }

    const canonicalTarget = targetById.get(scheduleId)
    if (canonicalTarget === undefined) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: artifact.path,
        detail: `Refusing to remove scheduled-check artifact ${scheduleId}: not applicable on platform ${platform}.`,
      })
      continue
    }

    if (validatedIds.has(scheduleId)) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: artifact.path,
        detail: `Refusing to remove scheduled-check ${scheduleId}: duplicate receipt entry in sync-state.json.`,
      })
      continue
    }

    const canonicalPath = resolve(canonicalTarget.path)
    if (!sameHostPath(artifact.path, canonicalPath, platform)) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: artifact.path,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${artifact.path}: path does not match canonical destination ${canonicalPath}.`,
      })
      continue
    }

    if (
      isProtectedUserPath(canonicalPath, configDir) ||
      (options.isProtectedPath !== undefined && options.isProtectedPath(canonicalPath))
    ) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove protected user path: ${canonicalPath}`,
      })
      continue
    }

    const expectedSha = parseExpectedSha256(artifact)
    if (expectedSha === undefined) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${canonicalPath}: sync-state.json is missing a valid 64-hex sha256 digest.`,
      })
      continue
    }

    const parent = dirname(canonicalPath)
    const parentStat = lstatSync(parent, { throwIfNoEntry: false })
    if (parentStat !== undefined && (parentStat.isSymbolicLink() || !parentStat.isDirectory())) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${canonicalPath}: parent directory ${parent} is a symlink or not a regular directory.`,
      })
      continue
    }

    const st = lstatSync(canonicalPath, { throwIfNoEntry: false })
    if (st === undefined) {
      validatedIds.add(scheduleId)
      artifactOutcomes.push({
        ok: true,
        target: { ...canonicalTarget, path: canonicalPath },
        artifact,
        exists: false,
      })
      continue
    }

    if (st.isSymbolicLink() || !st.isFile()) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${canonicalPath}: path is a symlink or not a regular file.`,
      })
      continue
    }

    let content: string
    let actualSha: string | null
    try {
      content = readSafeTextFile(canonicalPath, configDir)
      actualSha = sha256SafeFile(canonicalPath, configDir)
    } catch (error) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${canonicalPath}: could not read file (${messageOf(error)}).`,
      })
      continue
    }

    if (actualSha === null || actualSha.toLowerCase() !== expectedSha) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${canonicalPath}: file has been modified since oc-sync wrote it.`,
      })
      continue
    }

    if (!hasScheduleOwnershipMarker(content, scheduleId, options.legacyMarkerPrefixes)) {
      artifactOutcomes.push({
        ok: false,
        id: scheduleId,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${scheduleId} at ${canonicalPath}: missing oc-sync schedule ownership marker.`,
      })
      continue
    }

    validatedIds.add(scheduleId)
    artifactOutcomes.push({
      ok: true,
      target: { ...canonicalTarget, path: canonicalPath },
      artifact,
      exists: true,
    })
  }

  // Also check any canonical target files on disk that are NOT covered by a valid receipt in sync-state.json.
  const untrackedTargetFailures: Array<{ readonly id: ScheduledArtifactId; readonly path: string; readonly detail: string }> = []
  for (const target of targets) {
    if (validatedIds.has(target.id)) continue
    // Skip if already reported as a failed tracked artifact for this id.
    if (artifactOutcomes.some((o) => !o.ok && o.id === target.id)) continue
    const canonicalPath = resolve(target.path)
    const st = lstatSync(canonicalPath, { throwIfNoEntry: false })
    if (st === undefined) continue
    if (st.isSymbolicLink() || !st.isFile()) {
      untrackedTargetFailures.push({
        id: target.id,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${target.id} at ${canonicalPath}: path is a symlink or not a regular file.`,
      })
    } else {
      untrackedTargetFailures.push({
        id: target.id,
        path: canonicalPath,
        detail: `Refusing to remove scheduled-check ${target.id} at ${canonicalPath}: missing matching receipt in sync-state.json.`,
      })
    }
  }

  const directFailureDetails = [
    ...artifactOutcomes.filter((o): o is Extract<PreflightOutcome, { ok: false }> => !o.ok).map((o) => o.detail),
    ...untrackedTargetFailures.map((f) => f.detail),
  ]

  // Atomic preflight: if ANY scheduled-check artifact or canonical target failed ownership checks,
  // refuse ALL of them without unregistering or deleting anything.
  if (directFailureDetails.length > 0) {
    const items: ScheduledCheckRemovalItem[] = []
    for (const outcome of artifactOutcomes) {
      if (!outcome.ok) {
        items.push({
          kind: "scheduled-check",
          ...(outcome.id !== undefined ? { id: outcome.id } : {}),
          path: outcome.path,
          status: "refused",
          detail: outcome.detail,
        })
      } else {
        items.push({
          kind: "scheduled-check",
          id: outcome.target.id,
          path: outcome.target.path,
          status: "refused",
          detail: `Refusing to remove scheduled-check ${outcome.target.id} at ${outcome.target.path}: sibling scheduled-check artifact failed ownership verification.`,
        })
      }
    }
    for (const failure of untrackedTargetFailures) {
      items.push({
        kind: "scheduled-check",
        id: failure.id,
        path: failure.path,
        status: "refused",
        detail: failure.detail,
      })
    }
    return {
      ok: false,
      absent: false,
      items,
      removedFiles: [],
      warnings: [],
      errors: directFailureDetails,
    }
  }

  const verifiedEntries = artifactOutcomes.filter(
    (o): o is Extract<PreflightOutcome, { ok: true }> => o.ok,
  )

  if (verifiedEntries.length === 0) {
    return {
      ok: true,
      absent: true,
      items: [],
      removedFiles: [],
      warnings: [],
      errors: [],
    }
  }

  if (dryRun) {
    const items: ScheduledCheckRemovalItem[] = verifiedEntries.map((entry) => ({
      kind: "scheduled-check",
      id: entry.target.id,
      path: entry.target.path,
      status: "planned",
      detail: entry.exists
        ? `Would unregister and remove managed scheduled check ${entry.target.id} at ${entry.target.path}.`
        : `Would unregister scheduled check ${entry.target.id} (definition file ${entry.target.path} is already absent).`,
    }))
    return {
      ok: true,
      absent: false,
      items,
      removedFiles: [],
      warnings: [],
      errors: [],
    }
  }

  // Verify live OS registration identity BEFORE unregistering or deleting any file,
  // so a stale receipt (especially when files on disk are absent) can never delete a foreign task.
  const getUid = options.deps?.getUid === undefined ? defaultGetUid : options.deps.getUid
  const liveOwnershipError = verifyLiveOsRegistrationOwnership({
    platform,
    env,
    runCommand,
    darwinUid: platform === "darwin" ? getUid() : null,
    targets: verifiedEntries.map((entry) => entry.target),
    configDir,
    expectOwned: true,
    legacyMarkerPrefixes: options.legacyMarkerPrefixes,
  })
  if (liveOwnershipError !== null) {
    const items: ScheduledCheckRemovalItem[] = verifiedEntries.map((entry) => ({
      kind: "scheduled-check",
      id: entry.target.id,
      path: entry.target.path,
      status: "refused",
      detail: liveOwnershipError,
    }))
    return {
      ok: false,
      absent: false,
      items,
      removedFiles: [],
      warnings: [],
      errors: [liveOwnershipError],
    }
  }

  // Fail-closed OS unregistration runs BEFORE deleting any file or clearing receipts,
  // including when definition files on disk are already absent.
  const warnings: string[] = []
  const unreg = unregisterScheduledCheck({ platform, env, deps: options.deps })
  warnings.push(...unreg.warnings)
  if (!unreg.ok) {
    const unregError =
      unreg.error !== undefined ? unreg.error : `Failed to unregister ${platform} scheduled check.`
    const items: ScheduledCheckRemovalItem[] = verifiedEntries.map((entry) => ({
      kind: "scheduled-check",
      id: entry.target.id,
      path: entry.target.path,
      status: "refused",
      detail: `Failed to unregister scheduled check ${entry.target.id}: ${unregError}`,
    }))
    return {
      ok: false,
      absent: false,
      items,
      removedFiles: [],
      warnings,
      errors: [unregError],
    }
  }

  const items: ScheduledCheckRemovalItem[] = []
  const removedFiles: string[] = []
  const errors: string[] = []

  for (const entry of verifiedEntries) {
    if (!entry.exists) {
      items.push({
        kind: "scheduled-check",
        id: entry.target.id,
        path: entry.target.path,
        status: "skipped",
        detail: `Unregistered scheduled check ${entry.target.id}; definition file at ${entry.target.path} was already absent.`,
      })
      continue
    }
    try {
      unlinkSync(entry.target.path)
      removedFiles.push(entry.target.path)
      items.push({
        kind: "scheduled-check",
        id: entry.target.id,
        path: entry.target.path,
        status: "removed",
        detail: `Removed managed scheduled check ${entry.target.id} at ${entry.target.path}.`,
      })
    } catch (error) {
      const detail = `Failed to remove scheduled check ${entry.target.id} at ${entry.target.path}: ${messageOf(error)}`
      errors.push(detail)
      items.push({
        kind: "scheduled-check",
        id: entry.target.id,
        path: entry.target.path,
        status: "refused",
        detail,
      })
    }
  }

  if (platform === "linux" && errors.length === 0 && removedFiles.length > 0) {
    const reload = runCommand("systemctl", ["--user", "daemon-reload"], env)
    if (reload.exitCode !== 0) {
      warnings.push(`systemctl --user daemon-reload returned ${reload.exitCode}: ${formatCommandFailure(reload)}`)
    }
  }

  if (options.updateSyncState === true && errors.length === 0) {
    try {
      updateSyncStateScheduledArtifacts(configDir, [], writeState)
    } catch (error) {
      const detail = `Removed scheduler, but failed to update sync-state.json: ${messageOf(error)}`
      errors.push(detail)
    }
  }

  return {
    ok: errors.length === 0,
    absent: false,
    items,
    removedFiles,
    warnings,
    errors,
  }
}

export function removeSchedule(options: ScheduleRemoveOptions): ScheduleActionResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  const dryRun = options.dryRun === true
  const outcome = removeManagedScheduledChecks({
    configDir: options.configDir,
    homeDir: options.homeDir,
    platform,
    dryRun,
    env: options.env,
    deps: options.deps,
    updateSyncState: true,
    legacyMarkerPrefixes: options.legacyMarkerPrefixes,
  })

  if (outcome.absent) {
    return {
      ok: true,
      exitCode: EXIT_OK,
      action: "remove",
      dryRun,
      platform,
      status: "absent",
      files: [],
      detail: `No ${platform} scheduled check is installed.`,
      warnings: outcome.warnings,
      errors: [],
    }
  }

  if (dryRun && outcome.ok) {
    const plannedFiles = outcome.items.map((item) => item.path)
    return {
      ok: true,
      exitCode: EXIT_OK,
      action: "remove",
      dryRun: true,
      platform,
      status: "planned",
      files: plannedFiles,
      detail: `Would unregister and remove ${platform} scheduled check (${plannedFiles.length} artifact(s)).`,
      warnings: outcome.warnings,
      errors: [],
    }
  }

  if (!outcome.ok) {
    return {
      ok: false,
      exitCode: EXIT_ERROR,
      action: "remove",
      dryRun,
      platform,
      status: "failed",
      files: outcome.items.map((item) => item.path),
      detail: outcome.errors.join("; "),
      warnings: outcome.warnings,
      errors: outcome.errors,
    }
  }

  return {
    ok: true,
    exitCode: EXIT_OK,
    action: "remove",
    dryRun: false,
    platform,
    status: "removed",
    files: outcome.removedFiles,
    detail: `Removed ${platform} scheduled check (${outcome.removedFiles.length} file(s)).`,
    warnings: outcome.warnings,
    errors: [],
  }
}

export function getScheduleStatus(options: ScheduleStatusOptions): ScheduleStatusResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  const env = options.env === undefined ? process.env : options.env
  const homeDir = options.homeDir !== undefined ? resolve(options.homeDir) : homedir()
  const configDir = resolve(options.configDir)
  const runCommand = options.deps?.runCommand === undefined ? defaultRunCommand : options.deps.runCommand
  const getUid = options.deps?.getUid === undefined ? defaultGetUid : options.deps.getUid

  const targets = resolveScheduleTargets({ platform, homeDir, configDir, env })
  let trackedArtifacts: readonly ManagedArtifact[] = []
  const warnings: string[] = []
  const errors: string[] = []

  try {
    const state = readSyncState(configDir)
    trackedArtifacts = state === null ? [] : state.managedArtifacts.filter((a) => a.kind === "scheduled-check")
  } catch (error) {
    warnings.push(`Could not read sync-state.json: ${messageOf(error)}`)
  }

  const trackedById = new Map<string, ManagedArtifact>()
  for (const artifact of trackedArtifacts) {
    if (artifact.id !== undefined) trackedById.set(artifact.id, artifact)
  }

  const files: ScheduleFileStatus[] = []
  let intervalMinutes: number | null = null

  for (const target of targets) {
    const tracked = trackedById.get(target.id)
    const expectedSha = tracked !== undefined ? parseExpectedSha256(tracked) : undefined
    const st = lstatSync(target.path, { throwIfNoEntry: false })
    if (st === undefined) {
      if (tracked !== undefined) {
        warnings.push(`${target.path} is tracked in sync-state.json but missing on disk.`)
      }
      files.push({
        id: target.id,
        path: target.path,
        exists: false,
        managed: false,
        tracked: tracked !== undefined,
        hashMatchesState: tracked !== undefined ? false : null,
      })
      continue
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      files.push({
        id: target.id,
        path: target.path,
        exists: true,
        managed: false,
        tracked: tracked !== undefined,
        hashMatchesState: tracked !== undefined ? false : null,
      })
      warnings.push(`${target.path} is a symlink or not a regular file.`)
      continue
    }
    const content = readFileSync(target.path, "utf8")
    const managed = hasScheduleOwnershipMarker(content, target.id, options.legacyMarkerPrefixes)
    const actualSha = sha256Text(content)
    const hashMatchesState =
      expectedSha !== undefined ? actualSha.toLowerCase() === expectedSha : null
    if (managed && intervalMinutes === null) {
      intervalMinutes = parseIntervalFromContent(content, platform)
    }
    if (!managed) {
      warnings.push(`${target.path} is missing the oc-sync schedule ownership marker.`)
    } else if (tracked === undefined) {
      warnings.push(`${target.path} is missing a matching receipt in sync-state.json.`)
    } else if (expectedSha === undefined) {
      warnings.push(`${target.path} receipt in sync-state.json is missing a valid sha256 digest.`)
    } else if (hashMatchesState === false) {
      warnings.push(`${target.path} was modified since oc-sync schedule install wrote it.`)
    }
    files.push({
      id: target.id,
      path: target.path,
      exists: true,
      managed,
      tracked: tracked !== undefined,
      hashMatchesState,
    })
  }

  const trackedInSyncState = trackedArtifacts.length > 0
  const anyFilePresent = files.some((f) => f.exists)
  const installed = anyFilePresent || trackedInSyncState

  if (!installed) {
    return {
      ok: true,
      exitCode: EXIT_OK,
      platform,
      installed: false,
      active: false,
      healthy: true,
      trackedInSyncState: false,
      intervalMinutes: null,
      files,
      detail: `Optional ${platform} scheduled check is not installed.`,
      hint: "Run `oc-sync schedule install` to enable periodic read-only update/drift checks.",
      warnings,
      errors,
    }
  }

  // Query live OS scheduler registration
  let active = false
  if (platform === "darwin") {
    const uid = getUid()
    if (uid === null) {
      warnings.push("Could not determine macOS user UID to query launchctl.")
    } else {
      const print = runCommand("launchctl", ["print", `gui/${uid}/${DARWIN_LAUNCHAGENT_LABEL}`], env)
      if (print.exitCode === 0) {
        active = true
      } else {
        warnings.push(`LaunchAgent ${DARWIN_LAUNCHAGENT_LABEL} is not loaded in gui/${uid}.`)
      }
    }
  } else if (platform === "linux") {
    const timerUnit = `${LINUX_SYSTEMD_UNIT_BASE}.timer`
    const enabled = runCommand("systemctl", ["--user", "is-enabled", timerUnit], env)
    const activeRes = runCommand("systemctl", ["--user", "is-active", timerUnit], env)
    if (enabled.errorCode === "ENOENT" || /failed to connect to bus|not booted with systemd/i.test(enabled.stderr)) {
      warnings.push(formatLinuxSystemdUnavailable(enabled))
    } else {
      const enabledText = enabled.stdout.trim()
      const activeText = activeRes.stdout.trim()
      const isEnabled = enabled.exitCode === 0 && enabledText === "enabled"
      const isActive = activeRes.exitCode === 0 && activeText === "active"
      active = isEnabled && isActive
      if (!active) {
        const enabledLabel = enabledText.length > 0 ? enabledText : "unknown"
        const activeLabel = activeText.length > 0 ? activeText : "unknown"
        warnings.push(
          `systemd timer ${timerUnit} is not enabled and active (enabled=${enabledLabel}, active=${activeLabel}).`,
        )
      }
    }
  } else {
    const query = runCommand("schtasks.exe", ["/Query", "/TN", WIN32_TASK_NAME, "/XML"], env)
    if (query.exitCode === 0) {
      const xmlState = parseWindowsTaskXmlEnabled(query.stdout)
      if (xmlState === "enabled") {
        active = true
      } else if (xmlState === "disabled") {
        active = false
        warnings.push(`Windows Scheduled Task ${WIN32_TASK_NAME} exists but is disabled.`)
      } else {
        active = false
        warnings.push(`Windows Scheduled Task ${WIN32_TASK_NAME} query returned unrecognized XML.`)
      }
    } else {
      warnings.push(`Windows Scheduled Task ${WIN32_TASK_NAME} is not registered.`)
    }
  }

  const allFilesTrackedAndVerified = files.every(
    (f) => f.exists && f.managed && f.tracked && f.hashMatchesState === true,
  )
  const healthy = allFilesTrackedAndVerified && active && warnings.length === 0
  const intervalLabel = intervalMinutes !== null ? ` every ${intervalMinutes} minute(s)` : ""
  const warningSummary = warnings.length > 0 ? warnings.join(" ") : "missing or inactive scheduler artifacts."
  const detail = healthy
    ? `Scheduled check is installed and active (${platform}${intervalLabel}).`
    : `Scheduled check on ${platform} needs attention: ${warningSummary}`

  return {
    ok: true,
    exitCode: EXIT_OK,
    platform,
    installed,
    active,
    healthy,
    trackedInSyncState,
    intervalMinutes,
    files,
    detail,
    ...(!healthy
      ? { hint: "Run `oc-sync schedule install` to repair or `oc-sync schedule remove` to uninstall." }
      : {}),
    warnings,
    errors,
  }
}
