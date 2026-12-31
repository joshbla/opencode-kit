import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { loadCompatManifest, type HostInfo } from "@opencode-kit/core/compat"
import type { CompileProbes } from "./engine/index.ts"
import { applyMachine } from "./apply.ts"
import { buildOsNotificationCommand, runCheck, sendOsNotification, type NotifierCommandSpec } from "./check.ts"
import { parseOcSyncArgs, runOcSyncCli } from "./cli.ts"
import type { SupportedPlatform } from "./cli-shims.ts"
import { runDoctor } from "./doctor.ts"
import { buildFleetRemoteCommand, deployFleet, detectFleetTargetShell } from "./fleet.ts"
import { EXIT_ERROR, EXIT_MIGRATION_REQUIRED, EXIT_OK } from "./migrations.ts"
import {
  DARWIN_LAUNCHAGENT_LABEL,
  getScheduleStatus,
  installSchedule,
  LINUX_SYSTEMD_UNIT_BASE,
  parseWindowsTaskXmlEnabled,
  quoteSystemdArg,
  removeSchedule,
  renderScheduleFiles,
  SCHEDULE_MARKER_PREFIX,
  unregisterScheduledCheck,
  WIN32_TASK_DESCRIPTION,
  WIN32_TASK_NAME,
  type ScheduleCommandResult,
} from "./schedule.ts"
import { runSkillsSyncCli } from "./skills.ts"
import { createPrivateBackup, quotePowerShellLiteral, readSyncState, writeSyncState } from "./state.ts"
import { syntheticSite } from "./synthetic-site.ts"
import { uninstallMachine } from "./uninstall.ts"

const site = syntheticSite()

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const IS_WIN32 = process.platform === "win32"
const HOST_FS_SCHEDULE_PLATFORMS: readonly SupportedPlatform[] = IS_WIN32
  ? ["win32"]
  : ["darwin", "linux", "win32"]

