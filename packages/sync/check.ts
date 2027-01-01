// Read-only drift and update checker for `oc-sync check`.
// Inspects remote updates (read-only `git ls-remote`, zero `.git/` writes, unless --no-git),
// live config/instructions/lockfile/patch drift, pendingRestart, and workspace/runtime blockers
// without mutating the checkout or live config.
// Optionally dispatches an injection-safe best-effort OS notification when action is needed.

import { spawnSync } from "node:child_process"
import { existsSync, lstatSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  CompileError,
  compileMachineConfig,
  parseJsonc,
  type CompiledMachine,
  type CompileProbes,
} from "./engine/index.ts"
import { agentsInstructionsPath, buildSyncInstructions } from "./instructions.ts"
import { inspectSyncHandoff } from "./handoff.ts"
import {
  EXIT_ERROR,
  EXIT_MIGRATION_REQUIRED,
  EXIT_OK,
  isOverrideDriftError,
  migrateMachineManifest,
} from "./migrations.ts"
import { createHostProbes, redactDiagnosticText } from "./probes.ts"
import {
  machineManifestPath,
  readSafeTextFile,
  readSyncState,
  sha256SafeFile,
  sha256Text,
  SyncStateSchemaVersionError,
  type PendingRestart,
  type SyncState,
} from "./state.ts"
import { patchesOf, type PatchCheckResult, type SyncSite } from "./site.ts"
import {
  detectPreserveSymlinks,
  verifyWorkspaceLinks as defaultVerifyWorkspaceLinks,
  type WorkspaceLinksVerification,
} from "./workspace-links.ts"

export type CheckReasonKind =
  | "remote-updates"
  | "applied-commit-behind"
  | "dirty-worktree"
  | "config-drift"
  | "instructions-drift"
  | "lockfile-drift"
  | "patch-drift"
  | "pending-restart"
  | "handoff-active"
  | "handoff-stale"
  | "handoff-failed"
  | "handoff-expired"
  | "handoff-invalid"
  | "workspace-links"
  | "preserve-symlinks"
  | "sync-state-missing"
  | "sync-state-invalid"
  | "manifest-missing"
  | "manifest-invalid"
  | "migration-required"
  | "compile-error"

export type CheckReason = {
  readonly kind: CheckReasonKind
  readonly detail: string
  readonly hint?: string
}

export type CheckGitStatus = {
  readonly checked: boolean
  readonly skippedReason?: string
  readonly head: string | null
  readonly remoteHead: string | null
  readonly behindCount: number | null
  readonly aheadCount: number | null
  readonly dirty: boolean
  readonly dirtyCount: number
  readonly fetchError?: string
}

export type CheckDriftStatus = {
  readonly appliedCommit: string | null
  readonly appliedCommitBehindHead: boolean
  readonly configDrift: boolean
  readonly instructionsDrift: boolean
  readonly lockfileDrift: boolean
  readonly patchDrift: boolean
  readonly pendingRestart: PendingRestart | null
  readonly newOptionalPacks: readonly string[]
}

export type CheckWorkspaceStatus = {
  readonly linksOk: boolean
  readonly expectedLinks: number
  readonly linkIssueCount: number
  readonly preserveSymlinksActive: boolean
  readonly preserveSymlinksSources: readonly string[]
}

export type NotifierCommandSpec = {
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string>>
}

export type NotifierCommandResult = {
  readonly exitCode: number
  readonly stderr: string
  readonly errorCode?: string
}

export type NotificationOutcome = {
  readonly attempted: boolean
  readonly sent: boolean
  readonly platform: NodeJS.Platform
  readonly detail: string
}

export type CheckGitCommandResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type CheckDependencies = {
  readonly runGit?: (
    args: readonly string[],
    cwd: string,
  ) => Promise<CheckGitCommandResult> | CheckGitCommandResult
  readonly hasGitDir?: (checkoutDir: string) => boolean
  readonly verifyWorkspaceLinks?: (checkoutDir: string) => WorkspaceLinksVerification
  readonly checkPatches?: (root: string) => PatchCheckResult
  readonly sendNotification?: (options: {
    readonly title: string
    readonly body: string
    readonly platform: NodeJS.Platform
    readonly env: NodeJS.ProcessEnv
  }) => Promise<NotificationOutcome> | NotificationOutcome
  readonly runNotifierCommand?: (
    spec: NotifierCommandSpec,
    env: NodeJS.ProcessEnv,
  ) => Promise<NotifierCommandResult> | NotifierCommandResult
  readonly isPidAlive?: (pid: number) => boolean
}