function makeSampleWinTaskXml(enabled: boolean, owned = true): string {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${owned ? WIN32_TASK_DESCRIPTION : "Unrelated user scheduled task"}</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    `    <Enabled>${enabled ? "true" : "false"}</Enabled>`,
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    "      <Command>C:\\Program Files\\nodejs\\node.exe</Command>",
    `      <Arguments>${owned ? "&quot;C:\\repo\\scripts\\oc-sync.ts&quot; check --notify" : "custom.js"}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
  ].join("\r\n")
}

function createFakeSchedulerHarness(initialRegistered = false): {
  readonly commands: Array<{ readonly command: string; readonly args: readonly string[] }>
  readonly runCommand: (command: string, args: readonly string[]) => ScheduleCommandResult
  setRegistered: (value: boolean) => void
  setForeign: (value: boolean) => void
  isRegistered: () => boolean
} {
  let registered = initialRegistered
  let foreign = initialRegistered
  let registeredPlistPath = ""
  let registeredWinXml: string | null = null
  const commands: Array<{ command: string; args: readonly string[] }> = []
  const runCommand = (command: string, args: readonly string[]): ScheduleCommandResult => {
    commands.push({ command, args })
    if (command === "launchctl") {
      if (args[0] === "print") {
        if (!registered) {
          return { exitCode: 113, stdout: "", stderr: "Could not find service" }
        }
        return foreign
          ? { exitCode: 0, stdout: `gui/501/${DARWIN_LAUNCHAGENT_LABEL} = { state = waiting\n  path = /Library/LaunchAgents/foreign.plist\n  program = /usr/bin/true\n}\n`, stderr: "" }
          : { exitCode: 0, stdout: `gui/501/${DARWIN_LAUNCHAGENT_LABEL} = { state = waiting\n  path = ${registeredPlistPath}\n  arguments = { node /repo/scripts/oc-sync.ts check --notify }\n}\n`, stderr: "" }
      }
      if (args[0] === "bootstrap") {
        registered = true
        foreign = false
        registeredPlistPath = args[2] ?? ""
        return { exitCode: 0, stdout: "", stderr: "" }
      }
      if (args[0] === "bootout") {
        if (!registered) return { exitCode: 3, stdout: "", stderr: "Boot-out failed: 3: No such process" }
        registered = false
        foreign = false
        return { exitCode: 0, stdout: "", stderr: "" }
      }
    }
    if (command === "systemctl") {
      if (args.includes("show-environment")) return { exitCode: 0, stdout: "HOME=/tmp\n", stderr: "" }
      if (args.includes("cat")) {
        if (!registered) {
          return { exitCode: 1, stdout: "", stderr: "No files found for unit." }
        }
        const unit = args[args.length - 1] ?? `${LINUX_SYSTEMD_UNIT_BASE}.timer`
        return foreign
          ? { exitCode: 0, stdout: `[Unit]\nDescription=Unrelated custom unit\n`, stderr: "" }
          : { exitCode: 0, stdout: `# ${SCHEDULE_MARKER_PREFIX}${unit}\n[Unit]\n`, stderr: "" }
      }
      if (args.includes("enable")) {
        registered = true
        foreign = false
        return { exitCode: 0, stdout: "", stderr: "" }
      }
      if (args.includes("disable")) {
        if (!registered) return { exitCode: 1, stdout: "", stderr: "Unit file does not exist." }
        registered = false
        foreign = false
        return { exitCode: 0, stdout: "", stderr: "" }
      }
      if (args.includes("is-enabled")) {
        return registered
          ? { exitCode: 0, stdout: "enabled\n", stderr: "" }
          : { exitCode: 1, stdout: "disabled\n", stderr: "" }
      }
      if (args.includes("is-active")) {
        return registered
          ? { exitCode: 0, stdout: "active\n", stderr: "" }
          : { exitCode: 3, stdout: "inactive\n", stderr: "" }
      }
      if (args.includes("daemon-reload")) {
        return { exitCode: 0, stdout: "", stderr: "" }
      }
    }
    if (command === "schtasks.exe") {
      if (args.includes("/Query")) {
        if (!registered) {
          return { exitCode: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." }
        }
        return {
          exitCode: 0,
          stdout: foreign || registeredWinXml === null ? makeSampleWinTaskXml(true, !foreign) : registeredWinXml,
          stderr: "",
        }
      }
      if (args.includes("/Create")) {
        const xmlIdx = args.indexOf("/XML")
        const xmlPath = xmlIdx !== -1 ? args[xmlIdx + 1] : undefined
        registeredWinXml = xmlPath !== undefined && existsSync(xmlPath) ? readFileSync(xmlPath, "utf8") : null
        registered = true
        foreign = false
        return { exitCode: 0, stdout: "SUCCESS", stderr: "" }
      }
      if (args.includes("/Delete")) {
        if (!registered) {
          return { exitCode: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." }
        }
        registered = false
        foreign = false
        registeredWinXml = null
        return { exitCode: 0, stdout: "SUCCESS", stderr: "" }
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" }
  }
  return {
    commands,
    runCommand,
    setRegistered: (value: boolean) => {
      registered = value
    },
    setForeign: (value: boolean) => {
      foreign = value
      if (value) registered = true
    },
    isRegistered: () => registered,
  }
}

function nodeOnlyProbes(): CompileProbes {
  return {
    hasBinary: (name) => name === "node" || name === "git",
    resolveBinary: (name) => (name === "node" ? process.execPath : undefined),
    hasSecret: () => true,
  }
}

function matchingHostInfo(checkoutDir: string): HostInfo {
  const compat = loadCompatManifest(checkoutDir)
  return {
    platform: process.platform,
    surface: "headless",
    binary: { status: "found", path: "/fake/opencode", version: compat.pinnedVersion },
    packages: Object.fromEntries(
      Object.entries(compat.packages).map(([name, version]) => [name, { status: "found", version }]),
    ) as HostInfo["packages"],
    repoEffectAbi: compat.effectAbi,
    hostEffectAbi: compat.effectAbi,
  }
}

type TempSyncFixture = {
  readonly root: string
  readonly homeDir: string
  readonly configDir: string
  readonly binDir: string
  readonly checkoutDir: string
}

async function withSyncFixture(run: (fixture: TempSyncFixture) => Promise<void> | void): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "oc-sync-phase4-"))
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  const binDir = join(homeDir, ".local", "bin")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  try {
    await run({ root, homeDir, configDir, binDir, checkoutDir: REPO_ROOT })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function writeMinimalManifest(
  fixture: TempSyncFixture,
  overrides: Record<string, unknown> = {},
): void {
  mkdirSync(join(fixture.configDir, "secrets"), { recursive: true })
  writeFileSync(join(fixture.configDir, "secrets", "example-key"), "synthetic-secret-token\n", "utf8")
  const manifest: Record<string, unknown> = {
    schemaVersion: 1,
    label: "phase4-test",
    platform: process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin",
    arch: process.arch === "x64" ? "x64" : "arm64",
    surface: "headless",
    checkoutDir: fixture.checkoutDir,
    homeDir: fixture.homeDir,
    xdg: {
      configDir: fixture.configDir,
      dataDir: join(fixture.homeDir, ".local", "share", "opencode"),
      stateDir: join(fixture.homeDir, ".local", "state", "opencode"),
    },
    binaries: {},
    accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
    packs: {
      "text-tool": true,
    },
    declinedPacks: [],
    overrides: [],
    ...overrides,
  }
  writeFileSync(join(fixture.configDir, "machine.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}

// ---------------------------------------------------------------------------
// 1. Read-only `oc-sync check` & cross-platform notifications
// ---------------------------------------------------------------------------

test("oc-sync check reports up-to-date silently and detects remote updates, dirty worktree, drift, and pendingRestart read-only", async () => {
  await withSyncFixture(async (fixture) => {
    writeMinimalManifest(fixture)
    const applied = await applyMachine({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      hostHomeDir: fixture.homeDir,
      binDir: fixture.binDir,
      noGit: true,
      skipModelCheck: true,
      restart: true,
      probes: nodeOnlyProbes(),
      deps: {
        detectOpencodeVersion: () => "2.7.0",
        runNpmInstall: () => ({ ok: true, detail: "mocked npm install" }),
        probeService: async () => ({ state: "not-running", reason: "test", busySessions: [] }),
        runGit: (args) => {
          if (args[0] === "rev-parse" && args[1] === "HEAD") {
            return { exitCode: 0, stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", stderr: "" }
          }
          return { exitCode: 0, stdout: "", stderr: "" }
        },
      },
    })
    assert.equal(applied.ok, true, applied.errors.join("; "))

    const gitCalls: string[] = []
    let notifyCalled = 0
    const cleanCheck = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      notify: true,
      probes: nodeOnlyProbes(),
      deps: {
        hasGitDir: () => true,
        runGit: (args) => {
          gitCalls.push(args.join(" "))
          assert.equal(args[0], "--no-optional-locks", "all git commands in check must pass --no-optional-locks")
          if (args[1] === "rev-parse" && args[2] === "HEAD") {
            return { exitCode: 0, stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", stderr: "" }
          }
          if (args[1] === "status") return { exitCode: 0, stdout: "", stderr: "" }
          if (args[1] === "ls-remote") {
            return { exitCode: 0, stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/main\n", stderr: "" }
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" }
        },
        sendNotification: () => {
          notifyCalled += 1
          return { attempted: true, sent: true, platform: "darwin", detail: "sent" }
        },
      },
    })

    assert.equal(cleanCheck.ok, true)
    assert.equal(cleanCheck.exitCode, EXIT_OK)
    assert.equal(cleanCheck.upToDate, true)
    assert.equal(cleanCheck.actionNeeded, false)
    assert.equal(cleanCheck.notified, false)
    assert.equal(cleanCheck.git.behindCount, 0)
    assert.equal(cleanCheck.git.aheadCount, 0)
    assert.equal(notifyCalled, 0, "--notify must be completely silent when up to date")
    assert.ok(!gitCalls.some((c) => c.includes("fetch") || c.includes("pull") || c.includes("merge ") || c.includes("reset")))

    // Remote updates ahead + dirty worktree + config drift + pendingRestart -> actionNeeded + notifies cleanly (exit 0).
    const liveConfigPath = join(fixture.configDir, "opencode.jsonc")
    const originalConfig = readFileSync(liveConfigPath, "utf8")
    writeFileSync(liveConfigPath, `${originalConfig}\n// local drift\n`, "utf8")

    const state = readSyncState(fixture.configDir)!
    writeSyncState(fixture.configDir, {
      ...state,
      pendingRestart: {
        level: "service",
        reason: "Plugin updated",
        command: "opencode service restart",
        busySessions: [],
      },
    })

    const notifications: Array<{ title: string; body: string }> = []
    const dirtyRemoteCheck = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      notify: true,
      probes: nodeOnlyProbes(),
      deps: {
        hasGitDir: () => true,
        runGit: (args) => {
          if (args[1] === "rev-parse" && args[2] === "HEAD") {
            return { exitCode: 0, stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", stderr: "" }
          }
          if (args[1] === "status") return { exitCode: 0, stdout: " M README.md\n?? scratch.txt\n", stderr: "" }
          if (args[1] === "ls-remote") {
            return { exitCode: 0, stdout: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/main\n", stderr: "" }
          }
          if (args[1] === "merge-base" && args[2] === "--is-ancestor") {
            return { exitCode: 1, stdout: "", stderr: "" }
          }
          if (args[1] === "rev-list") return { exitCode: 0, stdout: "0\t3\n", stderr: "" }
          return { exitCode: 1, stdout: "", stderr: "unexpected" }
        },
        sendNotification: ({ title, body }) => {
          notifications.push({ title, body })
          return { attempted: true, sent: true, platform: "darwin", detail: "sent" }
        },
      },
    })

    assert.equal(dirtyRemoteCheck.ok, true)
    assert.equal(dirtyRemoteCheck.exitCode, EXIT_OK)
    assert.equal(dirtyRemoteCheck.upToDate, false)
    assert.equal(dirtyRemoteCheck.actionNeeded, true)
    assert.equal(dirtyRemoteCheck.git.behindCount, 3)
    assert.equal(dirtyRemoteCheck.git.dirty, true)
    assert.equal(dirtyRemoteCheck.git.dirtyCount, 2)
    assert.equal(dirtyRemoteCheck.drift.configDrift, true)
    assert.equal(dirtyRemoteCheck.drift.pendingRestart?.level, "service")
    assert.equal(dirtyRemoteCheck.notified, true)
    assert.equal(notifications.length, 1)
    assert.ok(dirtyRemoteCheck.reasons.some((r) => r.kind === "remote-updates"))
    assert.ok(dirtyRemoteCheck.reasons.some((r) => r.kind === "dirty-worktree"))
    assert.ok(dirtyRemoteCheck.reasons.some((r) => r.kind === "config-drift"))
    assert.ok(dirtyRemoteCheck.reasons.some((r) => r.kind === "pending-restart"))

    // Verify check did NOT modify opencode.jsonc!
    assert.equal(readFileSync(liveConfigPath, "utf8"), `${originalConfig}\n// local drift\n`)

    // Unfetched remote commit (merge-base exits 128) marks remote-updates with honest null behindCount (never fabricated 1).
    const unfetchedRemoteCheck = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      probes: nodeOnlyProbes(),
      deps: {
        hasGitDir: () => true,
        runGit: (args) => {
          if (args[1] === "rev-parse" && args[2] === "HEAD") {
            return { exitCode: 0, stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", stderr: "" }
          }
          if (args[1] === "status") return { exitCode: 0, stdout: "", stderr: "" }
          if (args[1] === "ls-remote") {
            return { exitCode: 0, stdout: "cccccccccccccccccccccccccccccccccccccccc\trefs/heads/main\n", stderr: "" }
          }
          if (args[1] === "merge-base" && args[2] === "--is-ancestor") {
            return { exitCode: 128, stdout: "", stderr: "fatal: Not a valid object name" }
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" }
        },
      },
    })
    assert.equal(unfetchedRemoteCheck.git.behindCount, null)
    assert.equal(unfetchedRemoteCheck.git.aheadCount, null)
    assert.ok(unfetchedRemoteCheck.reasons.some((r) => r.kind === "remote-updates"))

    // Local HEAD ahead of origin/main (remoteHead is already an ancestor of HEAD) -> NOT behind, no remote-updates.
    const localAheadCheck = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      probes: nodeOnlyProbes(),
      deps: {
        hasGitDir: () => true,
        runGit: (args) => {
          if (args[1] === "rev-parse" && args[2] === "HEAD") {
            return { exitCode: 0, stdout: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", stderr: "" }
          }
          if (args[1] === "status") return { exitCode: 0, stdout: "", stderr: "" }
          if (args[1] === "ls-remote") {
            return { exitCode: 0, stdout: "9999999999999999999999999999999999999999\trefs/heads/main\n", stderr: "" }
          }
          if (args[1] === "merge-base" && args[2] === "--is-ancestor") {
            return { exitCode: 0, stdout: "", stderr: "" }
          }
          if (args[1] === "rev-list" && args[2] === "--count") {
            return { exitCode: 0, stdout: "2\n", stderr: "" }
          }
          return { exitCode: 1, stdout: "", stderr: "unexpected" }
        },
      },
    })
    assert.equal(localAheadCheck.git.behindCount, 0)
    assert.equal(localAheadCheck.git.aheadCount, 2)
    assert.ok(!localAheadCheck.reasons.some((r) => r.kind === "remote-updates"))
  })
})

test("oc-sync check handles --no-git, offline fetch warning, workspace blockers (exit 1), and migration required (exit 2)", async () => {
  await withSyncFixture(async (fixture) => {
    writeMinimalManifest(fixture)
    await applyMachine({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      hostHomeDir: fixture.homeDir,
      binDir: fixture.binDir,
      noGit: true,
      skipModelCheck: true,
      restart: true,
      probes: nodeOnlyProbes(),
      deps: {
        detectOpencodeVersion: () => "2.7.0",
        runNpmInstall: () => ({ ok: true, detail: "mocked npm install" }),
        probeService: async () => ({ state: "not-running", reason: "test", busySessions: [] }),
      },
    })

    // --no-git skips ALL git commands (including rev-parse) and never claims "no remote updates"
    const seenGit: string[] = []
    const noGitRes = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      noGit: true,
      probes: nodeOnlyProbes(),
      deps: {
        hasGitDir: () => true,
        runGit: (args) => {
          seenGit.push(args.join(" "))
          return { exitCode: 0, stdout: "", stderr: "" }
        },
      },
    })
    assert.equal(noGitRes.git.checked, false)
    assert.equal(noGitRes.git.behindCount, null)
    assert.equal(seenGit.length, 0, "--no-git must skip every git command including rev-parse")
    assert.ok(!noGitRes.summary.includes("no remote updates"))

    // Offline git ls-remote records fetchError warning without crashing or firing false notification
    let notifiedOffline = false
    const offlineRes = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      notify: true,
      probes: nodeOnlyProbes(),
      deps: {
        hasGitDir: () => true,
        runGit: (args) => {
          if (args[1] === "rev-parse") return { exitCode: 0, stdout: `${readSyncState(fixture.configDir)?.appliedCommit ?? ""}\n`, stderr: "" }
          if (args[1] === "status") return { exitCode: 0, stdout: "", stderr: "" }
          if (args[1] === "ls-remote") return { exitCode: 128, stdout: "", stderr: "fatal: unable to access origin" }
          return { exitCode: 0, stdout: "", stderr: "" }
        },
        sendNotification: () => {
          notifiedOffline = true
          return { attempted: true, sent: true, platform: "darwin", detail: "sent" }
        },
      },
    })
    assert.equal(offlineRes.exitCode, EXIT_OK)
    assert.equal(offlineRes.upToDate, false)
    assert.equal(offlineRes.actionNeeded, false)
    assert.equal(notifiedOffline, false)
    assert.match(offlineRes.git.fetchError ?? "", /unable to access origin/)

    // Deleted package-lock.json (when sync-state.json recorded a lockfile hash) reports lockfileDrift: true
    const locklessCheckout = join(fixture.root, "lockless-checkout")
    mkdirSync(locklessCheckout, { recursive: true })
    const savedState = readSyncState(fixture.configDir)!
    writeSyncState(fixture.configDir, {
      ...savedState,
      hashes: {
        ...savedState.hashes,
        lockfile: "1111111111111111111111111111111111111111111111111111111111111111",
      },
    })
    const deletedLockRes = await runCheck({ site,
      checkoutDir: locklessCheckout,
      configDir: fixture.configDir,
      noGit: true,
      probes: nodeOnlyProbes(),
    })
    assert.equal(deletedLockRes.drift.lockfileDrift, true)
    assert.ok(deletedLockRes.reasons.some((r) => r.kind === "lockfile-drift" && r.detail.includes("missing")))
    writeSyncState(fixture.configDir, savedState)

    // Missing sync-state.json exits 1 (EXIT_ERROR) matching README exit-code contract
    rmSync(join(fixture.configDir, "sync-state.json"), { force: true })
    const missingStateRes = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      noGit: true,
      probes: nodeOnlyProbes(),
    })
    assert.equal(missingStateRes.ok, false)
    assert.equal(missingStateRes.exitCode, EXIT_ERROR)
    assert.ok(missingStateRes.reasons.some((r) => r.kind === "sync-state-missing"))
    writeSyncState(fixture.configDir, savedState)

    // --preserve-symlinks triggers hard error (exit 1)
    const preserveRes = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      noGit: true,
      env: { NODE_OPTIONS: "--preserve-symlinks" },
      probes: nodeOnlyProbes(),
    })
    assert.equal(preserveRes.ok, false)
    assert.equal(preserveRes.exitCode, EXIT_ERROR)
    assert.equal(preserveRes.workspace.preserveSymlinksActive, true)
    assert.ok(preserveRes.reasons.some((r) => r.kind === "preserve-symlinks"))

    // Schema mismatch triggers EXIT_MIGRATION_REQUIRED (exit 2)
    writeFileSync(
      join(fixture.configDir, "machine.json"),
      JSON.stringify({ schemaVersion: 999 }, null, 2),
      "utf8",
    )
    const migRes = await runCheck({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      noGit: true,
      probes: nodeOnlyProbes(),
    })
    assert.equal(migRes.ok, false)
    assert.equal(migRes.exitCode, EXIT_MIGRATION_REQUIRED)
    assert.equal(migRes.migrationRequired, true)
  })
})

test("buildOsNotificationCommand and sendOsNotification avoid injection and degrade gracefully on all platforms", async () => {
  const nastyTitle = 'OpenCode "update" $(whoami) `id` %TEMP% <tag>'
  const nastyBody = "Line 1\nLine 2 & 'quote' \"dbl\" $HOME"

  // macOS: osascript uses `on run argv` and passes title/body as argv after `--` (never interpolated into source).
  const darwinBuilt = buildOsNotificationCommand("darwin", nastyTitle, nastyBody, {})
  assert.ok("spec" in darwinBuilt)
  assert.equal(darwinBuilt.spec.command, "osascript")
  const scriptArgs = darwinBuilt.spec.args.slice(0, darwinBuilt.spec.args.indexOf("--")).join(" ")
  assert.ok(!scriptArgs.includes("whoami"))
  assert.ok(!scriptArgs.includes("Line 1"))
  const sepIdx = darwinBuilt.spec.args.indexOf("--")
  assert.equal(darwinBuilt.spec.args[sepIdx + 1], 'OpenCode "update" $(whoami) `id` %TEMP% <tag>')
  assert.equal(darwinBuilt.spec.args[sepIdx + 2], "Line 1 Line 2 & 'quote' \"dbl\" $HOME")

  const darwinSsh = buildOsNotificationCommand("darwin", nastyTitle, nastyBody, { SSH_CONNECTION: "1.2.3.4 22" })
  assert.ok("skipReason" in darwinSsh)

  // Linux: notify-send with `--` when DISPLAY/WAYLAND_DISPLAY is present; skipped when headless.
  const linuxHeadless = buildOsNotificationCommand("linux", nastyTitle, nastyBody, {})
  assert.ok("skipReason" in linuxHeadless)

  const linuxDisplay = buildOsNotificationCommand("linux", nastyTitle, nastyBody, { WAYLAND_DISPLAY: "wayland-0" })
  assert.ok("spec" in linuxDisplay)
  assert.equal(linuxDisplay.spec.command, "notify-send")
  assert.deepEqual(linuxDisplay.spec.args.slice(0, 2), ["--app-name=OpenCode", "--"])

  // Windows: static PowerShell script with env vars (zero command interpolation); falls back to pwsh on ENOENT; skips in SSH/CI.
  const winBuilt = buildOsNotificationCommand("win32", nastyTitle, nastyBody, {})
  assert.ok("spec" in winBuilt)
  assert.equal(winBuilt.spec.command, "powershell.exe")
  assert.ok(!winBuilt.spec.args.join(" ").includes("whoami"))
  assert.ok(!winBuilt.spec.args.join(" ").includes("Line 1"))
  assert.equal(winBuilt.spec.env?.OPENCODE_NOTIFY_TITLE, 'OpenCode "update" $(whoami) `id` %TEMP% <tag>')
  assert.equal(winBuilt.spec.env?.OPENCODE_NOTIFY_BODY, "Line 1 Line 2 & 'quote' \"dbl\" $HOME")

  const winCi = buildOsNotificationCommand("win32", nastyTitle, nastyBody, { CI: "true" })
  assert.ok("skipReason" in winCi)

  const executed: NotifierCommandSpec[] = []
  const fallbackOutcome = await sendOsNotification({
    title: nastyTitle,
    body: nastyBody,
    platform: "win32",
    env: {},
    runCommand: (spec) => {
      executed.push(spec)
      if (spec.command === "powershell.exe") {
        return { exitCode: 1, stderr: "not found", errorCode: "ENOENT" }
      }
      return { exitCode: 0, stderr: "" }
    },
  })
  assert.equal(fallbackOutcome.sent, true)
  assert.deepEqual(executed.map((s) => s.command), ["powershell.exe", "pwsh"])

  // Graceful degradation when notify-send is missing
  const missingLinux = await sendOsNotification({
    title: "Test",
    body: "Body",
    platform: "linux",
    env: { DISPLAY: ":0" },
    runCommand: () => ({ exitCode: 1, stderr: "not found", errorCode: "ENOENT" }),
  })
  assert.equal(missingLinux.attempted, true)
  assert.equal(missingLinux.sent, false)
  assert.match(missingLinux.detail, /notify-send is not installed/)
})