export type CheckOptions = {
  readonly site: SyncSite
  readonly checkoutDir: string
  readonly configDir: string
  readonly noGit?: boolean
  readonly notify?: boolean
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly execArgv?: readonly string[]
  readonly probes?: CompileProbes
  readonly deps?: CheckDependencies
}

export type CheckResult = {
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly upToDate: boolean
  readonly actionNeeded: boolean
  readonly migrationRequired: boolean
  readonly summary: string
  readonly reasons: readonly CheckReason[]
  readonly warnings: readonly string[]
  readonly git: CheckGitStatus
  readonly drift: CheckDriftStatus
  readonly workspace: CheckWorkspaceStatus
  readonly notified: boolean
  readonly notification?: NotificationOutcome
}

const HARD_ERROR_KINDS = new Set<CheckReasonKind>([
  "workspace-links",
  "preserve-symlinks",
  "sync-state-missing",
  "sync-state-invalid",
  "handoff-invalid",
  "manifest-missing",
  "manifest-invalid",
  "compile-error",
])

const DEFAULT_GIT_TIMEOUT_MS = 10_000

// Registered Windows PowerShell AUMID so Windows 10/11 Action Center accepts toast notifications
// without requiring a separate Start Menu shortcut registration.
const WINDOWS_POWERSHELL_AUMID =
  "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"

const WINDOWS_TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$title = [System.Security.SecurityElement]::Escape($env:OPENCODE_NOTIFY_TITLE)",
  "$body = [System.Security.SecurityElement]::Escape($env:OPENCODE_NOTIFY_BODY)",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$title</text><text id='2'>$body</text></binding></visual></toast>\")",
  "$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  `[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${WINDOWS_POWERSHELL_AUMID}').Show($toast)`,
].join("; ")

// PowerShell 7+ (pwsh) runs on .NET Core/.NET 8+ where `ContentType = WindowsRuntime` is unsupported.
// Fall back to WinForms NotifyIcon balloon notifications on Windows when powershell.exe is unavailable.
const PWSH_BALLOON_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "Add-Type -AssemblyName System.Drawing",
  "$icon = New-Object System.Windows.Forms.NotifyIcon",
  "$icon.Icon = [System.Drawing.SystemIcons]::Information",
  "$icon.Visible = $true",
  "$icon.ShowBalloonTip(5000, $env:OPENCODE_NOTIFY_TITLE, $env:OPENCODE_NOTIFY_BODY, [System.Windows.Forms.ToolTipIcon]::Info)",
  "Start-Sleep -Milliseconds 250",
  "$icon.Dispose()",
].join("; ")

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function defaultRunGit(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): CheckGitCommandResult {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    shell: false,
    timeout: DEFAULT_GIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
    },
  })
  if (result.error !== undefined) {
    return { exitCode: 1, stdout: "", stderr: result.error.message }
  }
  return {
    exitCode: result.status === null ? 1 : result.status,
    stdout: result.stdout === null ? "" : result.stdout,
    stderr: result.stderr === null ? "" : result.stderr,
  }
}

function formatGitFailure(result: CheckGitCommandResult, fallbackLabel: string): string {
  const stderr = result.stderr.trim()
  if (stderr.length > 0) return redactDiagnosticText(stderr)
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return redactDiagnosticText(stdout)
  return `${fallbackLabel} exited with code ${result.exitCode}`
}

function parseLsRemoteHead(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const match = /^([0-9a-f]{40,64})\s+refs\/heads\/main$/i.exec(line)
    if (match !== null) return match[1]!
  }
  return null
}

function parseSingleCount(stdout: string): number | null {
  const trimmed = stdout.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) ? value : null
}