// ---------------------------------------------------------------------------
// 2. Opt-in `oc-sync schedule install|status|remove` across darwin, linux, win32
// ---------------------------------------------------------------------------

test("renderScheduleFiles generates safe native scheduler definitions for darwin, linux, and win32", () => {
  const darwinFiles = renderScheduleFiles({
    platform: "darwin",
    checkoutDir: "/opt/OpenCode & V2",
    configDir: "/Users/tester/.config/opencode",
    homeDir: "/Users/tester",
    nodePath: "/opt/node/bin/node",
    intervalMinutes: 30,
  })
  assert.equal(darwinFiles.length, 1)
  assert.ok(darwinFiles[0]!.path.endsWith(`Library/LaunchAgents/${DARWIN_LAUNCHAGENT_LABEL}.plist`))
  assert.ok(darwinFiles[0]!.content.includes("<string>/opt/OpenCode &amp; V2/scripts/oc-sync.ts</string>"))
  assert.ok(darwinFiles[0]!.content.includes("<integer>1800</integer>"))

  // Linux systemd ExecStart= escapes both % as %% and $ as $$ so env expansion never runs.
  assert.equal(quoteSystemdArg("/srv/100% $HOME/${USER}/dir"), '"/srv/100%% $$HOME/$${USER}/dir"')
  const linuxFiles = renderScheduleFiles({
    platform: "linux",
    checkoutDir: "/srv/100% $HOME/OpenCode V2",
    configDir: "/home/tester/.config/opencode",
    homeDir: "/home/tester",
    nodePath: "/usr/bin/node",
    intervalMinutes: 45,
    env: {},
  })
  assert.equal(linuxFiles.length, 2)
  const svc = linuxFiles.find((f) => f.id === "linux-systemd-service")!
  const tmr = linuxFiles.find((f) => f.id === "linux-systemd-timer")!
  assert.ok(svc.content.includes('"/srv/100%% $$HOME/OpenCode V2/scripts/oc-sync.ts"'))
  assert.ok(svc.content.includes('"check" "--notify"'))
  assert.ok(tmr.content.includes("OnUnitActiveSec=45min"))

  // Windows Task Scheduler XML includes matching <Principal id="Author"> for <Actions Context="Author">.
  const winFiles = renderScheduleFiles({
    platform: "win32",
    checkoutDir: "C:\\Users\\tester\\R & D\\OpenCode V2",
    configDir: "C:\\Users\\tester\\.config\\opencode",
    homeDir: "C:\\Users\\tester",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    intervalMinutes: 60,
  })
  assert.equal(winFiles.length, 1)
  const winXml = winFiles[0]!.content
  assert.ok(winXml.includes('<Actions Context="Author">'))
  assert.ok(winXml.includes('<Principals>'))
  assert.ok(winXml.includes('<Principal id="Author">'))
  assert.ok(winXml.includes("<LogonType>InteractiveToken</LogonType>"))
  assert.ok(winXml.includes("<RunLevel>LeastPrivilege</RunLevel>"))
  assert.ok(winXml.includes("<Command>C:\\Program Files\\nodejs\\node.exe</Command>"))
  assert.ok(winXml.includes("&quot;C:\\Users\\tester\\R &amp; D\\OpenCode V2\\scripts\\oc-sync.ts&quot; check --notify"))
  assert.ok(winXml.includes("<Interval>PT60M</Interval>"))
  assert.ok(!winXml.includes("cmd.exe"))

  // Windows Task Scheduler expands %VAR% independently of cmd.exe: reject % cleanly in any path.
  assert.throws(
    () =>
      renderScheduleFiles({
        platform: "win32",
        checkoutDir: "C:\\Users\\tester\\%TEMP%\\OpenCode V2",
        configDir: "C:\\Users\\tester\\.config\\opencode",
        homeDir: "C:\\Users\\tester",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        intervalMinutes: 60,
      }),
    /cannot contain "%"/,
  )
  assert.throws(
    () =>
      renderScheduleFiles({
        platform: "win32",
        checkoutDir: "C:\\Users\\tester\\OpenCode V2",
        configDir: "C:\\Users\\tester\\%APPDATA%\\opencode",
        homeDir: "C:\\Users\\tester",
        nodePath: "C:\\Program Files\\nodejs\\node.exe",
        intervalMinutes: 60,
      }),
    /cannot contain "%"/,
  )
  assert.throws(
    () =>
      renderScheduleFiles({
        platform: "win32",
        checkoutDir: "C:\\Users\\tester\\OpenCode V2",
        configDir: "C:\\Users\\tester\\.config\\opencode",
        homeDir: "C:\\Users\\tester",
        nodePath: "C:\\%ProgramFiles%\\nodejs\\node.exe",
        intervalMinutes: 60,
      }),
    /cannot contain "%"/,
  )
})

test("schedule install/status/remove, apply preservation, doctor health, and uninstall work across host-compatible platforms", async () => {
  for (const platform of HOST_FS_SCHEDULE_PLATFORMS) {
    await withSyncFixture(async (fixture) => {
      const harness = createFakeSchedulerHarness(false)
      const deps = { runCommand: harness.runCommand, getUid: () => 501 }

      // Dry-run writes nothing and invokes no OS scheduler commands
      const dryInstall = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        intervalMinutes: 30,
        platform,
        dryRun: true,
        env: {},
        deps,
      })
      assert.equal(dryInstall.ok, true)
      assert.equal(dryInstall.status, "planned")
      assert.equal(harness.commands.length, 0)
      for (const file of dryInstall.files) {
        assert.equal(existsSync(file), false)
      }

      // Real install creates files, registers native scheduler, and records receipts in sync-state.json
      const installed = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        intervalMinutes: 30,
        platform,
        env: {},
        deps,
      })
      assert.equal(installed.ok, true, installed.errors.join("; "))
      assert.equal(installed.status, "installed")
      assert.equal(harness.isRegistered(), true)
      for (const file of installed.files) {
        assert.equal(existsSync(file), true)
      }

      const stateAfterInstall = readSyncState(fixture.configDir)
      assert.ok(stateAfterInstall !== null)
      const tracked = stateAfterInstall.managedArtifacts.filter((a) => a.kind === "scheduled-check")
      assert.equal(tracked.length, platform === "linux" ? 2 : 1)

      const status = getScheduleStatus({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        platform,
        env: {},
        deps,
      })
      assert.equal(status.installed, true)
      assert.equal(status.active, true)
      assert.equal(status.healthy, true)
      assert.equal(status.intervalMinutes, 30)

      // Test `oc-sync uninstall` removes and unregisters scheduled-check artifacts cleanly
      writeMinimalManifest(fixture, { platform })
      const uninstalled = uninstallMachine({
        configDir: fixture.configDir,
        checkoutDir: fixture.checkoutDir,
        homeDir: fixture.homeDir,
        binDir: fixture.binDir,
        env: {},
        deps: { runScheduleCommand: harness.runCommand, getUid: () => 501 },
      })
      assert.equal(uninstalled.ok, true, uninstalled.errors.join("; "))
      assert.equal(harness.isRegistered(), false)
      for (const file of installed.files) {
        assert.equal(existsSync(file), false)
      }
      assert.ok(
        uninstalled.actions.some((a) => a.kind === "scheduled-check" && a.status === "removed"),
      )

      // Re-install and test explicit `removeSchedule`
      const reinstalled = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        intervalMinutes: 60,
        platform,
        env: {},
        deps,
      })
      assert.equal(reinstalled.ok, true)
      assert.equal(harness.isRegistered(), true)

      const removed = removeSchedule({
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        platform,
        env: {},
        deps,
      })
      assert.equal(removed.ok, true)
      assert.equal(removed.status, "removed")
      assert.equal(harness.isRegistered(), false)
      for (const file of reinstalled.files) {
        assert.equal(existsSync(file), false)
      }
    })
  }
})

test("schedule install on Linux reports clear diagnostic when user systemd is inactive and leaves no orphan files", { skip: IS_WIN32 ? "Host-FS Linux schedule install test requires POSIX host paths" : false }, async () => {
  await withSyncFixture((fixture) => {
    const res = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform: "linux",
      env: {},
      deps: {
        runCommand: () => ({
          exitCode: 1,
          stdout: "",
          stderr: "Failed to connect to bus: No medium found",
        }),
      },
    })
    assert.equal(res.ok, false)
    assert.equal(res.exitCode, EXIT_ERROR)
    assert.match(res.detail, /systemd user instance is not active/)
    assert.match(res.detail, /loginctl enable-linger/)
    for (const file of res.files) {
      assert.equal(existsSync(file), false)
    }
  })
})

test("unregisterScheduledCheck fails closed on non-absent errors and ENOENT across darwin, linux, and win32", () => {
  // darwin: ENOENT, null UID, and generic errors fail closed; exit 3/113 and not-found succeed
  assert.equal(
    unregisterScheduledCheck({ platform: "darwin", env: {}, deps: { getUid: () => null } }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "darwin",
      env: {},
      deps: { getUid: () => 501, runCommand: () => ({ exitCode: 1, stdout: "", stderr: "spawn launchctl ENOENT", errorCode: "ENOENT" }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "darwin",
      env: {},
      deps: { getUid: () => 501, runCommand: () => ({ exitCode: 1, stdout: "", stderr: "Operation not permitted" }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "darwin",
      env: {},
      deps: { getUid: () => 501, runCommand: () => ({ exitCode: 3, stdout: "", stderr: "No such process" }) },
    }).ok,
    true,
  )

  // linux: ENOENT, bus unreachable, and permission errors fail closed; unit not found succeeds
  assert.equal(
    unregisterScheduledCheck({
      platform: "linux",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: "spawn systemctl ENOENT", errorCode: "ENOENT" }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "linux",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: "Failed to connect to bus: No medium found" }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "linux",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: "Access denied" }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "linux",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: `Unit ${LINUX_SYSTEMD_UNIT_BASE}.timer does not exist.` }) },
    }).ok,
    true,
  )

  // win32: ENOENT and access denied fail closed; task not found succeeds
  assert.equal(
    unregisterScheduledCheck({
      platform: "win32",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: "spawn schtasks.exe ENOENT", errorCode: "ENOENT" }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "win32",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: "ERROR: Access is denied." }) },
    }).ok,
    false,
  )
  assert.equal(
    unregisterScheduledCheck({
      platform: "win32",
      env: {},
      deps: { runCommand: () => ({ exitCode: 1, stdout: "", stderr: "ERROR: The system cannot find the file specified." }) },
    }).ok,
    true,
  )
})

test("schedule install refuses foreign OS registrations, rolls back files and OS registration on failure, and remove/uninstall enforce fail-closed ownership", async () => {
  const platform: SupportedPlatform = IS_WIN32 ? "win32" : "darwin"
  await withSyncFixture((fixture) => {
    // 1. Foreign OS registration already exists (not tracked in sync-state.json) -> install refuses before clobbering
    const foreignHarness = createFakeSchedulerHarness(true)
    const foreignInstall = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform,
      env: {},
      deps: { runCommand: foreignHarness.runCommand, getUid: () => 501 },
    })
    assert.equal(foreignInstall.ok, false)
    assert.match(foreignInstall.detail, /unowned/)
    for (const file of foreignInstall.files) {
      assert.equal(existsSync(file), false)
    }
    assert.equal(foreignHarness.isRegistered(), true)

    // 2. Fresh install where sync-state.json persistence fails -> rolls back written file AND undoes OS registration!
    const persistFailHarness = createFakeSchedulerHarness(false)
    const persistFail = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform,
      env: {},
      deps: {
        runCommand: persistFailHarness.runCommand,
        getUid: () => 501,
        writeSyncState: () => {
          throw new Error("simulated disk full")
        },
      },
    })
    assert.equal(persistFail.ok, false)
    assert.equal(persistFail.exitCode, EXIT_ERROR)
    assert.match(persistFail.detail, /sync-state\.json/)
    assert.equal(persistFailHarness.isRegistered(), false, "new OS registration must be undone on receipt persistence failure")
    for (const file of persistFail.files) {
      assert.equal(existsSync(file), false, "new definition file must be rolled back on receipt persistence failure")
    }

    // 3. Normal install followed by failed re-install (registration failure) -> original owned file content is restored!
    const okHarness = createFakeSchedulerHarness(false)
    const initial = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      intervalMinutes: 30,
      platform,
      env: {},
      deps: { runCommand: okHarness.runCommand, getUid: () => 501 },
    })
    assert.equal(initial.ok, true)
    const defPath = initial.files[0]!
    const originalContent = readFileSync(defPath, "utf8")

    const failUpdate = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      intervalMinutes: 90,
      platform,
      env: {},
      deps: {
        getUid: () => 501,
        runCommand: (command, args) => {
          if (
            (command === "launchctl" && args[0] === "bootstrap") ||
            (command === "schtasks.exe" && args.includes("/Create"))
          ) {
            return { exitCode: 1, stdout: "", stderr: "simulated scheduler error" }
          }
          return okHarness.runCommand(command, args)
        },
      },
    })
    assert.equal(failUpdate.ok, false)
    assert.equal(readFileSync(defPath, "utf8"), originalContent, "failed re-install must roll back modified definition file")

    // 4. Missing receipt -> getScheduleStatus MUST NOT report healthy, and removeSchedule MUST refuse!
    const savedState = readSyncState(fixture.configDir)!
    writeSyncState(fixture.configDir, { ...savedState, managedArtifacts: [] })
    const untrackedStatus = getScheduleStatus({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      platform,
      env: {},
      deps: { runCommand: okHarness.runCommand, getUid: () => 501 },
    })
    assert.equal(untrackedStatus.installed, true)
    assert.equal(untrackedStatus.healthy, false, "missing receipt must never report healthy")
    const untrackedRemove = removeSchedule({
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      platform,
      env: {},
      deps: { runCommand: okHarness.runCommand, getUid: () => 501 },
    })
    assert.equal(untrackedRemove.ok, false)
    assert.equal(existsSync(defPath), true)
    writeSyncState(fixture.configDir, savedState)

    // 5. Missing definition file on disk -> BOTH removeSchedule and uninstallMachine STILL unregister OS scheduler before clearing receipt!
    rmSync(defPath, { force: true })
    okHarness.setRegistered(true)
    const failUnregOnMissing = removeSchedule({
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      platform,
      env: {},
      deps: {
        getUid: () => 501,
        runCommand: () => ({ exitCode: 1, stdout: "", stderr: "Access denied" }),
      },
    })
    assert.equal(failUnregOnMissing.ok, false, "must fail closed when OS unregistration fails even if file is absent")
    assert.ok(
      readSyncState(fixture.configDir)?.managedArtifacts.some((a) => a.kind === "scheduled-check"),
      "receipt must be preserved when OS unregistration fails",
    )

    // Now let OS unregistration succeed -> uninstallMachine unregisters and clears sync-state.json!
    writeMinimalManifest(fixture, { platform })
    const uninstallMissingFile = uninstallMachine({
      configDir: fixture.configDir,
      checkoutDir: fixture.checkoutDir,
      homeDir: fixture.homeDir,
      binDir: fixture.binDir,
      env: {},
      deps: { runScheduleCommand: okHarness.runCommand, getUid: () => 501 },
    })
    assert.equal(uninstallMissingFile.ok, true, uninstallMissingFile.errors.join("; "))
    assert.equal(okHarness.isRegistered(), false, "OS scheduler must be unregistered even when definition file was already deleted")
  })
})