function defaultRunNotifierCommand(
  spec: NotifierCommandSpec,
  env: NodeJS.ProcessEnv,
): NotifierCommandResult {
  const result = spawnSync(spec.command, [...spec.args], {
    encoding: "utf8",
    shell: false,
    timeout: 5000,
    stdio: ["ignore", "ignore", "pipe"],
    env: spec.env !== undefined ? { ...env, ...spec.env } : env,
  })
  if (result.error !== undefined) {
    const code = (result.error as NodeJS.ErrnoException).code
    return {
      exitCode: 1,
      stderr: result.error.message,
      ...(typeof code === "string" ? { errorCode: code } : {}),
    }
  }
  return {
    exitCode: result.status === null ? 1 : result.status,
    stderr: result.stderr ?? "",
  }
}

function sanitizeNotificationText(value: string, maxLength: number): string {
  const cleaned = value.replaceAll("\0", "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim()
  if (cleaned.length <= maxLength) return cleaned
  return `${cleaned.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`
}

function readEnvValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name]
  const upper = name.toUpperCase()
  const entry = Object.entries(env).find(([key]) => key.toUpperCase() === upper)
  return entry?.[1]
}

function hasNonEmptyEnv(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): boolean {
  const value = readEnvValue(env, name, platform)
  return typeof value === "string" && value.trim().length > 0
}

export function buildOsNotificationCommand(
  platform: NodeJS.Platform,
  title: string,
  body: string,
  env: NodeJS.ProcessEnv = process.env,
):
  | { readonly skipReason: string }
  | { readonly spec: NotifierCommandSpec; readonly fallbackSpecs?: readonly NotifierCommandSpec[] } {
  const sanitizedTitle = sanitizeNotificationText(title, 120)
  const safeTitle = sanitizedTitle.length > 0 ? sanitizedTitle : "OpenCode"
  const sanitizedBody = sanitizeNotificationText(body, 240)
  const safeBody = sanitizedBody.length > 0 ? sanitizedBody : "Action needed."

  if (platform === "darwin") {
    if (hasNonEmptyEnv(env, "SSH_CONNECTION", platform) || hasNonEmptyEnv(env, "SSH_TTY", platform)) {
      return { skipReason: "Skipped macOS notification in SSH session." }
    }
    return {
      spec: {
        command: "osascript",
        args: [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e",
          "end run",
          "--",
          safeTitle,
          safeBody,
        ],
      },
    }
  }

  if (platform === "linux") {
    if (!hasNonEmptyEnv(env, "DISPLAY", platform) && !hasNonEmptyEnv(env, "WAYLAND_DISPLAY", platform)) {
      return { skipReason: "Skipped Linux notification in headless session (no DISPLAY or WAYLAND_DISPLAY)." }
    }
    return {
      spec: {
        command: "notify-send",
        args: ["--app-name=OpenCode", "--", safeTitle, safeBody],
      },
    }
  }

  if (platform === "win32") {
    const rawSession = readEnvValue(env, "SESSIONNAME", platform)
    const sessionName = typeof rawSession === "string" ? rawSession.trim().toLowerCase() : ""
    const rawCi = readEnvValue(env, "CI", platform)
    const isCi = typeof rawCi === "string" && rawCi.trim().toLowerCase() === "true"
    if (
      hasNonEmptyEnv(env, "SSH_CONNECTION", platform) ||
      hasNonEmptyEnv(env, "SSH_TTY", platform) ||
      sessionName === "services" ||
      isCi
    ) {
      return { skipReason: "Skipped Windows notification in headless/SSH session." }
    }
    const notifyEnv: Readonly<Record<string, string>> = {
      OPENCODE_NOTIFY_TITLE: safeTitle,
      OPENCODE_NOTIFY_BODY: safeBody,
    }
    const baseArgs = ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"]
    return {
      spec: { command: "powershell.exe", args: [...baseArgs, WINDOWS_TOAST_SCRIPT], env: notifyEnv },
      fallbackSpecs: [{ command: "pwsh", args: [...baseArgs, PWSH_BALLOON_SCRIPT], env: notifyEnv }],
    }
  }

  return { skipReason: `Desktop notifications are not supported on platform ${platform}.` }
}

export async function sendOsNotification(options: {
  readonly title: string
  readonly body: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly runCommand?: (
    spec: NotifierCommandSpec,
    env: NodeJS.ProcessEnv,
  ) => Promise<NotifierCommandResult> | NotifierCommandResult
}): Promise<NotificationOutcome> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const built = buildOsNotificationCommand(platform, options.title, options.body, env)
  if ("skipReason" in built) {
    return {
      attempted: false,
      sent: false,
      platform,
      detail: built.skipReason,
    }
  }

  const runCommand = options.runCommand ?? defaultRunNotifierCommand
  const candidates = [built.spec, ...(built.fallbackSpecs ?? [])]
  let lastError = "notification command failed"

  for (let i = 0; i < candidates.length; i += 1) {
    const spec = candidates[i]!
    try {
      const outcome = await runCommand(spec, env)
      if (outcome.exitCode === 0) {
        return {
          attempted: true,
          sent: true,
          platform,
          detail: `Sent OS notification via ${spec.command}.`,
        }
      }
      if (outcome.errorCode === "ENOENT" && i + 1 < candidates.length) {
        continue
      }
      const stderr = outcome.stderr.trim()
      lastError =
        outcome.errorCode === "ENOENT"
          ? `${spec.command} is not installed or not on PATH.`
          : stderr.length > 0
            ? `${spec.command} failed: ${redactDiagnosticText(stderr)}`
            : `${spec.command} exited with code ${outcome.exitCode}.`
      break
    } catch (error) {
      lastError = `${spec.command} threw an error: ${redactDiagnosticText(messageOf(error))}`
      break
    }
  }

  return {
    attempted: true,
    sent: false,
    platform,
    detail: `Notification skipped/unavailable (${lastError}).`,
  }
}

function parseAheadBehind(stdout: string): { readonly aheadCount: number; readonly behindCount: number } | null {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(stdout)
  if (match === null) return null
  return {
    aheadCount: Number(match[1]),
    behindCount: Number(match[2]),
  }
}

function buildNotificationBody(reasons: readonly CheckReason[]): string {
  const top = reasons.slice(0, 2).map((reason) => reason.detail)
  const extra = reasons.length > 2 ? ` (+${reasons.length - 2} more)` : ""
  return `${top.join(" ")}${extra}`
}