test("Linux atomic multi-file preflight refuses both schedule remove and uninstall if timer was manually modified (leaving service untouched)", { skip: IS_WIN32 ? "Host-FS Linux atomic preflight test requires POSIX host paths" : false }, async () => {
  await withSyncFixture((fixture) => {
    const harness = createFakeSchedulerHarness(false)
    const deps = { runCommand: harness.runCommand, getUid: () => 501 }

    const installed = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform: "linux",
      env: {},
      deps,
    })
    assert.equal(installed.ok, true)
    const serviceFile = installed.files.find((f) => f.endsWith(".service"))!
    const timerFile = installed.files.find((f) => f.endsWith(".timer"))!
    assert.ok(existsSync(serviceFile) && existsSync(timerFile))

    // Manually edit .timer while keeping the ownership marker intact
    writeFileSync(timerFile, `${readFileSync(timerFile, "utf8")}# user edit\n`, "utf8")
    const cmdCountBefore = harness.commands.length

    // Both `removeSchedule` AND `uninstallMachine` MUST refuse atomically without calling systemctl or deleting .service!
    const removed = removeSchedule({
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      platform: "linux",
      env: {},
      deps,
    })
    assert.equal(removed.ok, false)
    assert.equal(harness.commands.length, cmdCountBefore, "must not unregister OS timer when preflight fails")
    assert.equal(existsSync(serviceFile), true, "service unit must remain intact when timer fails preflight")
    assert.equal(existsSync(timerFile), true)

    writeMinimalManifest(fixture, { platform: "linux" })
    const uninstalled = uninstallMachine({
      configDir: fixture.configDir,
      checkoutDir: fixture.checkoutDir,
      homeDir: fixture.homeDir,
      binDir: fixture.binDir,
      env: {},
      deps: { runScheduleCommand: harness.runCommand, getUid: () => 501 },
    })
    assert.equal(uninstalled.ok, false)
    assert.equal(harness.commands.length, cmdCountBefore, "uninstall must not unregister OS timer when preflight fails")
    assert.equal(existsSync(serviceFile), true, "uninstall must not delete .service when .timer fails preflight")
    assert.equal(existsSync(timerFile), true)
    assert.ok(existsSync(join(fixture.configDir, "sync-state.json")), "sync-state.json must be preserved on refusal")
  })
})

test("live registration identity check blocks stale receipts from replacing or deleting foreign tasks, and Linux rollback undoes partial enablement before file deletion", async () => {
  const platform: SupportedPlatform = IS_WIN32 ? "win32" : "darwin"
  await withSyncFixture((fixture) => {
    const harness = createFakeSchedulerHarness(false)
    const deps = { runCommand: harness.runCommand, getUid: () => 501 }

    // Install legitimately, then delete the definition file and replace the live OS registration with a foreign task.
    const installed = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform,
      env: {},
      deps,
    })
    assert.equal(installed.ok, true)
    const defPath = installed.files[0]!
    rmSync(defPath, { force: true })
    harness.setForeign(true)

    const beforeRemoveCmds = harness.commands.length
    const foreignRemove = removeSchedule({
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      platform,
      env: {},
      deps,
    })
    assert.equal(foreignRemove.ok, false, "stale receipt must not delete foreign live registration")
    assert.match(foreignRemove.detail, /foreign/i)
    assert.equal(harness.isRegistered(), true)
    assert.ok(
      !harness.commands.slice(beforeRemoveCmds).some((c) => c.args.includes("bootout") || c.args.includes("/Delete")),
      "must refuse before unregistering foreign registration",
    )

    const beforeInstallCmds = harness.commands.length
    const foreignReinstall = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform,
      env: {},
      deps,
    })
    assert.equal(foreignReinstall.ok, false, "stale receipt must not overwrite foreign live registration")
    assert.match(foreignReinstall.detail, /foreign/i)
    assert.equal(existsSync(defPath), false)
    assert.ok(
      !harness.commands.slice(beforeInstallCmds).some((c) => c.args.includes("bootout") || c.args.includes("/Create")),
    )
  })

  if (!IS_WIN32) {
    // Linux: silent exit-1 on `systemctl --user cat` fails closed (never treated as absent),
    // partial `enable --now` failure runs `disable --now` BEFORE deleting unit files,
    // and receipt persistence failure unregisters BEFORE deleting unit files!
    await withSyncFixture((fixture) => {
      const silentCatFail = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        platform: "linux",
        env: {},
        deps: {
          runCommand: (_command, args) => {
            if (args.includes("show-environment")) return { exitCode: 0, stdout: "HOME=/tmp\n", stderr: "" }
            if (args.includes("cat")) return { exitCode: 1, stdout: "", stderr: "" }
            return { exitCode: 0, stdout: "", stderr: "" }
          },
        },
      })
      assert.equal(silentCatFail.ok, false, "silent exit-1 on systemctl cat must fail closed")
      assert.match(silentCatFail.detail, /Could not inspect existing systemd unit/)

      // Partial `enable --now` failure: verify `disable --now` runs while unit files STILL exist on disk!
      const events: string[] = []
      const timerTarget = renderScheduleFiles({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        intervalMinutes: 60,
        platform: "linux",
        env: {},
      }).find((f) => f.id === "linux-systemd-timer")!.path

      const partialEnableFail = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        platform: "linux",
        env: {},
        deps: {
          runCommand: (_command, args) => {
            if (args.includes("show-environment")) return { exitCode: 0, stdout: "HOME=/tmp\n", stderr: "" }
            if (args.includes("cat")) return { exitCode: 1, stdout: "", stderr: "No files found for unit." }
            if (args.includes("is-enabled")) return { exitCode: 1, stdout: "disabled\n", stderr: "" }
            if (args.includes("is-active")) return { exitCode: 3, stdout: "inactive\n", stderr: "" }
            if (args.includes("enable") && args.includes("--now")) {
              events.push("enable-failed")
              return { exitCode: 1, stdout: "", stderr: "Job failed" }
            }
            if (args.includes("disable") && args.includes("--now")) {
              events.push(`disable-while-file-exists:${existsSync(timerTarget)}`)
              return { exitCode: 0, stdout: "", stderr: "" }
            }
            if (args.includes("daemon-reload")) {
              events.push(`daemon-reload-file-exists:${existsSync(timerTarget)}`)
              return { exitCode: 0, stdout: "", stderr: "" }
            }
            return { exitCode: 0, stdout: "", stderr: "" }
          },
        },
      })
      assert.equal(partialEnableFail.ok, false)
      assert.ok(
        events.includes("disable-while-file-exists:true"),
        `expected disable --now before file deletion, got: ${events.join(", ")}`,
      )
      assert.equal(existsSync(timerTarget), false, "unit files must be cleaned up after disable --now")

      // Receipt persistence failure on fresh Linux install: unregister MUST run while unit files STILL exist!
      const persistEvents: string[] = []
      const persistFail = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        platform: "linux",
        env: {},
        deps: {
          writeSyncState: () => {
            throw new Error("disk full")
          },
          runCommand: (_command, args) => {
            if (args.includes("show-environment")) return { exitCode: 0, stdout: "HOME=/tmp\n", stderr: "" }
            if (args.includes("cat")) return { exitCode: 1, stdout: "", stderr: "No files found for unit." }
            if (args.includes("is-enabled")) return { exitCode: 1, stdout: "disabled\n", stderr: "" }
            if (args.includes("is-active")) return { exitCode: 3, stdout: "inactive\n", stderr: "" }
            if (args.includes("disable") && args.includes("--now")) {
              persistEvents.push(`unregister-while-file-exists:${existsSync(timerTarget)}`)
              return { exitCode: 0, stdout: "", stderr: "" }
            }
            return { exitCode: 0, stdout: "", stderr: "" }
          },
        },
      })
      assert.equal(persistFail.ok, false)
      assert.ok(
        persistEvents.includes("unregister-while-file-exists:true"),
        `expected unregister before file deletion on receipt failure, got: ${persistEvents.join(", ")}`,
      )
      assert.equal(existsSync(timerTarget), false)

      // Linux: permission/unexpected error on `is-enabled` or `is-active` refuses install BEFORE mutating any unit files!
      const badPriorProbe = installSchedule({
        checkoutDir: fixture.checkoutDir,
        configDir: fixture.configDir,
        homeDir: fixture.homeDir,
        nodePath: process.execPath,
        platform: "linux",
        env: {},
        deps: {
          runCommand: (_command, args) => {
            if (args.includes("show-environment")) return { exitCode: 0, stdout: "HOME=/tmp\n", stderr: "" }
            if (args.includes("cat")) return { exitCode: 1, stdout: "", stderr: "No files found for unit." }
            if (args.includes("is-enabled")) return { exitCode: 1, stdout: "", stderr: "Access denied" }
            return { exitCode: 0, stdout: "", stderr: "" }
          },
        },
      })
      assert.equal(badPriorProbe.ok, false, "unestablished prior systemd state must refuse install fail-closed")
      assert.match(badPriorProbe.detail, /Could not establish prior systemd timer enablement state/)
      assert.equal(existsSync(timerTarget), false)
    })
  }

  // Windows: a stale receipt for config A must NOT authorize deleting or replacing a live task belonging to config B
  // (including when config B shares config A as a path prefix, e.g. `<configA>-other`)!
  await withSyncFixture((fixtureA) => {
    const configPrefixSibling = `${fixtureA.configDir}-other`
    const otherTaskXml = renderScheduleFiles({
      platform: "win32",
      checkoutDir: fixtureA.checkoutDir,
      configDir: configPrefixSibling,
      homeDir: fixtureA.homeDir,
      nodePath: process.execPath,
      intervalMinutes: 60,
    })[0]!.content

    const harness = createFakeSchedulerHarness(false)
    const installedA = installSchedule({
      checkoutDir: fixtureA.checkoutDir,
      configDir: fixtureA.configDir,
      homeDir: fixtureA.homeDir,
      nodePath: process.execPath,
      platform: "win32",
      env: {},
      deps: { runCommand: harness.runCommand },
    })
    assert.equal(installedA.ok, true)
    rmSync(installedA.files[0]!, { force: true })

    // Now the live OS task belongs to `${fixtureA.configDir}-other` instead of `fixtureA.configDir`
    const deleteCalls: string[] = []
    const crossConfigRemove = removeSchedule({
      configDir: fixtureA.configDir,
      homeDir: fixtureA.homeDir,
      platform: "win32",
      env: {},
      deps: {
        runCommand: (_command, args) => {
          if (args.includes("/Query")) return { exitCode: 0, stdout: otherTaskXml, stderr: "" }
          if (args.includes("/Delete")) {
            deleteCalls.push(args.join(" "))
            return { exitCode: 0, stdout: "SUCCESS", stderr: "" }
          }
          return { exitCode: 0, stdout: "", stderr: "" }
        },
      },
    })
    assert.equal(crossConfigRemove.ok, false, "config A stale receipt must not delete shared-prefix config-other live Windows task")
    assert.match(crossConfigRemove.detail, /does not match expected checkout\/config paths/)
    assert.equal(deleteCalls.length, 0)
  })
})

test("Windows Task Scheduler status check parses XML <Enabled> locale-independently", () => {
  assert.equal(parseWindowsTaskXmlEnabled(makeSampleWinTaskXml(true)), "enabled")
  assert.equal(parseWindowsTaskXmlEnabled(makeSampleWinTaskXml(false)), "disabled")
  // Non-English description text does not affect XML <Enabled> parsing
  assert.equal(
    parseWindowsTaskXmlEnabled(
      '<Task version="1.2"><RegistrationInfo><Description>Aufgabe deaktiviert</Description></RegistrationInfo><Settings><Enabled>false</Enabled></Settings></Task>',
    ),
    "disabled",
  )
  assert.equal(
    parseWindowsTaskXmlEnabled(
      '<Task version="1.2"><Triggers><LogonTrigger><Enabled>false</Enabled></LogonTrigger></Triggers><Settings><Enabled>true</Enabled></Settings></Task>',
    ),
    "disabled",
  )
  assert.equal(parseWindowsTaskXmlEnabled("not xml"), "invalid")
})

test("applyMachine preserves scheduled-check receipts and doctor reports scheduled-check health + cli-shims PATH warning", async () => {
  await withSyncFixture(async (fixture) => {
    const platform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin"
    writeMinimalManifest(fixture, { platform })

    const harness = createFakeSchedulerHarness(false)
    const fakeScheduleRun = harness.runCommand

    const applied1 = await applyMachine({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      hostHomeDir: fixture.homeDir,
      binDir: fixture.binDir,
      noGit: true,
      skipModelCheck: true,
      restart: true,
      probes: nodeOnlyProbes(),
      deps: {
        detectOpencodeVersion: () => "2.7.0",
        runNpmInstall: () => ({ ok: true, detail: "mocked npm install" }),
        probeService: async () => ({ state: "not-running", reason: "test", busySessions: [] }),
      },
    })
    assert.equal(applied1.ok, true)

    // Opt-in schedule install
    const sched = installSchedule({
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      homeDir: fixture.homeDir,
      nodePath: process.execPath,
      platform,
      env: {},
      deps: { runCommand: fakeScheduleRun, getUid: () => 501 },
    })
    assert.equal(sched.ok, true)

    // Running `oc-sync apply` again preserves the scheduled-check artifact in sync-state.json
    const applied2 = await applyMachine({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      hostHomeDir: fixture.homeDir,
      binDir: fixture.binDir,
      noGit: true,
      skipModelCheck: true,
      restart: true,
      probes: nodeOnlyProbes(),
      deps: {
        detectOpencodeVersion: () => "2.7.0",
        runNpmInstall: () => ({ ok: true, detail: "mocked npm install" }),
        probeService: async () => ({ state: "not-running", reason: "test", busySessions: [] }),
      },
    })
    assert.equal(applied2.ok, true)
    assert.ok(
      readSyncState(fixture.configDir)?.managedArtifacts.some((a) => a.kind === "scheduled-check"),
      "apply must preserve opt-in scheduled-check receipts",
    )

    // Doctor reports healthy scheduled-check AND warns when binDir is not on PATH
    const docMissingPath = await runDoctor({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      binDir: fixture.binDir,
      env: { PATH: IS_WIN32 ? "C:\\Windows\\System32" : "/usr/bin:/bin" },
      probes: nodeOnlyProbes(),
      deps: {
        detectHost: () => matchingHostInfo(fixture.checkoutDir),
        runScheduleCommand: fakeScheduleRun,
      },
    })
    assert.equal(docMissingPath.checks.find((c) => c.id === "scheduled-check")?.status, "pass")
    const pathWarn = docMissingPath.checks.find((c) => c.id === "cli-shims-path")
    assert.equal(pathWarn?.status, "warn")
    assert.match(pathWarn?.detail ?? "", /not on PATH/)

    // Doctor passes cli-shims-path when binDir IS on PATH
    const docWithPath = await runDoctor({ site,
      checkoutDir: fixture.checkoutDir,
      configDir: fixture.configDir,
      binDir: fixture.binDir,
      env: { PATH: `${fixture.binDir}${delimiter}${IS_WIN32 ? "C:\\Windows\\System32" : "/usr/bin"}` },
      probes: nodeOnlyProbes(),
      deps: {
        detectHost: () => matchingHostInfo(fixture.checkoutDir),
        runScheduleCommand: fakeScheduleRun,
      },
    })
    assert.equal(docWithPath.checks.find((c) => c.id === "cli-shims-path")?.status, "pass")
  })
})

// ---------------------------------------------------------------------------
// 3. Portability hardening: rollback commands, skills CLI XDG/Win, fleet shells
// ---------------------------------------------------------------------------