export async function runCheck(options: CheckOptions): Promise<CheckResult> {
  const { site } = options
  const patches = patchesOf(site)
  const checkoutDir = resolve(options.checkoutDir)
  const configDir = resolve(options.configDir)
  const noGit = options.noGit === true
  const notify = options.notify === true
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env

  const runGit =
    options.deps?.runGit === undefined
      ? (args: readonly string[], cwd: string) => defaultRunGit(args, cwd, env)
      : options.deps.runGit
  const hasGitDir =
    options.deps?.hasGitDir === undefined
      ? (dir: string) => existsSync(join(dir, ".git"))
      : options.deps.hasGitDir
  const runVerifyWorkspaceLinks =
    options.deps?.verifyWorkspaceLinks === undefined
      ? defaultVerifyWorkspaceLinks
      : options.deps.verifyWorkspaceLinks
  const runCheckPatches =
    options.deps?.checkPatches === undefined
      ? patches.check
      : options.deps.checkPatches

  const reasons: CheckReason[] = []
  const warnings: string[] = []
  let migrationRequired = false

  // 1. Workspace / runtime blockers (read-only)
  const workspaceLinks = runVerifyWorkspaceLinks(checkoutDir)
  const preserveSymlinks = detectPreserveSymlinks({
    env,
    execArgv: options.execArgv,
  })
  const workspace: CheckWorkspaceStatus = {
    linksOk: !workspaceLinks.configuredWorkspaces || workspaceLinks.ok,
    expectedLinks: workspaceLinks.expectedCount,
    linkIssueCount: workspaceLinks.issues.length,
    preserveSymlinksActive: preserveSymlinks.active,
    preserveSymlinksSources: preserveSymlinks.sources,
  }
  if (!workspace.linksOk) {
    const sample = workspaceLinks.issues
      .slice(0, 4)
      .map((issue) => `${issue.name} (${issue.status})`)
      .join(", ")
    const more = workspaceLinks.issues.length > 4 ? ` (+${workspaceLinks.issues.length - 4} more)` : ""
    reasons.push({
      kind: "workspace-links",
      detail: `Workspace links are missing or stale (${sample}${more}).`,
      hint: "Run `npm install --ignore-scripts` or `oc-sync apply` in the checkout.",
    })
  }
  if (preserveSymlinks.active) {
    reasons.push({
      kind: "preserve-symlinks",
      detail: `Node --preserve-symlinks is active (${preserveSymlinks.sources.join(", ")}).`,
      hint: "Unset --preserve-symlinks / --preserve-symlinks-main so Node 24 can resolve workspace TypeScript packages.",
    })
  }

  // 2. Strictly read-only git status and remote check (never writes .git/index, FETCH_HEAD, or refs)
  let gitHead: string | null = null
  let remoteHead: string | null = null
  let behindCount: number | null = null
  let aheadCount: number | null = null
  let dirty = false
  let dirtyCount = 0
  let fetchError: string | undefined
  let gitChecked = false
  let gitSkippedReason: string | undefined

  if (noGit) {
    gitSkippedReason = "Skipped git checks (--no-git)."
  } else if (!hasGitDir(checkoutDir)) {
    gitSkippedReason = `Checkout ${checkoutDir} is not a git repository.`
  } else {
    gitChecked = true
    const headResult = await runGit(["--no-optional-locks", "rev-parse", "HEAD"], checkoutDir)
    if (headResult.exitCode === 0 && headResult.stdout.trim().length > 0) {
      gitHead = headResult.stdout.trim()
    }

    const statusResult = await runGit(["--no-optional-locks", "status", "--porcelain"], checkoutDir)
    if (statusResult.exitCode === 0) {
      const lines = statusResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter((line) => line.length > 0)
      dirtyCount = lines.length
      dirty = dirtyCount > 0
      if (dirty) {
        reasons.push({
          kind: "dirty-worktree",
          detail: `Checkout has ${dirtyCount} uncommitted change(s) (dirty worktree).`,
          hint: "Commit, stash, or clean local changes before running `oc-sync apply`.",
        })
      }
    } else {
      warnings.push(
        `Could not inspect git working tree status: ${formatGitFailure(statusResult, "git status")}`,
      )
    }

    const lsRemoteResult = await runGit(
      ["--no-optional-locks", "ls-remote", "origin", "refs/heads/main"],
      checkoutDir,
    )
    if (lsRemoteResult.exitCode !== 0) {
      fetchError = formatGitFailure(lsRemoteResult, "git ls-remote")
      warnings.push(`Could not query origin/main (offline or unreachable): ${fetchError}`)
    } else {
      remoteHead = parseLsRemoteHead(lsRemoteResult.stdout)
      if (remoteHead === null) {
        fetchError = "origin did not advertise refs/heads/main."
        warnings.push(`Could not resolve origin/main via git ls-remote: ${fetchError}`)
      } else if (gitHead !== null) {
        if (remoteHead === gitHead) {
          aheadCount = 0
          behindCount = 0
        } else {
          const ancestorResult = await runGit(
            ["--no-optional-locks", "merge-base", "--is-ancestor", remoteHead, "HEAD"],
            checkoutDir,
          )
          if (ancestorResult.exitCode === 0) {
            behindCount = 0
            const aheadResult = await runGit(
              ["--no-optional-locks", "rev-list", "--count", `${remoteHead}..HEAD`],
              checkoutDir,
            )
            aheadCount = aheadResult.exitCode === 0 ? parseSingleCount(aheadResult.stdout) : null
          } else if (ancestorResult.exitCode === 1) {
            const countsResult = await runGit(
              ["--no-optional-locks", "rev-list", "--left-right", "--count", `HEAD...${remoteHead}`],
              checkoutDir,
            )
            const parsed = countsResult.exitCode === 0 ? parseAheadBehind(countsResult.stdout) : null
            if (parsed !== null) {
              aheadCount = parsed.aheadCount
              behindCount = parsed.behindCount
              if (behindCount > 0) {
                reasons.push({
                  kind: "remote-updates",
                  detail: `${behindCount} remote update commit(s) available on origin/main (${gitHead.slice(0, 12)} -> ${remoteHead.slice(0, 12)}).`,
                  hint: dirty
                    ? "Clean local changes in the checkout, then run `oc-sync apply`."
                    : "Run `oc-sync apply` to pull and apply updates.",
                })
              }
            } else {
              aheadCount = null
              behindCount = null
              reasons.push({
                kind: "remote-updates",
                detail: `Remote updates available on origin/main (${gitHead.slice(0, 12)} -> ${remoteHead.slice(0, 12)}; commit count unavailable without fetching).`,
                hint: dirty
                  ? "Clean local changes in the checkout, then run `oc-sync apply`."
                  : "Run `oc-sync apply` to pull and apply updates.",
              })
            }
          } else {
            // Remote commit object is not in local object storage (we never fetch during check).
            aheadCount = null
            behindCount = null
            reasons.push({
              kind: "remote-updates",
              detail: `Remote updates available on origin/main (${gitHead.slice(0, 12)} -> ${remoteHead.slice(0, 12)}; commit count unavailable without fetching).`,
              hint: dirty
                ? "Clean local changes in the checkout, then run `oc-sync apply`."
                : "Run `oc-sync apply` to pull and apply updates.",
            })
          }
        }
      }
    }
  }

  const git: CheckGitStatus = {
    checked: gitChecked,
    ...(gitSkippedReason !== undefined ? { skippedReason: gitSkippedReason } : {}),
    head: gitHead,
    remoteHead,
    behindCount,
    aheadCount,
    dirty,
    dirtyCount,
    ...(fetchError !== undefined ? { fetchError } : {}),
  }

  // 3. sync-state.json inspection (pendingRestart, appliedCommit, lockfile hash)
  let syncState: SyncState | null = null
  try {
    syncState = readSyncState(configDir)
  } catch (error) {
    if (error instanceof SyncStateSchemaVersionError) {
      migrationRequired = true
      reasons.push({
        kind: "migration-required",
        detail: error.message,
        hint: "Update the checkout to the version that wrote sync-state.json.",
      })
    } else {
      reasons.push({
        kind: "sync-state-invalid",
        detail: `sync-state.json is invalid: ${redactDiagnosticText(messageOf(error))}`,
        hint: "Inspect sync-state.json or run `oc-sync apply` to regenerate it.",
      })
    }
  }

  if (syncState === null && !reasons.some((r) => r.kind === "sync-state-invalid" || r.kind === "migration-required")) {
    reasons.push({
      kind: "sync-state-missing",
      detail: "sync-state.json does not exist yet on this machine.",
      hint: "Run `oc-sync apply` to reconcile configuration and record sync state.",
    })
  }

  const appliedCommit = syncState?.appliedCommit ?? null
  const appliedCommitBehindHead = appliedCommit !== null && gitHead !== null && appliedCommit !== gitHead
  if (appliedCommitBehindHead && appliedCommit !== null && gitHead !== null) {
    reasons.push({
      kind: "applied-commit-behind",
      detail: `Applied commit (${appliedCommit.slice(0, 12)}) differs from checkout HEAD (${gitHead.slice(0, 12)}).`,
      hint: "Run `oc-sync apply` to apply checkout changes.",
    })
  }

  const pendingRestart = syncState?.pendingRestart ?? null
  if (pendingRestart !== null) {
    const desktopSuffix =
      pendingRestart.level === "service+desktop" && !pendingRestart.command.toLowerCase().includes("desktop")
        ? ", then quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)"
        : ""
    reasons.push({
      kind: "pending-restart",
      detail: `Pending ${pendingRestart.level} restart: ${pendingRestart.reason}`,
      hint: `Run: ${pendingRestart.command}${desktopSuffix}`,
    })
  }

  // 3b. sync-handoff.json inspection (read-only)
  const inspectedHandoff = inspectSyncHandoff(configDir, {
    ...(options.deps?.isPidAlive !== undefined ? { isPidAlive: options.deps.isPidAlive } : {}),
  })
  if (inspectedHandoff.state === "active") {
    reasons.push({
      kind: "handoff-active",
      detail: `Detached handoff is currently ${inspectedHandoff.handoff.status} (pid ${inspectedHandoff.handoff.pid}; deadline ${inspectedHandoff.handoff.deadlineAt}; log: ${inspectedHandoff.handoff.logPath}).`,
      hint: "End active chats so the detached handoff can finish applying and restarting.",
    })
  } else if (inspectedHandoff.state === "stale") {
    reasons.push({
      kind: "handoff-stale",
      detail: `Detached handoff in ${inspectedHandoff.path} is stale (worker pid ${inspectedHandoff.handoff.pid} is not running while status is ${inspectedHandoff.handoff.status}).`,
      hint: `Inspect ${inspectedHandoff.handoff.logPath} and re-run \`oc-sync apply --restart\`.`,
    })
  } else if (inspectedHandoff.state === "failed") {
    reasons.push({
      kind: "handoff-failed",
      detail: `Last detached handoff failed: ${inspectedHandoff.handoff.error ?? "unknown error"} (log: ${inspectedHandoff.handoff.logPath}).`,
      hint: `Inspect ${inspectedHandoff.handoff.logPath} and re-run \`oc-sync apply --restart\`.`,
    })
  } else if (inspectedHandoff.state === "expired") {
    reasons.push({
      kind: "handoff-expired",
      detail: `Last detached handoff expired before sessions became idle (${inspectedHandoff.handoff.error ?? inspectedHandoff.handoff.deadlineAt}).`,
      hint: "Re-run `oc-sync apply --restart` when ready to end the chat turn, or run `oc-sync apply` from an external terminal when idle.",
    })
  } else if (inspectedHandoff.state === "invalid") {
    reasons.push({
      kind: "handoff-invalid",
      detail: `sync-handoff.json is invalid: ${inspectedHandoff.error}`,
      hint: `Inspect or remove ${inspectedHandoff.path} before running \`oc-sync apply --restart\`.`,
    })
  }

  let lockfileDrift = false
  const lockfilePath = join(checkoutDir, "package-lock.json")
  const currentLockfileHash = existsSync(lockfilePath) ? sha256SafeFile(lockfilePath, configDir) : null
  if (
    syncState !== null &&
    syncState.hashes.lockfile !== null &&
    currentLockfileHash !== syncState.hashes.lockfile
  ) {
    lockfileDrift = true
    const detail =
      currentLockfileHash === null
        ? `package-lock.json is missing (last sync recorded ${syncState.hashes.lockfile.slice(0, 12)}).`
        : `package-lock.json changed since last sync (${syncState.hashes.lockfile.slice(0, 12)} -> ${currentLockfileHash.slice(0, 12)}).`
    reasons.push({
      kind: "lockfile-drift",
      detail,
      hint:
        currentLockfileHash === null
          ? "Restore package-lock.json or run `oc-sync apply` to reconcile dependencies."
          : "Run `oc-sync apply` to install updated dependencies.",
    })
  }

  // 4. machine.json compilation + config, instructions, and patch drift
  let configDrift = false
  let instructionsDrift = false
  let patchDrift = false
  let newOptionalPacks: readonly string[] = []
  let compiled: CompiledMachine | null = null

  const manifestPath = machineManifestPath(configDir)
  if (lstatSync(manifestPath, { throwIfNoEntry: false }) === undefined) {
    reasons.push({
      kind: "manifest-missing",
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
        migrationRequired = true
        reasons.push({
          kind: "migration-required",
          detail: `machine.json requires migration: ${migration.reasons.join("; ")}`,
          hint: migration.guidance.join(" "),
        })
      } else {
        newOptionalPacks = migration.newOptionalPacks
        const probes = options.probes ?? createHostProbes({ platform: migration.manifest.platform })
        compiled = compileMachineConfig(migration.manifest, probes, site)

        // 4a. Compiled config drift
        const liveConfigPath = join(configDir, "opencode.jsonc")
        const compiledHash = sha256Text(compiled.renderedJsonc)
        const liveConfigHash = sha256SafeFile(liveConfigPath, configDir)
        if (liveConfigHash !== compiledHash) {
          configDrift = true
          reasons.push({
            kind: "config-drift",
            detail:
              liveConfigHash === null
                ? `Compiled config not found at ${liveConfigPath}.`
                : `Live ${liveConfigPath} differs from compiled configuration (${liveConfigHash.slice(0, 12)} vs ${compiledHash.slice(0, 12)}).`,
            hint: "Run `oc-sync apply --dry-run` to preview or `oc-sync apply` to reconcile.",
          })
        }

        // 4b. Generated instructions drift
        const builtInstructions = buildSyncInstructions({
          site,
          compiledMachine: compiled,
          configDir,
          checkoutDir,
        })
        const agentsPath = agentsInstructionsPath(configDir)
        const liveInstructionsHash = sha256SafeFile(agentsPath, configDir)
        if (liveInstructionsHash !== builtInstructions.installedSHA256) {
          instructionsDrift = true
          reasons.push({
            kind: "instructions-drift",
            detail:
              liveInstructionsHash === null
                ? `Generated instructions not found at ${agentsPath}.`
                : `${agentsPath} differs from current instruction sources (${liveInstructionsHash.slice(0, 12)} vs ${builtInstructions.installedSHA256.slice(0, 12)}).`,
            hint: "Run `oc-sync apply` to rebuild AGENTS.md.",
          })
        }

        // 4c. Site patch drift
        if (compiled.requiredPatches) {
          const patchResult = runCheckPatches(checkoutDir)
          if (!patchResult.ok) {
            patchDrift = true
            const patchDetail =
              patchResult.errors.length > 0 ? patchResult.errors.join("; ") : patchResult.summary
            reasons.push({
              kind: "patch-drift",
              detail: `${patches.label} patches require attention: ${patchDetail}`,
              hint: `Run \`oc-sync apply\` (or \`npm run ${patches.applyScript}\`) to re-apply patches.`,
            })
          } else if (
            syncState !== null &&
            syncState.hashes.patches !== null &&
            syncState.hashes.patches !== patchResult.bundleDigest
          ) {
            patchDrift = true
            reasons.push({
              kind: "patch-drift",
              detail: `${patches.label} patch bundle changed since last sync (${syncState.hashes.patches.slice(0, 12)} -> ${patchResult.bundleDigest.slice(0, 12)}).`,
              hint: "Run `oc-sync apply` to reconcile patches and sync state.",
            })
          }
        }
      }
    } catch (error) {
      if (isOverrideDriftError(error)) {
        migrationRequired = true
        reasons.push({
          kind: "migration-required",
          detail:
            error instanceof CompileError
              ? error.problems.join("; ")
              : redactDiagnosticText(messageOf(error)),
          hint: "Review the drifted override in machine.json and re-run `oc-sync apply`.",
        })
      } else if (error instanceof CompileError) {
        reasons.push({
          kind: "compile-error",
          detail: error.problems.join("; "),
          hint: "Resolve missing prerequisites or fix machine.json.",
        })
      } else {
        reasons.push({
          kind: "manifest-invalid",
          detail: `Failed to verify machine.json: ${redactDiagnosticText(messageOf(error))}`,
          hint: "Fix machine.json and re-run `oc-sync check`.",
        })
      }
    }
  }

  const drift: CheckDriftStatus = {
    appliedCommit,
    appliedCommitBehindHead,
    configDrift,
    instructionsDrift,
    lockfileDrift,
    patchDrift,
    pendingRestart,
    newOptionalPacks,
  }

  const actionNeeded = reasons.length > 0
  const upToDate = !actionNeeded && warnings.length === 0
  const hasHardError = reasons.some((reason) => HARD_ERROR_KINDS.has(reason.kind))
  const exitCode: 0 | 1 | 2 = migrationRequired
    ? EXIT_MIGRATION_REQUIRED
    : hasHardError
      ? EXIT_ERROR
      : EXIT_OK
  const ok = exitCode === EXIT_OK

  let notification: NotificationOutcome | undefined
  let notified = false
  if (notify && actionNeeded) {
    const title = migrationRequired ? "OpenCode sync migration required" : "OpenCode sync check: action needed"
    const body = buildNotificationBody(reasons)
    if (options.deps?.sendNotification !== undefined) {
      notification = await options.deps.sendNotification({ title, body, platform, env })
    } else {
      notification = await sendOsNotification({
        title,
        body,
        platform,
        env,
        runCommand: options.deps?.runNotifierCommand,
      })
    }
    notified = notification.sent
  }

  const summary = upToDate
    ? git.checked
      ? "Up to date: no remote updates, drift, or pending restarts."
      : "No local drift or pending restarts detected (git checks skipped)."
    : actionNeeded
      ? `Action needed (${reasons.length} item(s)): ${reasons.map((r) => r.kind).join(", ")}.`
      : `Check completed with ${warnings.length} warning(s) (no local drift detected).`

  return {
    ok,
    exitCode,
    upToDate,
    actionNeeded,
    migrationRequired,
    summary,
    reasons,
    warnings,
    git,
    drift,
    workspace,
    notified,
    ...(notification !== undefined ? { notification } : {}),
  }
}