test("createPrivateBackup emits PowerShell rollback commands on win32 and POSIX sh commands on darwin/linux", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "oc-sync-rollback-"))
  try {
    const configDir = join(root, "config")
    const backups = join(configDir, "backups")
    mkdirSync(configDir, { recursive: true })
    const file = join(configDir, "opencode's.jsonc")
    writeFileSync(file, "{}\n", "utf8")

    const winRec = createPrivateBackup(file, backups, "opencode.jsonc", { configDir, dryRun: true, platform: "win32" })
    assert.match(winRec.rollbackCommand, /^Copy-Item -LiteralPath '.*' -Destination '.*opencode''s\.jsonc' -Force$/)

    const posixRec = createPrivateBackup(file, backups, "opencode.jsonc", { configDir, dryRun: true, platform: "linux" })
    assert.match(posixRec.rollbackCommand, /^cp /)

    // Typographic Unicode quotes (\u2018-\u201F) are escaped via [char]0x... so PowerShell cannot terminate the string.
    const smartQuoted = join(configDir, "opencode\u2019s.jsonc")
    writeFileSync(smartQuoted, "{}\n", "utf8")
    const smartRec = createPrivateBackup(smartQuoted, backups, "opencode-smart.jsonc", {
      configDir,
      dryRun: true,
      platform: "win32",
    })
    assert.ok(!/[\u2018-\u201F]/.test(smartRec.rollbackCommand))
    assert.ok(smartRec.rollbackCommand.includes("[char]0x2019"))

    assert.equal(
      quotePowerShellLiteral("\u2018;whoami;\u201D"),
      "('' + [char]0x2018 + ';whoami;' + [char]0x201D)",
    )
    assert.equal(
      quotePowerShellLiteral("a\u2019b\u201Ac\u201Bd\u201Ce\u201Ef\u201Fg"),
      "('a' + [char]0x2019 + 'b' + [char]0x201A + 'c' + [char]0x201B + 'd' + [char]0x201C + 'e' + [char]0x201E + 'f' + [char]0x201F + 'g')",
    )

    if (process.platform !== "win32") {
      const target = join(root, "target's.jsonc")
      const link = join(configDir, "link.jsonc")
      writeFileSync(target, "{}\n", "utf8")
      symlinkSync(target, link)
      const winSym = createPrivateBackup(link, backups, "link.jsonc", { configDir, dryRun: true, platform: "win32" })
      assert.match(winSym.rollbackCommand, /^New-Item -ItemType SymbolicLink -Path '.*' -Target '.*target''s\.jsonc' -Force$/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("runSkillsSyncCli resolves default configDir via shared XDG/Windows resolver", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "oc-sync-skills-cli-"))
  try {
    const checkout = join(root, "checkout")
    const skillDir = join(checkout, "skills", "demo-skill")
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(join(skillDir, "SKILL.md"), "# Demo\n", "utf8")

    const xdgBase = join(root, "xdg-config")
    mkdirSync(xdgBase, { recursive: true })

    const logs: string[] = []
    const origLog = console.log
    console.log = (msg?: unknown) => logs.push(String(msg ?? ""))
    try {
      const exit = runSkillsSyncCli(["--check", "--json"], checkout, {
        env: { XDG_CONFIG_HOME: xdgBase },
        platform: IS_WIN32 ? "win32" : "linux",
        homeDir: join(root, "home"),
      })
      assert.equal(exit, 1) // missing skill in fresh XDG dir
    } finally {
      console.log = origLog
    }
    const parsed = JSON.parse(logs.join("\n")) as { configDir: string }
    assert.equal(parsed.configDir, join(xdgBase, "opencode"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("fleet command builder supports POSIX and PowerShell targets and guards ambiguous Windows SSH targets", async () => {
  assert.equal(detectFleetTargetShell({ path: "/usr/local/bin:/usr/bin" }), "posix")
  assert.equal(
    detectFleetTargetShell({ path: "C:\\Users\\tester\\.local\\bin;C:\\Program Files\\nodejs", tags: ["windows", "powershell"] }),
    "powershell",
  )
  assert.equal(
    detectFleetTargetShell({ path: "C:\\Users\\tester\\.local\\bin;C:\\Program Files\\nodejs", tags: ["windows"] }),
    "unsupported-windows",
  )
  assert.equal(
    detectFleetTargetShell({ path: "/usr/bin", workRoot: "C:\\work" }),
    "unsupported-windows",
  )

  const psCmd = buildFleetRemoteCommand(
    { alias: "win-box", path: "C:\\Users\\alice\\O'Neil\\.local\\bin;C:\\Program Files\\nodejs", tags: ["windows", "powershell"] },
    { dryRun: true },
  )
  assert.equal(
    psCmd,
    "$env:PATH = 'C:\\Users\\alice\\O''Neil\\.local\\bin;C:\\Program Files\\nodejs' + ';' + $env:PATH; & oc-sync.cmd apply --non-interactive --json --dry-run; exit $LASTEXITCODE",
  )

  const psTypographicCmd = buildFleetRemoteCommand(
    { alias: "win-smart", path: "C:\\Users\\alice\\O\u2019Neil;whoami\\bin;C:\\Program Files\\nodejs", tags: ["windows", "powershell"] },
    { dryRun: true },
  )
  assert.ok(!/[\u2018-\u201F]/.test(psTypographicCmd))
  assert.equal(
    psTypographicCmd,
    "$env:PATH = ('C:\\Users\\alice\\O' + [char]0x2019 + 'Neil;whoami\\bin;C:\\Program Files\\nodejs') + ';' + $env:PATH; & oc-sync.cmd apply --non-interactive --json --dry-run; exit $LASTEXITCODE",
  )

  assert.throws(
    () => buildFleetRemoteCommand({ alias: "win-ambiguous", path: "C:\\Tools;C:\\Windows", tags: ["windows"] }),
    /Refusing to send POSIX/,
  )

  // In deployFleet, an ambiguous Windows host fails cleanly per-host without aborting POSIX peers.
  const root = mkdtempSync(join(realpathSync(tmpdir()), "oc-sync-fleet-win-"))
  try {
    const fleetFile = join(root, "remote-machines.json")
    writeFileSync(
      fleetFile,
      JSON.stringify({
        version: 1,
        machines: {
          "linux-box": {
            description: "Linux worker",
            tags: ["linux"],
            path: "/usr/local/bin:/usr/bin",
            workRoot: "/tmp/work",
            allowedProjects: "all",
            sendSecretsByDefault: false,
          },
          "win-ambiguous": {
            description: "Windows host without explicit shell tag",
            tags: ["windows"],
            path: "C:\\Users\\tester\\.local\\bin;C:\\Program Files\\nodejs",
            workRoot: "/tmp/work",
            allowedProjects: "all",
            sendSecretsByDefault: false,
          },
        },
      }),
      "utf8",
    )
    const sshAliases: string[] = []
    const res = await deployFleet({
      fleetFile,
      runSsh: async (args) => {
        const alias = args[args.length - 2]!
        sshAliases.push(alias)
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, exitCode: 0 }),
          stderr: "",
        }
      },
    })
    assert.equal(res.ok, false)
    assert.equal(res.exitCode, EXIT_ERROR)
    assert.deepEqual(sshAliases, ["linux-box"])
    const linuxHost = res.hosts.find((h) => h.alias === "linux-box")
    const winHost = res.hosts.find((h) => h.alias === "win-ambiguous")
    assert.equal(linuxHost?.ok, true)
    assert.equal(winHost?.ok, false)
    assert.match(winHost?.error ?? "", /Refusing to send POSIX/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 4. CLI parsing & read-only bootstrap enforcement for `check` and `schedule`
// ---------------------------------------------------------------------------

test("CLI parses check and schedule subcommands and bootstrap keeps them strictly read-only", async () => {
  const checkCmd = parseOcSyncArgs(["check", "--notify", "--no-git", "--json"], {
    checkoutDir: "/repo",
    configDir: "/cfg",
  })
  assert.deepEqual(checkCmd, {
    kind: "check",
    notify: true,
    noGit: true,
    checkoutDir: resolve("/repo"),
    configDir: resolve("/cfg"),
    json: true,
  })

  const schedInstall = parseOcSyncArgs(["schedule", "install", "--interval", "15", "--dry-run", "--json"], {
    checkoutDir: "/repo",
    configDir: "/cfg",
    homeDir: "/home/tester",
  })
  assert.deepEqual(schedInstall, {
    kind: "schedule",
    action: "install",
    intervalMinutes: 15,
    dryRun: true,
    checkoutDir: resolve("/repo"),
    configDir: resolve("/cfg"),
    homeDir: resolve("/home/tester"),
    json: true,
  })

  assert.throws(() => parseOcSyncArgs(["schedule"]), /requires an action/)
  assert.throws(() => parseOcSyncArgs(["schedule", "install", "--interval", "0"]), /positive integer/)
  assert.throws(() => parseOcSyncArgs(["schedule", "install", "--interval", "99999"]), /between 1 and 10080/)

  // Verify `runOcSyncCli` runs `check --no-git --json` and `schedule status --json` end-to-end
  await withSyncFixture(async (fixture) => {
    writeMinimalManifest(fixture)
    const out: string[] = []
    const exit = await runOcSyncCli(
      ["schedule", "status", "--json", "--checkout-dir", fixture.checkoutDir, "--config-dir", fixture.configDir, "--home-dir", fixture.homeDir],
      { stdout: (s) => out.push(s), stderr: () => {} },
    )
    assert.equal(exit, EXIT_OK)
    const parsed = JSON.parse(out.join("")) as { installed: boolean }
    assert.equal(parsed.installed, false)
  })
})
