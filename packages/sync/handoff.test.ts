import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { spawn, type ChildProcess } from "node:child_process"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import {
  applyMachine,
  buildServiceEnv,
  couldPoliciesNewlyDenyProvider,
} from "./apply.ts"
import { runCheck } from "./check.ts"
import { parseOcSyncArgs, runOcSyncCli } from "./cli.ts"
import { runDoctor } from "./doctor.ts"
import type { CompileProbes } from "./engine/index.ts"
import {
  inspectSyncHandoff,
  readSyncHandoff,
  removeSyncHandoff,
  runHandoffWorker,
  scheduleDetachedHandoff,
  stripSessionEnv,
  syncHandoffPath,
  validateSyncHandoff,
  withHandoffLock,
  writeSyncHandoff,
  type SyncHandoffState,
} from "./handoff.ts"
import { EXIT_ERROR, EXIT_OK } from "./migrations.ts"
import { hasNonEmptySecretFile, probeLiveService, type LiveServiceStatus } from "./probes.ts"
import { machineManifestPath, readSyncState, writeSyncState } from "./state.ts"
import { syntheticSite } from "./synthetic-site.ts"
import { uninstallMachine } from "./uninstall.ts"

const site = syntheticSite()
const probes: CompileProbes = {
  hasBinary: () => false,
  resolveBinary: () => undefined,
  hasSecret: hasNonEmptySecretFile,
}
const platform = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux"
const arch = process.arch === "arm64" ? "arm64" : "x64"

type TestHost = {
  readonly root: string
  readonly checkoutDir: string
  readonly homeDir: string
  readonly configDir: string
  readonly stateDir: string
  readonly binDir: string
}

function put(filePath: string, content: string): void {
  mkdirSync(join(filePath, ".."), { recursive: true })
  writeFileSync(filePath, content, "utf8")
}

function makeHost(t: TestContext, prefix = "sync-handoff-"): TestHost {
  const root = mkdtempSync(join(realpathSync(tmpdir()), prefix))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const homeDir = join(root, "home")
  const checkoutDir = join(root, "checkout")
  const configDir = join(homeDir, ".config", "opencode")
  const stateDir = join(homeDir, ".local", "state", "opencode")
  const binDir = join(homeDir, ".local", "bin")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  put(join(configDir, "secrets", "example-key"), "synthetic-secret\n")
  put(join(configDir, "machine-local.md"), "Local notes.\n")
  for (const name of ["oc-sync", "pdf-text"]) {
    put(join(checkoutDir, "scripts", `${name}.ts`), "console.log('ok')\n")
  }
  put(join(checkoutDir, "rules", "core", "01-base.md"), "---\nscope: all\n---\n\nCore rule.\n")
  return { root, checkoutDir, homeDir, configDir, stateDir, binDir }
}

function writeManifest(host: TestHost, extra: Record<string, unknown> = {}): void {
  const manifest = {
    schemaVersion: 1,
    label: "Handoff Test",
    platform,
    arch,
    surface: "headless",
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    xdg: {
      configDir: host.configDir,
      dataDir: join(host.homeDir, ".local", "share", "opencode"),
      stateDir: host.stateDir,
    },
    accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
    packs: { "text-tool": true, "docs-server": true },
    ...extra,
  }
  writeFileSync(machineManifestPath(host.configDir), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")
}

function runningService(
  busySessions: readonly string[],
  busySessionModels?: readonly {
    readonly sessionID: string
    readonly providerID: string | null
    readonly modelID?: string
    readonly error?: string
  }[],
): Extract<LiveServiceStatus, { readonly state: "running" }> {
  return {
    state: "running",
    url: "http://127.0.0.1:4096/",
    pid: 4242,
    version: "2.7.0",
    busySessions,
    ...(busySessionModels !== undefined ? { busySessionModels } : {}),
    plugins: null,
  }
}

type FakeChildProcess = ChildProcess & {
  readonly unrefCalled: () => boolean
  readonly killSignals: readonly string[]
}

function fakeChild(
  pid: number,
  onSpawn?: (child: EventEmitter & { exitCode: number | null; signalCode: NodeJS.Signals | null }) => void,
  options: {
    readonly initialExitCode?: number | null
    readonly initialSignalCode?: NodeJS.Signals | null
    readonly ignoreSigterm?: boolean
    readonly ignoreAllKills?: boolean
  } = {},
): FakeChildProcess {
  let unrefCalled = false
  const killSignals: string[] = []
  const emitter = new EventEmitter() as EventEmitter & {
    pid: number
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    unref: () => void
    kill: (signal?: NodeJS.Signals | number) => boolean
    unrefCalled: () => boolean
    killSignals: string[]
  }
  emitter.pid = pid
  emitter.exitCode = options.initialExitCode ?? null
  emitter.signalCode = options.initialSignalCode ?? null
  emitter.unrefCalled = () => unrefCalled
  emitter.killSignals = killSignals
  emitter.unref = () => {
    unrefCalled = true
  }
  emitter.kill = (signal?: NodeJS.Signals | number) => {
    const sig = typeof signal === "string" ? signal : "SIGTERM"
    killSignals.push(sig)
    if (options.ignoreAllKills === true) {
      return false
    }
    if (sig === "SIGTERM" && options.ignoreSigterm === true) {
      return true
    }
    emitter.signalCode = sig as NodeJS.Signals
    emitter.emit("exit", null, sig as NodeJS.Signals)
    return true
  }
  const origEmit = emitter.emit.bind(emitter)
  emitter.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event === "exit") {
      emitter.exitCode = (args[0] as number | null | undefined) ?? null
      emitter.signalCode = (args[1] as NodeJS.Signals | null | undefined) ?? null
    }
    return origEmit(event, ...args)
  }) as typeof emitter.emit
  if (onSpawn !== undefined) {
    queueMicrotask(() => onSpawn(emitter))
  }
  return emitter as unknown as FakeChildProcess
}

function sampleHandoff(host: TestHost, overrides: Partial<SyncHandoffState> = {}): SyncHandoffState {
  const nowMs = Date.now()
  return {
    schemaVersion: 1,
    status: "waiting",
    pid: 99999,
    startedAt: new Date(nowMs).toISOString(),
    deadlineAt: new Date(nowMs + 15 * 60 * 1000).toISOString(),
    triggerSessionId: "ses_caller",
    checkoutDir: host.checkoutDir,
    logPath: join(host.stateDir, "sync-handoff.log"),
    ...overrides,
  }
}

/** Confirms the reservation as the scheduler does, only once a worker has claimed it. */
function confirmClaimedReservation(host: TestHost, token: string): boolean {
  const onDisk = readSyncHandoff(host.configDir)
  if (onDisk?.token !== token || onDisk.status !== "waiting" || onDisk.claimed !== true || onDisk.confirmed === true) {
    return false
  }
  writeSyncHandoff(host.configDir, { ...onDisk, confirmed: true })
  return true
}

/** Worker `sleep` that confirms on the first confirmation-barrier tick, then delegates later ticks. */
function confirmingSleep(
  host: TestHost,
  token: string,
  afterConfirmed: () => Promise<void> = async () => {},
): () => Promise<void> {
  return async () => {
    if (!confirmClaimedReservation(host, token)) await afterConfirmed()
  }
}

// ---------------------------------------------------------------------------
// 1. probeLiveService busy-session model resolution
// ---------------------------------------------------------------------------

test("probeLiveService reads busy session providerID via GET /api/session/:id, falls back to /context, and fails closed when unreadable", async (t) => {
  const host = makeHost(t)
  writeFileSync(
    join(host.stateDir, "service.json"),
    JSON.stringify({ url: "http://127.0.0.1:4096", pid: process.pid, version: "2.7.0", password: "pw" }),
  )

  const requests: string[] = []
  const fetchImpl = (async (input: string | URL) => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

    if (url.pathname === "/api/session/active") {
      return json({
        data: {
          ses_direct: { type: "running" },
          ses_context: { type: "running" },
          ses_missing: { type: "running" },
          ses_error: { type: "running" },
        },
      })
    }
    if (url.pathname === "/api/session/ses_direct") {
      return json({ data: { id: "ses_direct", model: { providerID: "builtin-demo", id: "demo-1" } } })
    }
    if (url.pathname === "/api/session/ses_context") {
      return json({ data: { id: "ses_context" } })
    }
    if (url.pathname === "/api/session/ses_context/context") {
      return json({
        data: [
          { type: "user", text: "hi" },
          { type: "assistant", model: { providerID: "example", id: "model" } },
        ],
      })
    }
    if (url.pathname === "/api/session/ses_missing") {
      return json({ data: { id: "ses_missing" } })
    }
    if (url.pathname === "/api/session/ses_missing/context") {
      return json({ data: [{ type: "user", text: "no model yet" }] })
    }
    if (url.pathname === "/api/session/ses_error") {
      return json({ error: "boom" }, 500)
    }
    return json({}, 404)
  }) as typeof fetch

  // Without includeBusySessionModels, busySessionModels is omitted and no session GETs run.
  const basic = await probeLiveService({
    stateDir: host.stateDir,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    fetchImpl,
    isPidAlive: () => true,
  })
  assert.equal(basic.state, "running")
  assert.equal("busySessionModels" in basic, false)
  assert.deepEqual(requests, ["/api/session/active"])

  // With includeBusySessionModels, each busy session resolves or fails closed.
  requests.length = 0
  const detailed = await probeLiveService({
    stateDir: host.stateDir,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    fetchImpl,
    isPidAlive: () => true,
    includeBusySessionModels: true,
  })
  assert.equal(detailed.state, "running")
  assert.deepEqual(detailed.busySessions, ["ses_context", "ses_direct", "ses_error", "ses_missing"])
  const byId = new Map((detailed.busySessionModels ?? []).map((m) => [m.sessionID, m]))
  assert.deepEqual(byId.get("ses_direct"), {
    sessionID: "ses_direct",
    providerID: "builtin-demo",
    modelID: "demo-1",
  })
  assert.deepEqual(byId.get("ses_context"), {
    sessionID: "ses_context",
    providerID: "example",
    modelID: "model",
  })
  assert.equal(byId.get("ses_missing")?.providerID, null)
  assert.match(byId.get("ses_missing")?.error ?? "", /no active model providerID/i)
  assert.equal(byId.get("ses_error")?.providerID, null)
  assert.match(byId.get("ses_error")?.error ?? "", /HTTP 500/)
})

// ---------------------------------------------------------------------------
// 2. Pre-write provider policy gate
// ---------------------------------------------------------------------------

test("couldPoliciesNewlyDenyProvider distinguishes unchanged/expanding policies from restricting/fresh policies", () => {
  const compiled = {
    experimental: {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "example", effect: "allow" },
      ],
    },
  }
  // Absent or invalid live config triggers gate.
  assert.equal(couldPoliciesNewlyDenyProvider(null, compiled), true)
  assert.equal(couldPoliciesNewlyDenyProvider("{not-json", compiled), true)
  // Live config with no deny-all policy triggers gate.
  assert.equal(couldPoliciesNewlyDenyProvider(JSON.stringify({}), compiled), true)
  // Identical policies do NOT trigger gate.
  assert.equal(couldPoliciesNewlyDenyProvider(JSON.stringify(compiled), compiled), false)
  // Expanding allowed providers does NOT trigger gate.
  const expanded = {
    experimental: {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "example", effect: "allow" },
        { action: "provider.use", resource: "second", effect: "allow" },
      ],
    },
  }
  assert.equal(couldPoliciesNewlyDenyProvider(JSON.stringify(compiled), expanded), false)
  // Removing a previously allowed provider DOES trigger gate.
  assert.equal(couldPoliciesNewlyDenyProvider(JSON.stringify(expanded), compiled), true)
})

test("pre-write policy gate refuses denied/unreadable/unreachable busy sessions with byte-identical live files, allows allowed providers, and skips unchanged policies", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const liveConfigPath = join(host.configDir, "opencode.jsonc")
  const liveAgentsPath = join(host.configDir, "AGENTS.md")
  const originalLiveConfig = '{ "model": "builtin-demo/chat" }\n'
  const originalAgents = "original agents content\n"
  writeFileSync(liveConfigPath, originalLiveConfig, "utf8")
  writeFileSync(liveAgentsPath, originalAgents, "utf8")

  const baseApplyOpts = {
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
  } as const

  const assertLiveUnchanged = () => {
    assert.equal(readFileSync(liveConfigPath, "utf8"), originalLiveConfig)
    assert.equal(readFileSync(liveAgentsPath, "utf8"), originalAgents)
    assert.equal(readSyncState(host.configDir), null)
    assert.equal(existsSync(join(host.configDir, "backups")), false)
    assert.equal(existsSync(join(host.binDir, platform === "win32" ? "pdf-text.cmd" : "pdf-text")), false)
  }

  // 1. Denied busy session model -> refused, exit 1, zero live files touched.
  const denied = await applyMachine({
    ...baseApplyOpts,
    env: { OPENCODE_SESSION_ID: "ses_caller" },
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () =>
        runningService(["ses_caller"], [{ sessionID: "ses_caller", providerID: "builtin-demo", modelID: "chat" }]),
    },
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.exitCode, EXIT_ERROR)
  assert.equal(denied.handoffScheduled, false)
  assert.match(denied.errors.join("\n"), /builtin-demo.*would be denied/i)
  assert.match(denied.guidance.join("\n"), /oc-sync apply --restart/)
  assert.doesNotMatch(denied.guidance.join("\n"), /\bnpm run\b/)
  assertLiveUnchanged()

  // 2. Unreadable busy session model -> fail closed, exit 1, zero live files touched.
  const unreadable = await applyMachine({
    ...baseApplyOpts,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () =>
        runningService(["ses_mystery"], [{ sessionID: "ses_mystery", providerID: null, error: "HTTP 503" }]),
    },
  })
  assert.equal(unreadable.ok, false)
  assert.equal(unreadable.exitCode, EXIT_ERROR)
  assert.match(unreadable.errors.join("\n"), /unreadable/i)
  assertLiveUnchanged()

  // 3. Unreachable live service -> fail closed, exit 1, zero live files touched.
  const unreachable = await applyMachine({
    ...baseApplyOpts,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "unreachable", pid: 4242, reason: "ECONNREFUSED" }),
    },
  })
  assert.equal(unreachable.ok, false)
  assert.equal(unreachable.exitCode, EXIT_ERROR)
  assert.match(unreachable.errors.join("\n"), /unreachable/i)
  assertLiveUnchanged()

  // 4. Allowed busy session model -> passes policy gate and writes live files cleanly!
  const allowed = await applyMachine({
    ...baseApplyOpts,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () =>
        runningService(["ses_ok"], [{ sessionID: "ses_ok", providerID: "example", modelID: "model" }]),
    },
  })
  assert.equal(allowed.ok, true, allowed.errors.join("; "))
  assert.equal(allowed.exitCode, EXIT_OK)
  assert.ok(allowed.steps.some((s) => s.name === "provider-policy-gate" && s.status === "ok"))
  assert.notEqual(readFileSync(liveConfigPath, "utf8"), originalLiveConfig)

  // 5. Day-2 apply with unchanged policies + busy session (no busySessionModels even returned!) -> gate does NOT trigger!
  writeManifest(host, { packs: { "text-tool": true } }) // hot-reload change only, same experimental.policies
  const day2 = await applyMachine({
    ...baseApplyOpts,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => runningService(["ses_day2"]),
    },
  })
  assert.equal(day2.ok, true, day2.errors.join("; "))
  assert.equal(day2.steps.some((s) => s.name === "provider-policy-gate"), false)
})

test("mid-apply policy re-check blocks live writes if a denied busy session starts mid-apply, leaving ALL protected live files untouched", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const liveConfigPath = join(host.configDir, "opencode.jsonc")
  const liveAgentsPath = join(host.configDir, "AGENTS.md")
  const originalLiveConfig = '{ "model": "builtin-demo/chat" }\n'
  const originalAgents = "original agents content\n"
  writeFileSync(liveConfigPath, originalLiveConfig, "utf8")
  writeFileSync(liveAgentsPath, originalAgents, "utf8")

  let probeCalls = 0
  const result = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => {
        probeCalls += 1
        if (probeCalls === 1) {
          return runningService([], [])
        }
        return runningService(["ses_late"], [{ sessionID: "ses_late", providerID: "builtin-demo", modelID: "chat" }])
      },
    },
  })

  assert.equal(probeCalls, 2)
  assert.equal(result.ok, false)
  assert.equal(result.exitCode, EXIT_ERROR)
  assert.match(result.errors.join("\n"), /mid-apply/i)
  assert.equal(readFileSync(liveConfigPath, "utf8"), originalLiveConfig)
  assert.equal(readFileSync(liveAgentsPath, "utf8"), originalAgents)
  assert.equal(readSyncState(host.configDir), null)
  assert.equal(existsSync(join(host.configDir, "backups")), false)
  assert.equal(existsSync(join(host.binDir, platform === "win32" ? "pdf-text.cmd" : "pdf-text")), false)
  assert.equal(existsSync(join(host.binDir, platform === "win32" ? "oc-sync.cmd" : "oc-sync")), false)
  assert.equal(existsSync(join(host.configDir, "skills")), false)
})

// ---------------------------------------------------------------------------
// 3. Detached idle-wait handoff scheduling, dry-run, stale env, worker loop,
//    single-flight, spawn failure, env stripping, spaces in paths
// ---------------------------------------------------------------------------

test("apply --restart from active chat schedules detached handoff with zero live mutations, closing instructions, and dry-run preview", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const liveConfigPath = join(host.configDir, "opencode.jsonc")
  const originalLiveConfig = '{ "model": "builtin-demo/chat" }\n'
  writeFileSync(liveConfigPath, originalLiveConfig, "utf8")

  let spawnCount = 0
  const deniedCallerProbe = async () =>
    runningService(["ses_caller"], [{ sessionID: "ses_caller", providerID: "builtin-demo", modelID: "chat" }])

  // Dry-run reports planned handoff with zero writes and zero spawns.
  const dry = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    restart: true,
    dryRun: true,
    env: { OPENCODE_SESSION_ID: "ses_caller" },
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: deniedCallerProbe,
      scheduleHandoff: async () => {
        spawnCount += 1
        throw new Error("should not spawn on dry-run")
      },
    },
  })
  assert.equal(dry.ok, true, dry.errors.join("; "))
  assert.equal(dry.exitCode, EXIT_OK)
  assert.equal(dry.handoffScheduled, false)
  assert.equal(spawnCount, 0)
  assert.ok(dry.steps.some((s) => s.name === "handoff" && s.status === "planned"))
  assert.equal(readFileSync(liveConfigPath, "utf8"), originalLiveConfig)
  assert.equal(readSyncHandoff(host.configDir), null)

  // Real apply --restart schedules handoff, leaves all live files untouched, exits 0 with closing instructions.
  let capturedTrigger = ""
  const scheduled = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    restart: true,
    env: { OPENCODE_SESSION_ID: "ses_caller", OPENCODE_PARENT_SESSION_ID: "ses_parent" },
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: deniedCallerProbe,
      scheduleHandoff: async (opts) => {
        spawnCount += 1
        capturedTrigger = opts.triggerSessionId
        const state = sampleHandoff(host, { pid: 55555, triggerSessionId: opts.triggerSessionId })
        const statePath = writeSyncHandoff(host.configDir, state)
        return { ok: true, statePath, handoff: state }
      },
    },
  })
  assert.equal(spawnCount, 1)
  assert.equal(capturedTrigger, "ses_caller")
  assert.equal(scheduled.ok, true, scheduled.errors.join("; "))
  assert.equal(scheduled.exitCode, EXIT_OK)
  assert.equal(scheduled.handoffScheduled, true)
  assert.equal(scheduled.handoff?.pid, 55555)
  assert.equal(readFileSync(liveConfigPath, "utf8"), originalLiveConfig)
  assert.equal(readSyncState(host.configDir), null)
  assert.equal(existsSync(join(host.configDir, "AGENTS.md")), false)
  assert.equal(existsSync(join(host.configDir, "backups")), false)
  const guidanceText = scheduled.guidance.join("\n")
  assert.match(guidanceText, /End this turn now/i)
  assert.match(guidanceText, /sync-handoff\.json/)
  assert.match(guidanceText, /Start a new chat/i)
  assert.match(guidanceText, /example\/model/)
  assert.match(guidanceText, /OAuth\/device logins must be signed in first/i)
  assert.match(guidanceText, /oc-sync doctor/)

  // Self-busy service restart WITHOUT policy change also schedules detached handoff!
  rmSync(syncHandoffPath(host.configDir), { force: true })
  const firstApply = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(firstApply.ok, true)
  const beforeConfigText = readFileSync(liveConfigPath, "utf8")
  put(join(host.configDir, "secrets", "other-key"), "other-value\n")
  writeManifest(host, { accounts: { provider: "example", secretFile: "secrets/other-key", verified: true } })

  let serviceHandoffSpawned = false
  const selfBusyService = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    restart: true,
    env: { OPENCODE_SESSION_ID: "ses_self" },
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => runningService(["ses_self"]),
      scheduleHandoff: async (opts) => {
        serviceHandoffSpawned = true
        const state = sampleHandoff(host, { pid: 55556, triggerSessionId: opts.triggerSessionId })
        const statePath = writeSyncHandoff(host.configDir, state)
        return { ok: true, statePath, handoff: state }
      },
    },
  })
  assert.equal(serviceHandoffSpawned, true)
  assert.equal(selfBusyService.ok, true)
  assert.equal(selfBusyService.handoffScheduled, true)
  assert.equal(selfBusyService.activation, "service")
  assert.equal(readFileSync(liveConfigPath, "utf8"), beforeConfigText)
})

test("stale OPENCODE_SESSION_ID is ignored and service restart env strips session variables", async (t) => {
  const host = makeHost(t)
  writeManifest(host)

  // Verify buildServiceEnv and stripSessionEnv remove OPENCODE_SESSION_ID and OPENCODE_PARENT_SESSION_ID.
  const stripped = stripSessionEnv({
    PATH: "/usr/bin",
    OPENCODE_SESSION_ID: "ses_stale",
    OPENCODE_PARENT_SESSION_ID: "ses_parent",
    KEEP_ME: "1",
  })
  assert.equal("OPENCODE_SESSION_ID" in stripped, false)
  assert.equal("OPENCODE_PARENT_SESSION_ID" in stripped, false)
  assert.equal(stripped.KEEP_ME, "1")

  const serviceEnv = buildServiceEnv(
    {
      PATH: "/usr/bin",
      OPENCODE_SESSION_ID: "ses_stale",
      OPENCODE_PARENT_SESSION_ID: "ses_parent",
      OPENCODE_CONFIG: "/tmp/override.json",
    },
    { configHome: "/c", dataHome: "/d", stateHome: "/s", cacheHome: "/k" },
  )
  assert.equal("OPENCODE_SESSION_ID" in serviceEnv, false)
  assert.equal("OPENCODE_PARENT_SESSION_ID" in serviceEnv, false)
  assert.equal("OPENCODE_CONFIG" in serviceEnv, false)
  assert.equal(serviceEnv.XDG_CONFIG_HOME, "/c")

  // Stale OPENCODE_SESSION_ID with 0 busy sessions applies directly and restarts service without session env.
  let restartEnvSeen: NodeJS.ProcessEnv | undefined
  let handoffCalled = false
  const applied = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    restart: true,
    env: { OPENCODE_SESSION_ID: "ses_closed", OPENCODE_PARENT_SESSION_ID: "ses_parent_closed" },
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => runningService([], []),
      restartService: async (opts) => {
        restartEnvSeen = opts.env
        return { ok: true, detail: "restarted" }
      },
      scheduleHandoff: async () => {
        handoffCalled = true
        throw new Error("should not schedule handoff for stale OPENCODE_SESSION_ID")
      },
    },
  })
  assert.equal(applied.ok, true, applied.errors.join("; "))
  assert.equal(applied.handoffScheduled, false)
  assert.equal(handoffCalled, false)
  assert.ok(restartEnvSeen !== undefined)
  assert.equal("OPENCODE_SESSION_ID" in restartEnvSeen, false)
  assert.equal("OPENCODE_PARENT_SESSION_ID" in restartEnvSeen, false)
})

test("runHandoffWorker waits until ALL sessions are idle, strips session env, transitions states, and handles expiry without live edits", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const logPath = join(host.stateDir, "sync-handoff.log")

  // 1. Waits across caller + another busy session until 0 busy sessions, then applies cleanly.
  const statuses: LiveServiceStatus[] = [
    runningService(["ses_caller", "ses_other"]),
    runningService(["ses_other"]),
    runningService([]),
  ]
  let probeIdx = 0
  let clock = Date.parse("2026-01-01T00:00:00.000Z")
  let applyEnvSeen: NodeJS.ProcessEnv | undefined
  let statusDuringApply: string | undefined

  const applied = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    skipModelCheck: true,
    triggerSessionId: "ses_caller",
    logPath,
    pollIntervalMs: 100,
    timeoutMs: 5000,
    pid: 7777,
    env: { OPENCODE_SESSION_ID: "ses_caller", OPENCODE_PARENT_SESSION_ID: "ses_parent", CUSTOM_VAR: "ok" },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    log: () => {},
    probeService: async () => statuses[Math.min(probeIdx++, statuses.length - 1)]!,
    runApply: async (opts) => {
      applyEnvSeen = opts.env
      statusDuringApply = readSyncHandoff(host.configDir)?.status
      return {
        ok: true,
        activation: "service+desktop",
        pendingRestart: {
          level: "desktop",
          reason: "Desktop override changed",
          command: "Quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)",
          busySessions: [],
        },
        errors: [],
      }
    },
  })

  assert.equal(probeIdx, 3)
  assert.equal(statusDuringApply, "applying")
  assert.equal(applied.status, "applied")
  assert.equal(applied.pendingRestart?.level, "desktop")
  assert.equal("OPENCODE_SESSION_ID" in (applyEnvSeen ?? {}), false)
  assert.equal("OPENCODE_PARENT_SESSION_ID" in (applyEnvSeen ?? {}), false)
  assert.equal(applyEnvSeen?.CUSTOM_VAR, "ok")
  const stored = readSyncHandoff(host.configDir)
  assert.equal(stored?.status, "applied")
  assert.equal(stored?.pendingRestart?.level, "desktop")

  // 2. Timeout writes status: "expired" without running apply or modifying live files.
  let applyRanOnTimeout = false
  let timeoutClock = Date.parse("2026-01-01T00:00:00.000Z")
  const expired = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_caller",
    logPath,
    pollIntervalMs: 100,
    timeoutMs: 250,
    pid: 7778,
    now: () => timeoutClock,
    sleep: async (ms) => {
      timeoutClock += ms
    },
    log: () => {},
    probeService: async () => runningService(["ses_still_busy"]),
    runApply: async () => {
      applyRanOnTimeout = true
      return { ok: true, activation: "service", pendingRestart: null, errors: [] }
    },
  })
  assert.equal(applyRanOnTimeout, false)
  assert.equal(expired.status, "expired")
  assert.match(expired.error ?? "", /ses_still_busy/)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)
  assert.equal(readSyncHandoff(host.configDir)?.status, "expired")
})

test("scheduleDetachedHandoff enforces single-flight, surfaces spawn/exit failures, strips env, and supports paths with spaces", async (t) => {
  const host = makeHost(t, "sync handoff with spaces ")
  writeManifest(host)

  // 1. Single-flight rejects duplicate live helper.
  writeSyncHandoff(host.configDir, sampleHandoff(host, { status: "waiting", pid: 88888 }))
  const dup = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_caller",
    isPidAlive: (pid) => pid === 88888,
  })
  assert.equal(dup.ok, false)
  assert.match(dup.error, /88888/)
  assert.match(dup.error, /waiting/)

  // 2. Failed spawn surfaces error cleanly (after stale pid allows scheduling).
  const spawnFail = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_caller",
    isPidAlive: () => false,
    spawnWorker: () => {
      throw new Error("EACCES synthetic spawn failure")
    },
  })
  assert.equal(spawnFail.ok, false)
  assert.match(spawnFail.error, /EACCES synthetic spawn failure/)

  // 3. Premature child exit surfaces error cleanly.
  const earlyExit = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_caller",
    isPidAlive: () => false,
    startupTimeoutMs: 500,
    spawnWorker: () =>
      fakeChild(12345, (child) => {
        child.emit("exit", 1, null)
      }),
  })
  assert.equal(earlyExit.ok, false)
  assert.match(earlyExit.error, /exited prematurely/i)

  // 4. Real detached spawn with spaces in checkout/config/home paths + shell: false + stripped env + token!
  //    Uses a tiny Node worker script that validates stripped env, claims the reservation token, and stays alive.
  const workerScript = join(host.checkoutDir, "scripts", "test handoff worker.mjs")
  put(
    workerScript,
    [
      "import { writeFileSync } from 'node:fs'",
      "import { join } from 'node:path'",
      "const args = process.argv.slice(2)",
      "const get = (flag) => args[args.indexOf(flag) + 1]",
      "const configDir = get('--config-dir')",
      "const state = {",
      "  schemaVersion: 1,",
      "  status: 'waiting',",
      "  pid: process.pid,",
      "  token: get('--token'),",
      "  claimed: true,",
      "  confirmed: false,",
      "  startedAt: get('--started-at'),",
      "  deadlineAt: get('--deadline-at'),",
      "  triggerSessionId: get('--trigger-session'),",
      "  checkoutDir: get('--checkout-dir'),",
      "  logPath: get('--log-path'),",
      "  summary: `hasSession=${'OPENCODE_SESSION_ID' in process.env},hasParent=${'OPENCODE_PARENT_SESSION_ID' in process.env}`,",
      "}",
      "writeFileSync(join(configDir, 'sync-handoff.json'), JSON.stringify(state, null, 2) + '\\n')",
      "setTimeout(() => {}, 10_000)",
    ].join("\n"),
  )

  const realSpawned = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_spaces",
    workerEntrypoint: workerScript,
    env: { ...process.env, OPENCODE_SESSION_ID: "ses_spaces", OPENCODE_PARENT_SESSION_ID: "ses_parent" },
    isPidAlive: () => false,
    startupTimeoutMs: 5000,
  })
  if (realSpawned.ok) {
    t.after(() => {
      try {
        process.kill(realSpawned.handoff.pid, "SIGKILL")
      } catch {
        // Ignore already-exited test worker.
      }
    })
  }
  assert.equal(realSpawned.ok, true, realSpawned.ok ? "" : realSpawned.error)
  assert.equal(realSpawned.handoff.claimed, true)
  assert.equal(realSpawned.handoff.confirmed, true)
  assert.equal(realSpawned.handoff.triggerSessionId, "ses_spaces")
  assert.equal(realSpawned.handoff.summary, "hasSession=false,hasParent=false")
  assert.ok(typeof realSpawned.handoff.token === "string" && realSpawned.handoff.token.length > 0)
  assert.match(realSpawned.handoff.logPath, /sync-handoff-[a-f0-9]+\.log$/)
  assert.ok(realSpawned.handoff.checkoutDir.includes(" "))
})

test("buildRestartCommand keeps service+desktop command runnable and puts Desktop instructions in prose", async (t) => {
  const host = makeHost(t)
  writeManifest(host, {
    surface: "desktop",
    packs: { "text-tool": true, "docs-server": true },
  })
  // Apply once offline, then record a service+desktop pendingRestart via apply with busy session.
  const first = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(first.ok, true)

  // Seed a pending desktop restart in sync-state, then trigger a service pack change while another session is busy.
  const state = readSyncState(host.configDir)!
  writeSyncState(host.configDir, {
    ...state,
    pendingRestart: {
      level: "desktop",
      reason: "Desktop override changed",
      command: "Quit and reopen OpenCode Desktop (and approve any one-time override trust prompt)",
      busySessions: [],
    },
  })
  put(join(host.configDir, "secrets", "other-key"), "v2\n")
  writeManifest(host, {
    surface: "desktop",
    accounts: { provider: "example", secretFile: "secrets/other-key", verified: true },
  })
  const combined = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => runningService(["ses_other"]),
    },
  })
  assert.equal(combined.ok, true)
  assert.equal(combined.pendingRestart?.level, "service+desktop")
  assert.equal(combined.pendingRestart?.command, "opencode service restart")
  assert.equal(combined.pendingRestart?.command.includes("&&"), false)
  assert.match(combined.guidance.join("\n"), /quit and reopen OpenCode Desktop/i)
})

// ---------------------------------------------------------------------------
// 4. Observability: check, doctor, uninstall, and apply cleanup
// ---------------------------------------------------------------------------

test("check, doctor, uninstall, and direct apply handle sync-handoff.json across all states (fail-closed on symlinks/foreign files)", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const first = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(first.ok, true, first.errors.join("; "))

  const checkOpts = {
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    noGit: true,
    probes,
  } as const
  const doctorOpts = {
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    binDir: host.binDir,
    probes,
  } as const

  // Active handoff -> check reports handoff-active, doctor warns, uninstall refuses!
  writeSyncHandoff(host.configDir, sampleHandoff(host, { status: "waiting", pid: 44444 }))
  const activeCheck = await runCheck({ ...checkOpts, deps: { isPidAlive: (pid) => pid === 44444 } })
  assert.ok(activeCheck.reasons.some((r) => r.kind === "handoff-active"))
  assert.equal(activeCheck.exitCode, EXIT_OK)
  const activeDoctor = await runDoctor({ ...doctorOpts, deps: { isPidAlive: (pid) => pid === 44444 } })
  assert.equal(activeDoctor.checks.find((c) => c.id === "sync-handoff")?.status, "warn")
  const activeUninstall = removeSyncHandoff(host.configDir, { isPidAlive: (pid) => pid === 44444 })
  assert.equal(activeUninstall.status, "refused")

  // Stale handoff (dead PID) -> check reports handoff-stale, doctor warns.
  const staleCheck = await runCheck({ ...checkOpts, deps: { isPidAlive: () => false } })
  assert.ok(staleCheck.reasons.some((r) => r.kind === "handoff-stale"))
  const staleDoctor = await runDoctor({ ...doctorOpts, deps: { isPidAlive: () => false } })
  assert.equal(staleDoctor.checks.find((c) => c.id === "sync-handoff")?.status, "warn")

  // Failed handoff -> check reports handoff-failed, doctor fails.
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, { status: "failed", finishedAt: "2026-01-01T00:01:00.000Z", error: "restart failed" }),
  )
  const failedCheck = await runCheck(checkOpts)
  assert.ok(failedCheck.reasons.some((r) => r.kind === "handoff-failed"))
  const failedDoctor = await runDoctor(doctorOpts)
  assert.equal(failedDoctor.checks.find((c) => c.id === "sync-handoff")?.status, "fail")

  // Expired handoff -> check reports handoff-expired, doctor warns.
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, { status: "expired", finishedAt: "2026-01-01T00:15:00.000Z", error: "timed out" }),
  )
  const expiredCheck = await runCheck(checkOpts)
  assert.ok(expiredCheck.reasons.some((r) => r.kind === "handoff-expired"))
  const expiredDoctor = await runDoctor(doctorOpts)
  assert.equal(expiredDoctor.checks.find((c) => c.id === "sync-handoff")?.status, "warn")

  // Applied handoff -> check is quiet (upToDate), doctor passes!
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, { status: "applied", finishedAt: "2026-01-01T00:00:10.000Z", summary: "Applied cleanly." }),
  )
  const appliedCheck = await runCheck(checkOpts)
  assert.equal(appliedCheck.reasons.some((r) => r.kind.startsWith("handoff-")), false)
  const appliedDoctor = await runDoctor(doctorOpts)
  assert.equal(appliedDoctor.checks.find((c) => c.id === "sync-handoff")?.status, "pass")

  // Direct apply cleans up superseded terminal sync-handoff.json.
  const directApply = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: { detectOpencodeVersion: () => "2.7.0" },
  })
  assert.equal(directApply.ok, true)
  assert.equal(inspectSyncHandoff(host.configDir).state, "absent")

  // Foreign file at sync-handoff.json -> check exit 1 (handoff-invalid), doctor fails, uninstall refuses!
  const handoffPath = syncHandoffPath(host.configDir)
  writeFileSync(handoffPath, JSON.stringify({ foreign: true }), "utf8")
  const invalidCheck = await runCheck(checkOpts)
  assert.equal(invalidCheck.exitCode, EXIT_ERROR)
  assert.ok(invalidCheck.reasons.some((r) => r.kind === "handoff-invalid"))
  const invalidDoctor = await runDoctor(doctorOpts)
  assert.equal(invalidDoctor.checks.find((c) => c.id === "sync-handoff")?.status, "fail")
  const foreignUninstall = uninstallMachine({
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
    dryRun: true,
  })
  assert.equal(foreignUninstall.ok, false)
  assert.ok(foreignUninstall.actions.some((a) => a.kind === "sync-handoff" && a.status === "refused"))
  rmSync(handoffPath, { force: true })

  // Symlink at sync-handoff.json -> uninstall refuses fail-closed!
  if (process.platform !== "win32") {
    const decoy = join(host.root, "decoy.json")
    writeFileSync(decoy, "do-not-delete\n", "utf8")
    symlinkSync(decoy, handoffPath)
    const symlinkUninstall = uninstallMachine({
      configDir: host.configDir,
      checkoutDir: host.checkoutDir,
      homeDir: host.homeDir,
      binDir: host.binDir,
    })
    assert.equal(symlinkUninstall.ok, false)
    assert.ok(symlinkUninstall.actions.some((a) => a.kind === "sync-handoff" && a.status === "refused"))
    assert.equal(existsSync(decoy), true)
    rmSync(handoffPath, { force: true })
  }

  // Valid terminal sync-handoff.json -> uninstall removes it cleanly!
  writeSyncHandoff(host.configDir, sampleHandoff(host, { status: "expired", finishedAt: "2026-01-01T00:15:00.000Z" }))
  if (process.platform !== "win32") {
    assert.equal(lstatSync(handoffPath).mode & 0o777, 0o600)
  }
  const cleanUninstall = uninstallMachine({
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
  })
  assert.equal(cleanUninstall.ok, true, cleanUninstall.errors.join("; "))
  assert.ok(cleanUninstall.actions.some((a) => a.kind === "sync-handoff" && a.status === "removed"))
  assert.equal(existsSync(handoffPath), false)
})

test("CLI parses apply-handoff cleanly, emits pure JSON on --json, and rejects unsupported flags", async (t) => {
  const host = makeHost(t)
  const parsed = parseOcSyncArgs(
    [
      "apply-handoff",
      "--checkout-dir",
      host.checkoutDir,
      "--config-dir",
      host.configDir,
      "--home-dir",
      host.homeDir,
      "--trigger-session",
      "ses_cli",
      "--token",
      "tok_cli_1234",
      "--poll-interval-ms",
      "50",
      "--timeout-ms",
      "500",
      "--skip-model-check",
    ],
    { site },
  )
  assert.equal(parsed.kind, "apply-handoff")
  if (parsed.kind === "apply-handoff") {
    assert.equal(parsed.triggerSessionId, "ses_cli")
    assert.equal(parsed.token, "tok_cli_1234")
    assert.equal(parsed.pollIntervalMs, 50)
    assert.equal(parsed.timeoutMs, 500)
    assert.equal(parsed.skipModelCheck, true)
  }

  // Running `oc-sync apply-handoff` with a matching reservation applies immediately when service is offline
  // and emits PURE JSON on stdout when `--json` is passed (progress logs go to stderr).
  writeManifest(host)
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: "tok_cli_1234",
      claimed: false,
      confirmed: false,
      triggerSessionId: "ses_cli",
    }),
  )
  let stdout = ""
  let stderr = ""
  const confirmTimer = setInterval(() => {
    if (confirmClaimedReservation(host, "tok_cli_1234")) clearInterval(confirmTimer)
  }, 5)
  t.after(() => clearInterval(confirmTimer))
  const code = await runOcSyncCli(
    [
      "apply-handoff",
      "--checkout-dir",
      host.checkoutDir,
      "--config-dir",
      host.configDir,
      "--home-dir",
      host.homeDir,
      "--bin-dir",
      host.binDir,
      "--trigger-session",
      "ses_cli",
      "--token",
      "tok_cli_1234",
      "--skip-model-check",
      "--json",
    ],
    {
      stdout: (text) => {
        stdout += text
      },
      stderr: (text) => {
        stderr += text
      },
    },
    { site, env: { ...process.env, OPENCODE_SESSION_ID: "ses_cli" } },
  )
  assert.equal(code, EXIT_OK, stderr)
  const parsedOut = JSON.parse(stdout) as { statePath: string; handoff: SyncHandoffState }
  assert.equal(parsedOut.handoff.status, "applied")
  assert.equal(parsedOut.handoff.token, "tok_cli_1234")
  const stored = readSyncHandoff(host.configDir)
  assert.equal(stored?.status, "applied")
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), true)
})

test("init without --no-apply hits policy gate cleanly over live loopback HTTP, prints Human-Only Checklist + apply --restart guidance, and apply --restart --dry-run previews handoff", async (t) => {
  const host = makeHost(t)
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname
    res.setHeader("content-type", "application/json")
    if (pathname === "/api/session/active") {
      res.end(JSON.stringify({ data: { ses_setup: { type: "running" } } }))
      return
    }
    if (pathname === "/api/session/ses_setup") {
      res.end(JSON.stringify({ data: { id: "ses_setup", model: { providerID: "builtin-demo", id: "default" } } }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: "not found" }))
  })
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise))
  t.after(() => new Promise<void>((resolvePromise) => server.close(() => resolvePromise())))
  const addr = server.address()
  assert.ok(addr !== null && typeof addr === "object")
  writeFileSync(
    join(host.stateDir, "service.json"),
    JSON.stringify({ url: `http://127.0.0.1:${addr.port}`, pid: process.pid, version: "2.7.0" }),
  )

  const envWithSession = {
    ...process.env,
    XDG_CONFIG_HOME: join(host.homeDir, ".config"),
    XDG_DATA_HOME: join(host.homeDir, ".local", "share"),
    XDG_STATE_HOME: join(host.homeDir, ".local", "state"),
    OPENCODE_SESSION_ID: "ses_setup",
  }

  let initStdout = ""
  let initStderr = ""
  const initCode = await runOcSyncCli(
    [
      "init",
      "--preset",
      "small",
      "--surface",
      "headless",
      "--no-git",
      "--skip-model-check",
    ],
    {
      stdout: (text) => {
        initStdout += text
      },
      stderr: (text) => {
        initStderr += text
      },
    },
    {
      checkoutDir: host.checkoutDir,
      homeDir: host.homeDir,
      configDir: host.configDir,
      site,
      env: envWithSession,
    },
  )
  assert.equal(initCode, EXIT_ERROR, initStderr)
  assert.equal(existsSync(machineManifestPath(host.configDir)), true)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)
  assert.equal(existsSync(join(host.configDir, "AGENTS.md")), false)
  assert.equal(readSyncState(host.configDir), null)
  assert.match(initStdout, /Human-Only Checklist:/)
  assert.match(initStdout, /apply --restart/)

  // Now preview `apply --restart --dry-run` from the same active chat session over real loopback HTTP!
  let dryStdout = ""
  let dryStderr = ""
  const dryCode = await runOcSyncCli(
    ["apply", "--restart", "--dry-run", "--no-git", "--skip-model-check"],
    {
      stdout: (text) => {
        dryStdout += text
      },
      stderr: (text) => {
        dryStderr += text
      },
    },
    {
      checkoutDir: host.checkoutDir,
      homeDir: host.homeDir,
      configDir: host.configDir,
      site,
      env: envWithSession,
    },
  )
  assert.equal(dryCode, EXIT_OK, dryStderr)
  assert.match(dryStdout, /\[planned\] handoff:.*detached idle-wait handoff/i)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)
  assert.equal(readSyncHandoff(host.configDir), null)
})

// ---------------------------------------------------------------------------
// 5. Hardening regression tests (Findings #1-#8)
// ---------------------------------------------------------------------------

test("exclusive reservation: concurrent scheduling allows only one winner, lost ownership aborts worker, and direct apply-handoff refuses foreign/malformed/active records", async (t) => {
  const host = makeHost(t)
  writeManifest(host)

  // 1. Concurrent/simultaneous scheduling: only one wins, zero duplicate spawns.
  let spawns = 0
  const makeScheduleCall = (sessionId: string) =>
    scheduleDetachedHandoff({
      checkoutDir: host.checkoutDir,
      configDir: host.configDir,
      stateDir: host.stateDir,
      hostHomeDir: host.homeDir,
      triggerSessionId: sessionId,
      startupTimeoutMs: 500,
      spawnWorker: (opts) => {
        spawns += 1
        const token = opts.args[opts.args.indexOf("--token") + 1]!
        const startedAt = opts.args[opts.args.indexOf("--started-at") + 1]!
        const deadlineAt = opts.args[opts.args.indexOf("--deadline-at") + 1]!
        const logPath = opts.args[opts.args.indexOf("--log-path") + 1]!
        const child = fakeChild(33000 + spawns)
        setTimeout(() => {
          writeSyncHandoff(host.configDir, {
            schemaVersion: 1,
            status: "waiting",
            pid: child.pid!,
            token,
            claimed: true,
            confirmed: false,
            startedAt,
            deadlineAt,
            triggerSessionId: sessionId,
            checkoutDir: host.checkoutDir,
            logPath,
          })
        }, 40)
        return child
      },
    })

  const [firstSched, secondSched] = await Promise.all([makeScheduleCall("ses_a"), makeScheduleCall("ses_b")])
  const winners = [firstSched, secondSched].filter((r) => r.ok)
  const losers = [firstSched, secondSched].filter((r) => !r.ok)
  assert.equal(winners.length, 1)
  assert.equal(losers.length, 1)
  assert.equal(spawns, 1)
  assert.equal(winners[0]?.handoff.confirmed, true)

  // 2. Replacing sync-handoff.json while worker is waiting causes worker to abort
  //    without invoking runApply, without touching live files, and without overwriting the replacement!
  const ownerToken = "tok_worker_owner"
  const replacementToken = "tok_foreign_replacement"
  const logPath = join(host.stateDir, `sync-handoff-${ownerToken}.log`)
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: ownerToken,
      claimed: false,
      confirmed: false,
      logPath,
    }),
  )
  let applyInvoked = false
  let probeTurn = 0
  const aborted = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_caller",
    token: ownerToken,
    requireReservation: true,
    logPath,
    pid: 41001,
    pollIntervalMs: 10,
    timeoutMs: 5000,
    log: () => {},
    sleep: confirmingSleep(host, ownerToken, async () => {
      // Simulate another scheduler or user replacing sync-handoff.json while waiting.
      writeSyncHandoff(
        host.configDir,
        sampleHandoff(host, {
          status: "waiting",
          pid: 42002,
          token: replacementToken,
          triggerSessionId: "ses_replacement",
        }),
      )
    }),
    probeService: async () => {
      probeTurn += 1
      return probeTurn === 1 ? runningService(["ses_busy"]) : runningService([])
    },
    runApply: async () => {
      applyInvoked = true
      return { ok: true, activation: "service", pendingRestart: null, errors: [] }
    },
  })
  assert.equal(aborted.status, "failed")
  assert.match(aborted.error ?? "", /ownership lost/i)
  assert.equal(applyInvoked, false)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)
  const preserved = readSyncHandoff(host.configDir)
  assert.equal(preserved?.token, replacementToken)
  assert.equal(preserved?.pid, 42002)

  // 3. Direct CLI `apply-handoff` refuses fail-closed when reservation is missing, malformed, or active with another token.
  const handoffPath = syncHandoffPath(host.configDir)
  const malformedPayload = '{"foreign": "untouched"}\n'
  writeFileSync(handoffPath, malformedPayload, "utf8")
  let malformedOut = ""
  const malformedCode = await runOcSyncCli(
    [
      "apply-handoff",
      "--checkout-dir",
      host.checkoutDir,
      "--config-dir",
      host.configDir,
      "--home-dir",
      host.homeDir,
      "--trigger-session",
      "ses_direct",
      "--token",
      "tok_bogus",
      "--skip-model-check",
      "--json",
    ],
    { stdout: (text) => { malformedOut += text }, stderr: () => {} },
    { site },
  )
  assert.equal(malformedCode, EXIT_ERROR)
  assert.equal(readFileSync(handoffPath, "utf8"), malformedPayload)
  assert.equal((JSON.parse(malformedOut) as { handoff: SyncHandoffState }).handoff.status, "failed")

  // Active foreign record also stays untouched when direct apply-handoff runs with wrong token.
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, { status: "waiting", pid: process.pid, token: "tok_real_active" }),
  )
  const wrongTokenCode = await runOcSyncCli(
    [
      "apply-handoff",
      "--checkout-dir",
      host.checkoutDir,
      "--config-dir",
      host.configDir,
      "--home-dir",
      host.homeDir,
      "--trigger-session",
      "ses_direct",
      "--token",
      "tok_wrong",
      "--skip-model-check",
    ],
    { stdout: () => {}, stderr: () => {} },
    { site },
  )
  assert.equal(wrongTokenCode, EXIT_ERROR)
  assert.equal(readSyncHandoff(host.configDir)?.token, "tok_real_active")
})

test("startup failure cancellation terminates live child (SIGTERM -> SIGKILL), removes own reservation, calls unref, and rejects already-exited child", async (t) => {
  const host = makeHost(t)
  writeManifest(host)

  // 1. Startup timeout with stubborn live child (ignores SIGTERM): escalates to SIGKILL, clears own reservation, unrefs.
  let stubbornChild: FakeChildProcess | undefined
  const timedOut = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_timeout",
    startupTimeoutMs: 60,
    spawnWorker: () => {
      stubbornChild = fakeChild(51001, undefined, { ignoreSigterm: true })
      return stubbornChild
    },
  })
  assert.equal(timedOut.ok, false)
  assert.match(timedOut.error, /Timed out waiting/i)
  assert.ok(stubbornChild !== undefined)
  assert.deepEqual(
    stubbornChild.killSignals,
    process.platform === "win32" ? ["SIGKILL"] : ["SIGTERM", "SIGKILL"],
  )
  assert.equal(stubbornChild.unrefCalled(), true)
  assert.equal(readSyncHandoff(host.configDir), null)

  // 2. Already-exited child (exitCode === 0) is rejected EVEN IF a matching waiting record was written!
  let exitedChild: FakeChildProcess | undefined
  const alreadyExited = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_exited",
    startupTimeoutMs: 300,
    spawnWorker: (opts) => {
      const token = opts.args[opts.args.indexOf("--token") + 1]!
      const startedAt = opts.args[opts.args.indexOf("--started-at") + 1]!
      const deadlineAt = opts.args[opts.args.indexOf("--deadline-at") + 1]!
      const logPath = opts.args[opts.args.indexOf("--log-path") + 1]!
      writeSyncHandoff(host.configDir, {
        schemaVersion: 1,
        status: "waiting",
        pid: 51002,
        token,
        claimed: true,
        confirmed: false,
        startedAt,
        deadlineAt,
        triggerSessionId: "ses_exited",
        checkoutDir: host.checkoutDir,
        logPath,
      })
      exitedChild = fakeChild(51002, undefined, { initialExitCode: 0 })
      return exitedChild
    },
  })
  assert.equal(alreadyExited.ok, false)
  assert.match(alreadyExited.error, /exited prematurely/i)
  assert.equal(exitedChild?.unrefCalled(), true)
  assert.equal(readSyncHandoff(host.configDir), null)
})

test("safe exclusive private log creation preserves pre-existing sync-handoff.log and parent permissions, and rejects symlinked parent/entrypoint", async (t) => {
  const host = makeHost(t)
  writeManifest(host)

  // Pre-existing sync-handoff.log must NEVER be truncated or modified.
  const fixedLogPath = join(host.stateDir, "sync-handoff.log")
  const fixedLogContent = "pre-existing-important-log-content\n"
  writeFileSync(fixedLogPath, fixedLogContent, "utf8")
  if (process.platform !== "win32") {
    chmodSync(host.stateDir, 0o755)
  }

  const scheduled = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_log",
    startupTimeoutMs: 500,
    spawnWorker: (opts) => {
      const token = opts.args[opts.args.indexOf("--token") + 1]!
      const startedAt = opts.args[opts.args.indexOf("--started-at") + 1]!
      const deadlineAt = opts.args[opts.args.indexOf("--deadline-at") + 1]!
      const logPath = opts.args[opts.args.indexOf("--log-path") + 1]!
      const child = fakeChild(52001)
      writeSyncHandoff(host.configDir, {
        schemaVersion: 1,
        status: "waiting",
        pid: 52001,
        token,
        claimed: true,
        confirmed: false,
        startedAt,
        deadlineAt,
        triggerSessionId: "ses_log",
        checkoutDir: host.checkoutDir,
        logPath,
      })
      return child
    },
  })
  assert.equal(scheduled.ok, true, scheduled.ok ? "" : scheduled.error)
  assert.equal(readFileSync(fixedLogPath, "utf8"), fixedLogContent)
  assert.notEqual(scheduled.handoff.logPath, fixedLogPath)
  assert.match(scheduled.handoff.logPath, /sync-handoff-[a-f0-9]+\.log$/)
  if (process.platform !== "win32") {
    assert.equal(lstatSync(scheduled.handoff.logPath).mode & 0o777, 0o600)
    // Pre-existing stateDir permissions MUST NOT be altered by scheduleDetachedHandoff!
    assert.equal(lstatSync(host.stateDir).mode & 0o777, 0o755)
  }

  // Symlinked parent dir for log and symlinked worker entrypoint must fail closed on POSIX.
  if (process.platform !== "win32") {
    rmSync(syncHandoffPath(host.configDir), { force: true })
    const realLogDir = join(host.root, "real-log-dir")
    mkdirSync(realLogDir, { recursive: true })
    const symlinkStateDir = join(host.root, "symlink-state-dir")
    symlinkSync(realLogDir, symlinkStateDir)
    const symlinkParentRes = await scheduleDetachedHandoff({
      checkoutDir: host.checkoutDir,
      configDir: host.configDir,
      stateDir: symlinkStateDir,
      hostHomeDir: host.homeDir,
      triggerSessionId: "ses_symlink_parent",
    })
    assert.equal(symlinkParentRes.ok, false)
    assert.match(symlinkParentRes.error, /symbolic link/i)

    const symlinkEntry = join(host.checkoutDir, "scripts", "symlink-entry.ts")
    symlinkSync(join(host.checkoutDir, "scripts", "oc-sync.ts"), symlinkEntry)
    const symlinkEntryRes = await scheduleDetachedHandoff({
      checkoutDir: host.checkoutDir,
      configDir: host.configDir,
      stateDir: host.stateDir,
      hostHomeDir: host.homeDir,
      triggerSessionId: "ses_symlink_entry",
      workerEntrypoint: symlinkEntry,
    })
    assert.equal(symlinkEntryRes.ok, false)
    assert.match(symlinkEntryRes.error, /symbolic link/i)
  }
})

test("uninstallMachine preflights sync-handoff.json BEFORE removing any managed artifact (active PID, malformed, or symlinked)", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const applied = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(applied.ok, true, applied.errors.join("; "))

  const managedPaths = [
    join(host.configDir, "opencode.jsonc"),
    join(host.configDir, "AGENTS.md"),
    join(host.configDir, "instruction-install.json"),
    join(host.configDir, "sync-state.json"),
    join(host.binDir, platform === "win32" ? "pdf-text.cmd" : "pdf-text"),
    join(host.binDir, platform === "win32" ? "oc-sync.cmd" : "oc-sync"),
  ]
  for (const p of managedPaths) {
    assert.equal(existsSync(p), true, `expected managed artifact ${p} to exist before uninstall`)
  }
  const assertAllManagedIntact = () => {
    for (const p of managedPaths) {
      assert.equal(existsSync(p), true, `managed artifact ${p} must NOT be removed on preflight refusal`)
    }
  }

  // 1. Active live worker PID -> refuses with ZERO managed artifacts removed.
  writeSyncHandoff(host.configDir, sampleHandoff(host, { status: "waiting", pid: 61001, token: "tok_live" }))
  const activeRes = uninstallMachine({
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
    deps: { isPidAlive: (pid) => pid === 61001 },
  })
  assert.equal(activeRes.ok, false)
  assert.equal(activeRes.exitCode, EXIT_ERROR)
  assert.equal(activeRes.actions.length, 1)
  assert.equal(activeRes.actions[0]?.kind, "sync-handoff")
  assert.equal(activeRes.actions[0]?.status, "refused")
  assertAllManagedIntact()

  // 2. Malformed sync-handoff.json -> refuses with ZERO managed artifacts removed.
  const handoffPath = syncHandoffPath(host.configDir)
  writeFileSync(handoffPath, "{ not valid json", "utf8")
  const malformedRes = uninstallMachine({
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
  })
  assert.equal(malformedRes.ok, false)
  assert.equal(malformedRes.exitCode, EXIT_ERROR)
  assert.equal(malformedRes.actions.length, 1)
  assert.equal(malformedRes.actions[0]?.status, "refused")
  assertAllManagedIntact()

  // 3. Symlinked sync-handoff.json -> refuses with ZERO managed artifacts removed.
  if (process.platform !== "win32") {
    rmSync(handoffPath, { force: true })
    const decoy = join(host.root, "decoy-uninstall.json")
    writeFileSync(decoy, "keep-me\n", "utf8")
    symlinkSync(decoy, handoffPath)
    const symlinkRes = uninstallMachine({
      configDir: host.configDir,
      checkoutDir: host.checkoutDir,
      homeDir: host.homeDir,
      binDir: host.binDir,
    })
    assert.equal(symlinkRes.ok, false)
    assert.equal(symlinkRes.exitCode, EXIT_ERROR)
    assert.equal(symlinkRes.actions.length, 1)
    assert.equal(symlinkRes.actions[0]?.status, "refused")
    assert.equal(existsSync(decoy), true)
    assertAllManagedIntact()
  }
})

test("apply-handoff CLI rejects --dry-run and unsupported flags with exit 1 and exits non-zero on expiry", async (t) => {
  const host = makeHost(t)
  writeManifest(host)

  // 1. --dry-run rejected immediately before touching any file.
  let dryErr = ""
  const dryCode = await runOcSyncCli(
    [
      "apply-handoff",
      "--checkout-dir",
      host.checkoutDir,
      "--config-dir",
      host.configDir,
      "--home-dir",
      host.homeDir,
      "--trigger-session",
      "ses_dry",
      "--token",
      "tok_dry",
      "--dry-run",
    ],
    { stdout: () => {}, stderr: (text) => { dryErr += text } },
    { site },
  )
  assert.equal(dryCode, EXIT_ERROR)
  assert.match(dryErr, /does not support `--dry-run`/i)
  assert.equal(readSyncHandoff(host.configDir), null)

  // 2. Other unsupported flags (e.g. --hot-only) also rejected with exit 1.
  assert.throws(
    () =>
      parseOcSyncArgs(
        [
          "apply-handoff",
          "--trigger-session",
          "ses_x",
          "--token",
          "tok_x",
          "--hot-only",
        ],
        { site },
      ),
    /does not support `--hot-only`/i,
  )

  // 3. Expired handoff returns EXIT_ERROR (1) and pure JSON on stdout when --json is passed.
  const pastStartedAt = new Date(Date.now() - 120_000).toISOString()
  const pastDeadline = new Date(Date.now() - 60_000).toISOString()
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: "tok_expire",
      claimed: false,
      confirmed: false,
      triggerSessionId: "ses_expire",
      startedAt: pastStartedAt,
      deadlineAt: pastDeadline,
    }),
  )
  let expOut = ""
  let expErr = ""
  const expCode = await runOcSyncCli(
    [
      "apply-handoff",
      "--checkout-dir",
      host.checkoutDir,
      "--config-dir",
      host.configDir,
      "--home-dir",
      host.homeDir,
      "--trigger-session",
      "ses_expire",
      "--token",
      "tok_expire",
      "--started-at",
      pastStartedAt,
      "--deadline-at",
      pastDeadline,
      "--skip-model-check",
      "--json",
    ],
    {
      stdout: (text) => { expOut += text },
      stderr: (text) => { expErr += text },
    },
    { site },
  )
  assert.equal(expCode, EXIT_ERROR)
  const expJson = JSON.parse(expOut) as { statePath: string; handoff: SyncHandoffState }
  assert.equal(expJson.handoff.status, "expired")
  assert.equal(readSyncHandoff(host.configDir)?.status, "expired")
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)
  assert.ok(expErr.includes("expired"))
})

test("handoff preserves requiredActivation for patch-only repair and fails when service activation does not complete", async (t) => {
  const host = makeHost(t)
  writeManifest(host, { packs: { "text-tool": true, "docs-server": true, "patched-tool": true } })
  // Seed an already-applied machine so live config itself does not change on the next run.
  let patchesApplied = true
  const patchDeps = {
    detectOpencodeVersion: () => "2.7.0",
    checkPatches: () => ({
      ok: patchesApplied,
      bundleDigest: "a".repeat(64),
      errors: patchesApplied ? [] : ["patch missing"],
    }),
    applyPatches: () => {
      patchesApplied = true
      return { bundleDigest: "a".repeat(64), appliedDescriptors: ["demo-patch"] }
    },
  }
  const initial = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      ...patchDeps,
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(initial.ok, true, initial.errors.join("; "))

  // Now patches become unapplied (e.g. after npm install), while caller session is busy.
  // Parent repairs patches in Step 4b and schedules handoff with requiredActivation.service = true.
  patchesApplied = false
  const handoffToken = "tok_patch_only"
  const logPath = join(host.stateDir, `sync-handoff-${handoffToken}.log`)
  const scheduled = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    restart: true,
    env: { OPENCODE_SESSION_ID: "ses_self" },
    deps: {
      ...patchDeps,
      probeService: async () => runningService(["ses_self"]),
      scheduleHandoff: async (opts) => {
        assert.equal(opts.requiredActivation?.service, true)
        const state: SyncHandoffState = {
          schemaVersion: 1,
          status: "waiting",
          pid: process.pid,
          token: handoffToken,
          claimed: false,
          confirmed: false,
          startedAt: new Date().toISOString(),
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          triggerSessionId: opts.triggerSessionId,
          checkoutDir: host.checkoutDir,
          logPath,
          requiredActivation: opts.requiredActivation,
        }
        const statePath = writeSyncHandoff(host.configDir, state)
        return { ok: true, statePath, handoff: state }
      },
    },
  })
  assert.equal(scheduled.ok, true, scheduled.errors.join("; "))
  assert.equal(scheduled.handoffScheduled, true)
  assert.equal(patchesApplied, true)

  // Worker now runs when patches are ALREADY up to date (checkPatches returns ok: true).
  // Because requiredActivation.service was persisted in sync-handoff.json, worker STILL restarts service!
  let restartCalls = 0
  const workerRes = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    skipModelCheck: true,
    triggerSessionId: "ses_self",
    token: handoffToken,
    requireReservation: true,
    logPath,
    sleep: confirmingSleep(host, handoffToken),
    log: () => {},
    probeService: async () => runningService([]),
    runApply: (applyOpts) =>
      applyMachine({
        site,
        ...applyOpts,
        probes,
        deps: {
          ...patchDeps,
          probeService: async () => runningService([]),
          restartService: async () => {
            restartCalls += 1
            return { ok: true, detail: "restarted service for carried-forward patch" }
          },
        },
      }),
  })
  assert.equal(workerRes.status, "applied", workerRes.error)
  assert.equal(restartCalls, 1)

  // 2. Incomplete service activation (applyMachine returns ok: true with pendingRestart.level === "service")
  //    MUST be recorded as status: "failed" rather than "applied"!
  const incompleteToken = "tok_incomplete_svc"
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: incompleteToken,
      claimed: false,
      confirmed: false,
      triggerSessionId: "ses_self",
      logPath: join(host.stateDir, `sync-handoff-${incompleteToken}.log`),
    }),
  )
  const incomplete = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_self",
    token: incompleteToken,
    requireReservation: true,
    logPath: join(host.stateDir, `sync-handoff-${incompleteToken}.log`),
    sleep: confirmingSleep(host, incompleteToken),
    log: () => {},
    probeService: async () => runningService([]),
    runApply: async () => ({
      ok: true,
      activation: "service",
      pendingRestart: {
        level: "service",
        reason: "Deferred because 1 active session(s) are busy.",
        command: "opencode service restart",
        busySessions: ["ses_new_busy"],
      },
      errors: [],
    }),
  })
  assert.equal(incomplete.status, "failed")
  assert.match(incomplete.error ?? "", /Incomplete service activation/i)
  assert.equal(incomplete.pendingRestart?.level, "service")
  assert.equal(readSyncHandoff(host.configDir)?.status, "failed")
})

test("probes ignore earlier-turn assistant models, reject malformed /api/session/active entries, and worker expires on past-deadline idle response", async (t) => {
  const host = makeHost(t)
  writeFileSync(
    join(host.stateDir, "service.json"),
    JSON.stringify({ url: "http://127.0.0.1:4096", pid: process.pid, version: "2.7.0", password: "pw" }),
  )

  // 1. Earlier-turn assistant model MUST be ignored on a new default-model turn!
  const earlierTurnFetch = (async (input: string | URL) => {
    const pathname = new URL(String(input)).pathname
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
    if (pathname === "/api/session/active") {
      return json({ data: { ses_turn2: { type: "running" } } })
    }
    if (pathname === "/api/session/ses_turn2") {
      return json({ data: { id: "ses_turn2" } })
    }
    if (pathname === "/api/session/ses_turn2/context") {
      return json({
        data: [
          { type: "user", text: "turn 1" },
          { type: "assistant", model: { providerID: "example", id: "model" } },
          { type: "user", text: "turn 2 on default model, no assistant reply yet" },
        ],
      })
    }
    return json({})
  }) as typeof fetch

  const turn2Status = await probeLiveService({
    stateDir: host.stateDir,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    fetchImpl: earlierTurnFetch,
    isPidAlive: () => true,
    includeBusySessionModels: true,
  })
  assert.equal(turn2Status.state, "running")
  assert.equal(turn2Status.busySessionModels?.[0]?.sessionID, "ses_turn2")
  assert.equal(turn2Status.busySessionModels?.[0]?.providerID, null)

  // 2. Malformed /api/session/active entries fail closed as "unreachable".
  for (const badData of [
    { ses_bad: {} },
    { ses_bad: { type: "unexpected" } },
    { ses_bad: "running" },
    { ses_bad: 1 },
  ]) {
    const badStatus = await probeLiveService({
      stateDir: host.stateDir,
      checkoutDir: host.checkoutDir,
      configDir: host.configDir,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ data: badData }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
      isPidAlive: () => true,
    })
    assert.equal(badStatus.state, "unreachable")
  }

  // 3. Past-deadline idle response expires WITHOUT invoking runApply!
  const lateToken = "tok_late_idle"
  const startMs = Date.parse("2026-01-01T00:00:00.000Z")
  let clock = startMs
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: lateToken,
      claimed: false,
      confirmed: false,
      triggerSessionId: "ses_late",
      startedAt: new Date(startMs).toISOString(),
      deadlineAt: new Date(startMs + 200).toISOString(),
      logPath: join(host.stateDir, `sync-handoff-${lateToken}.log`),
    }),
  )
  let lateApplyCalled = false
  const lateExpired = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_late",
    token: lateToken,
    requireReservation: true,
    logPath: join(host.stateDir, `sync-handoff-${lateToken}.log`),
    startedAt: new Date(startMs).toISOString(),
    deadlineAt: new Date(startMs + 200).toISOString(),
    pollIntervalMs: 100,
    timeoutMs: 200,
    now: () => clock,
    sleep: confirmingSleep(host, lateToken),
    log: () => {},
    probeService: async () => {
      // Simulate probe waking up past the deadline and seeing an idle service.
      clock = startMs + 500
      return runningService([])
    },
    runApply: async () => {
      lateApplyCalled = true
      return { ok: true, activation: "service", pendingRestart: null, errors: [] }
    },
  })
  assert.equal(lateApplyCalled, false)
  assert.equal(lateExpired.status, "expired")
  assert.equal(readSyncHandoff(host.configDir)?.status, "expired")
})

// ---------------------------------------------------------------------------
// 6. Final review hardening tests (Blockers #1, #2, #4, #5)
// ---------------------------------------------------------------------------

test("claimed reservation rejects duplicate worker with same token and validates immutable reservation fields", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const token = "tok_single_claim"
  const startedAt = new Date(Date.now()).toISOString()
  const deadlineAt = new Date(Date.now() + 5 * 60 * 1000).toISOString()
  const logPath = join(host.stateDir, `sync-handoff-${token}.log`)

  // Seed an unclaimed reservation created by the scheduler.
  writeSyncHandoff(host.configDir, {
    schemaVersion: 1,
    status: "waiting",
    pid: process.pid,
    token,
    claimed: false,
    confirmed: false,
    startedAt,
    deadlineAt,
    triggerSessionId: "ses_origin",
    checkoutDir: host.checkoutDir,
    logPath,
  })

  // 1. Mismatched immutable fields MUST be rejected without claiming or modifying the reservation!
  const mismatchCases: readonly { readonly label: string; readonly overrides: Partial<Parameters<typeof runHandoffWorker>[0]> }[] = [
    { label: "checkoutDir", overrides: { checkoutDir: join(host.root, "other-checkout") } },
    { label: "triggerSessionId", overrides: { triggerSessionId: "ses_wrong" } },
    { label: "startedAt", overrides: { startedAt: new Date(Date.now() - 10_000).toISOString() } },
    { label: "deadlineAt", overrides: { deadlineAt: new Date(Date.now() + 99 * 60 * 1000).toISOString() } },
    { label: "logPath", overrides: { logPath: join(host.stateDir, "wrong.log") } },
  ]
  for (const { label, overrides } of mismatchCases) {
    let applyCalled = false
    const rejected = await runHandoffWorker({
      checkoutDir: host.checkoutDir,
      configDir: host.configDir,
      stateDir: host.stateDir,
      hostHomeDir: host.homeDir,
      triggerSessionId: "ses_origin",
      token,
      requireReservation: true,
      logPath,
      startedAt,
      deadlineAt,
      pid: 62000,
      log: () => {},
      probeService: async () => runningService([]),
      runApply: async () => {
        applyCalled = true
        return { ok: true, activation: "service", pendingRestart: null, errors: [] }
      },
      ...overrides,
    })
    assert.equal(rejected.status, "failed", `expected ${label} mismatch to fail`)
    assert.match(rejected.error ?? "", new RegExp(`${label} mismatch`, "i"))
    assert.equal(applyCalled, false)
    const stillUnclaimed = readSyncHandoff(host.configDir)
    assert.equal(stillUnclaimed?.claimed, false, `${label} mismatch must leave reservation unclaimed`)
    assert.equal(stillUnclaimed?.pid, process.pid)
  }

  // 2. First worker claims the reservation (pid 62001); while it is waiting, a second worker
  //    invoked with the SAME token MUST be refused without replacing pid 62001!
  let secondResult: SyncHandoffState | undefined
  let secondApplyCalled = false
  let firstApplyCalled = false
  let probeRound = 0
  const firstResult = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_origin",
    token,
    requireReservation: true,
    logPath,
    startedAt,
    deadlineAt,
    pid: 62001,
    pollIntervalMs: 10,
    log: () => {},
    sleep: confirmingSleep(host, token, async () => {
      secondResult = await runHandoffWorker({
        checkoutDir: host.checkoutDir,
        configDir: host.configDir,
        stateDir: host.stateDir,
        hostHomeDir: host.homeDir,
        triggerSessionId: "ses_origin",
        token,
        requireReservation: true,
        logPath,
        startedAt,
        deadlineAt,
        pid: 62002,
        log: () => {},
        probeService: async () => runningService([]),
        runApply: async () => {
          secondApplyCalled = true
          return { ok: true, activation: "service", pendingRestart: null, errors: [] }
        },
      })
      // Verify first worker's PID and claimed marker remain intact on disk!
      const afterDuplicate = readSyncHandoff(host.configDir)
      assert.equal(afterDuplicate?.pid, 62001)
      assert.equal(afterDuplicate?.claimed, true)
      assert.equal(afterDuplicate?.status, "waiting")
    }),
    probeService: async () => {
      probeRound += 1
      return probeRound === 1 ? runningService(["ses_origin"]) : runningService([])
    },
    runApply: async () => {
      firstApplyCalled = true
      return { ok: true, activation: "service", pendingRestart: null, errors: [] }
    },
  })

  assert.equal(secondResult?.status, "failed")
  assert.match(secondResult?.error ?? "", /already claimed by pid 62001/i)
  assert.equal(secondApplyCalled, false)
  assert.equal(firstApplyCalled, true)
  assert.equal(firstResult.status, "applied")
  assert.equal(readSyncHandoff(host.configDir)?.pid, 62001)
})

test("two-phase confirmation blocks applying while confirmed=false and startup cancellation reports cleanup/termination errors truthfully", async (t) => {
  const host = makeHost(t)
  writeManifest(host)

  // 1. Worker with confirmed: false NEVER enters applying even when service is idle,
  //    and exits cleanly without mutating live files when the unconfirmed reservation is released.
  const releasedToken = "tok_unconfirmed_release"
  const releasedLog = join(host.stateDir, `sync-handoff-${releasedToken}.log`)
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: releasedToken,
      claimed: false,
      confirmed: false,
      triggerSessionId: "ses_unconfirmed",
      logPath: releasedLog,
    }),
  )

  let probeCountWhenUnconfirmed = 0
  let applyCalledWhenUnconfirmed = false
  let confirmSleeps = 0
  const releasedWorker = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_unconfirmed",
    token: releasedToken,
    requireReservation: true,
    logPath: releasedLog,
    pid: 63001,
    pollIntervalMs: 10,
    log: () => {},
    sleep: async () => {
      confirmSleeps += 1
      const onDisk = readSyncHandoff(host.configDir)
      assert.equal(onDisk?.status, "waiting")
      assert.equal(onDisk?.claimed, true)
      assert.equal(onDisk?.confirmed, false)
      assert.equal(applyCalledWhenUnconfirmed, false)
      if (confirmSleeps >= 2) {
        // Simulate scheduler timing out and releasing its unconfirmed reservation.
        rmSync(syncHandoffPath(host.configDir), { force: true })
      }
    },
    probeService: async () => {
      probeCountWhenUnconfirmed += 1
      return runningService([])
    },
    runApply: async () => {
      applyCalledWhenUnconfirmed = true
      return { ok: true, activation: "service", pendingRestart: null, errors: [] }
    },
  })

  assert.equal(confirmSleeps, 2)
  assert.equal(probeCountWhenUnconfirmed, 0)
  assert.equal(applyCalledWhenUnconfirmed, false)
  assert.equal(releasedWorker.status, "failed")
  assert.match(releasedWorker.error ?? "", /ownership lost/i)
  assert.equal(readSyncHandoff(host.configDir), null)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)

  // 2. Worker with confirmed: false expires cleanly if confirmation grace elapses without scheduler confirmation.
  const graceToken = "tok_unconfirmed_grace"
  const graceLog = join(host.stateDir, `sync-handoff-${graceToken}.log`)
  const startMs = Date.parse("2026-01-01T00:00:00.000Z")
  let graceClock = startMs
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, {
      status: "waiting",
      pid: process.pid,
      token: graceToken,
      claimed: false,
      confirmed: false,
      triggerSessionId: "ses_grace",
      startedAt: new Date(startMs).toISOString(),
      deadlineAt: new Date(startMs + 60_000).toISOString(),
      logPath: graceLog,
    }),
  )
  let graceApplyCalled = false
  const graceExpired = await runHandoffWorker({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_grace",
    token: graceToken,
    requireReservation: true,
    logPath: graceLog,
    startedAt: new Date(startMs).toISOString(),
    deadlineAt: new Date(startMs + 60_000).toISOString(),
    startupTimeoutMs: 100,
    pollIntervalMs: 50,
    pid: 63002,
    now: () => graceClock,
    sleep: async (ms) => {
      graceClock += ms
    },
    log: () => {},
    probeService: async () => runningService([]),
    runApply: async () => {
      graceApplyCalled = true
      return { ok: true, activation: "service", pendingRestart: null, errors: [] }
    },
  })
  assert.equal(graceApplyCalled, false)
  assert.equal(graceExpired.status, "expired")
  assert.equal(graceExpired.confirmed, false)
  assert.match(graceExpired.error ?? "", /confirm/i)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)

  // 3. Startup cancellation truthfully reports termination AND reservation-cleanup failures (no false success claim).
  rmSync(syncHandoffPath(host.configDir), { force: true })
  const lockPath = join(host.configDir, ".sync-handoff.lock")
  const failedCancel = await scheduleDetachedHandoff({
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    stateDir: host.stateDir,
    hostHomeDir: host.homeDir,
    triggerSessionId: "ses_truthful_cancel",
    startupTimeoutMs: 40,
    spawnWorker: () => {
      // Simulate another live holder holding `.sync-handoff.lock` when cancellation tries to clear the reservation,
      // AND a child that refuses all kill signals.
      writeFileSync(
        lockPath,
        `${JSON.stringify({ pid: process.pid, lockId: "external-lock", createdAt: Date.now() })}\n`,
        "utf8",
      )
      return fakeChild(63099, undefined, { ignoreAllKills: true })
    },
  })
  rmSync(lockPath, { force: true })
  assert.equal(failedCancel.ok, false)
  assert.match(failedCancel.error, /failed to confirm worker termination/i)
  assert.match(failedCancel.error, /failed to clear reservation/i)
  assert.doesNotMatch(failedCancel.error, /terminated worker and cleared reservation/i)
})

test("uninstallMachine holds handoff lock to block concurrent scheduling, and removeSyncHandoff coordinates atomically under lock", async (t) => {
  const host = makeHost(t)
  writeManifest(host)
  const applied = await applyMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    hostHomeDir: host.homeDir,
    binDir: host.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(applied.ok, true, applied.errors.join("; "))

  // 1. While `.sync-handoff.lock` is held, standalone removeSyncHandoff MUST refuse fail-closed
  //    without unlinking sync-handoff.json; once lock is released (or with the active handle), it succeeds!
  writeSyncHandoff(
    host.configDir,
    sampleHandoff(host, { status: "expired", finishedAt: new Date().toISOString() }),
  )
  const blockedRemoval = withHandoffLock(host.configDir, { retryMs: 0 }, () =>
    removeSyncHandoff(host.configDir, { lockRetryMs: 0 }),
  )
  assert.equal(blockedRemoval.status, "refused")
  assert.match(blockedRemoval.detail, /handoff lock/i)
  assert.equal(existsSync(syncHandoffPath(host.configDir)), true)

  const allowedUnderHandle = withHandoffLock(host.configDir, { retryMs: 0 }, (lock) =>
    removeSyncHandoff(host.configDir, { lock }),
  )
  assert.equal(allowedUnderHandle.status, "removed")
  assert.equal(existsSync(syncHandoffPath(host.configDir)), false)

  // 2. While uninstallMachine is removing managed artifacts, a concurrent scheduleDetachedHandoff
  //    MUST fail closed due to `.sync-handoff.lock` contention and leave no sync-handoff.json behind!
  let concurrentSchedulePromise: ReturnType<typeof scheduleDetachedHandoff> | undefined
  let shimUninstallCallbackRan = false
  const uninstalled = uninstallMachine({
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
    deps: {
      uninstallCliShims: (opts) => {
        if (!shimUninstallCallbackRan) {
          shimUninstallCallbackRan = true
          // Synchronously kicks off scheduleDetachedHandoff while uninstallMachine holds `.sync-handoff.lock`.
          concurrentSchedulePromise = scheduleDetachedHandoff({
            checkoutDir: host.checkoutDir,
            configDir: host.configDir,
            stateDir: host.stateDir,
            hostHomeDir: host.homeDir,
            triggerSessionId: "ses_racer",
            startupTimeoutMs: 200,
          })
        }
        return {
          ok: true,
          binDir: opts.binDir,
          shims: opts.ids.map((id) => ({
            id,
            status: "removed" as const,
            paths: [],
            detail: `Removed ${id}`,
          })),
        }
      },
    },
  })
  assert.equal(shimUninstallCallbackRan, true)
  assert.equal(uninstalled.ok, true, uninstalled.errors.join("; "))
  assert.ok(concurrentSchedulePromise !== undefined)
  const concurrentSchedule = await concurrentSchedulePromise
  assert.equal(concurrentSchedule.ok, false)
  assert.match(concurrentSchedule.error, /already being scheduled|holds .*sync-handoff\.lock/i)
  assert.equal(existsSync(syncHandoffPath(host.configDir)), false)
  // Lockfile must be cleaned up after uninstall finishes.
  assert.equal(existsSync(join(host.configDir, ".sync-handoff.lock")), false)
})

test("Step 6e pre-swap policy re-check blocks opencode.jsonc swap if a denied session appears after Step 4e", async (t) => {
  // Case A: Steps 6b-6d mutated artifacts (shims installed) before Step 6e refuses ->
  //         opencode.jsonc is NOT swapped, AGENTS.md is untouched, and partial sync-state.json records the shims.
  const hostMutated = makeHost(t, "sync-preswap-mutated-")
  writeManifest(hostMutated)
  const liveConfigPathA = join(hostMutated.configDir, "opencode.jsonc")
  const liveAgentsPathA = join(hostMutated.configDir, "AGENTS.md")
  const originalLiveConfig = '{ "model": "builtin-demo/chat" }\n'
  const originalAgents = "original agents content\n"
  writeFileSync(liveConfigPathA, originalLiveConfig, "utf8")
  writeFileSync(liveAgentsPathA, originalAgents, "utf8")

  let probeCallsA = 0
  const resultA = await applyMachine({
    site,
    checkoutDir: hostMutated.checkoutDir,
    configDir: hostMutated.configDir,
    hostHomeDir: hostMutated.homeDir,
    binDir: hostMutated.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => {
        probeCallsA += 1
        // Calls 1 (Step 4d) and 2 (Step 4e) see idle; Call 3 (Step 6e right before swap) sees denied session!
        if (probeCallsA <= 2) return runningService([], [])
        return runningService(["ses_preswap"], [{ sessionID: "ses_preswap", providerID: "builtin-demo", modelID: "chat" }])
      },
    },
  })
  assert.equal(probeCallsA, 3)
  assert.equal(resultA.ok, false)
  assert.equal(resultA.exitCode, EXIT_ERROR)
  assert.equal(readFileSync(liveConfigPathA, "utf8"), originalLiveConfig)
  assert.equal(readFileSync(liveAgentsPathA, "utf8"), originalAgents)
  assert.match(resultA.errors.join("\n"), /was left unchanged/i)
  assert.match(resultA.errors.join("\n"), /Earlier managed artifacts.*already reconciled/i)
  const partialStateA = readSyncState(hostMutated.configDir)
  assert.ok(partialStateA !== null, "partial sync-state.json must track shims mutated in Step 6b")
  assert.ok(partialStateA.managedArtifacts.some((a) => a.kind === "cli-shim"))
  assert.equal(partialStateA.managedArtifacts.some((a) => a.kind === "opencode-config"), false)

  // Case B: Steps 6b-6d did NOT mutate any artifacts (shims already up to date) before Step 6e refuses ->
  //         opencode.jsonc is NOT swapped, sync-state.json is NOT written, and error notes earlier artifacts were not modified.
  const hostClean = makeHost(t, "sync-preswap-clean-")
  writeManifest(hostClean)
  // First install shims cleanly via an offline apply, then remove sync-state & replace opencode.jsonc with old unmanaged config
  // so shims are already up-to-date (no Step 6b-6d mutations) while policyGateNeeded is true!
  const seed = await applyMachine({
    site,
    checkoutDir: hostClean.checkoutDir,
    configDir: hostClean.configDir,
    hostHomeDir: hostClean.homeDir,
    binDir: hostClean.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => ({ state: "not-running", reason: "offline" }),
    },
  })
  assert.equal(seed.ok, true, seed.errors.join("; "))
  const liveConfigPathB = join(hostClean.configDir, "opencode.jsonc")
  writeFileSync(liveConfigPathB, originalLiveConfig, "utf8")
  rmSync(join(hostClean.configDir, "sync-state.json"), { force: true })

  let probeCallsB = 0
  const resultB = await applyMachine({
    site,
    checkoutDir: hostClean.checkoutDir,
    configDir: hostClean.configDir,
    hostHomeDir: hostClean.homeDir,
    binDir: hostClean.binDir,
    probes,
    noGit: true,
    skipModelCheck: true,
    deps: {
      detectOpencodeVersion: () => "2.7.0",
      probeService: async () => {
        probeCallsB += 1
        if (probeCallsB <= 2) return runningService([], [])
        return runningService(["ses_preswap_b"], [{ sessionID: "ses_preswap_b", providerID: "builtin-demo", modelID: "chat" }])
      },
    },
  })
  assert.equal(probeCallsB, 3)
  assert.equal(resultB.ok, false)
  assert.equal(resultB.exitCode, EXIT_ERROR)
  assert.equal(readFileSync(liveConfigPathB, "utf8"), originalLiveConfig)
  assert.equal(readSyncState(hostClean.configDir), null, "must NOT write sync-state.json when Steps 6b-6d made zero mutations")
  assert.match(resultB.errors.join("\n"), /was left unchanged/i)
  assert.match(resultB.errors.join("\n"), /Earlier managed artifacts were not modified/i)
})

test("reservation validation rejects confirmed-but-unclaimed records and requiredActivation absent from disk", async (t) => {
  const host = makeHost(t)
  const token = "tok_inconsistent"
  const logPath = join(host.stateDir, `sync-handoff-${token}.log`)
  const reservation = sampleHandoff(host, {
    pid: process.pid,
    token,
    claimed: false,
    confirmed: false,
    logPath,
  })
  const inconsistent = { ...reservation, confirmed: true }
  let applyCalls = 0
  let probeCalls = 0
  const runWorker = (overrides: Partial<Parameters<typeof runHandoffWorker>[0]> = {}) =>
    runHandoffWorker({
      checkoutDir: host.checkoutDir,
      configDir: host.configDir,
      stateDir: host.stateDir,
      hostHomeDir: host.homeDir,
      triggerSessionId: "ses_caller",
      token,
      requireReservation: true,
      logPath,
      pid: 64001,
      sleep: confirmingSleep(host, token),
      log: () => {},
      probeService: async () => {
        probeCalls += 1
        return runningService([])
      },
      runApply: async () => {
        applyCalls += 1
        return { ok: true, activation: "service", pendingRestart: null, errors: [] }
      },
      ...overrides,
    })

  assert.throws(() => validateSyncHandoff(inconsistent), /an unclaimed reservation cannot be confirmed/)
  assert.throws(() => writeSyncHandoff(host.configDir, inconsistent), /an unclaimed reservation cannot be confirmed/)

  const handoffPath = syncHandoffPath(host.configDir)
  const { confirmed: _confirmed, ...withoutConfirmed } = reservation
  const badReservations: readonly { readonly record: unknown; readonly error: RegExp }[] = [
    { record: inconsistent, error: /an unclaimed reservation cannot be confirmed/ },
    { record: withoutConfirmed, error: /must be explicitly unconfirmed/ },
  ]
  for (const { record, error } of badReservations) {
    const raw = `${JSON.stringify(record)}\n`
    writeFileSync(handoffPath, raw, "utf8")
    const rejected = await runWorker()
    assert.equal(rejected.status, "failed")
    assert.match(rejected.error ?? "", error)
    assert.equal(readFileSync(handoffPath, "utf8"), raw)
  }

  writeSyncHandoff(host.configDir, reservation)
  const mismatched = await runWorker({
    requiredActivation: { service: true, desktop: false, reasons: ["not in reservation"] },
  })
  assert.equal(mismatched.status, "failed")
  assert.match(mismatched.error ?? "", /requiredActivation does not match/)
  assert.deepEqual(readSyncHandoff(host.configDir), reservation)
  assert.equal(probeCalls, 0)
  assert.equal(applyCalls, 0)
})

test("stale handoff lock reclamation is exclusive and never unlinks the winner's live lock", async (t) => {
  const host = makeHost(t)
  const lockPath = join(host.configDir, ".sync-handoff.lock")
  const reclaimPath = join(host.configDir, ".sync-handoff.reclaim.lock")
  const deadPid = 2_147_483_646
  const checkPid = (pid: number) => pid !== deadPid
  const lockText = (pid: number, lockId: string, createdAt = Date.now()) =>
    `${JSON.stringify({ pid, lockId, createdAt })}\n`
  const lockIdOf = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { lockId: string }).lockId
  const attempt = () => withHandoffLock(host.configDir, { checkPid, retryMs: 0 }, () => {})

  // 1. A competitor interleaved inside the winner's reclaim section cannot touch either lock.
  writeFileSync(lockPath, lockText(deadPid, "dead-1"), "utf8")
  let deadChecks = 0
  let interleaved = false
  withHandoffLock(
    host.configDir,
    {
      retryMs: 0,
      checkPid: (pid) => {
        if (pid === deadPid && ++deadChecks === 2) {
          interleaved = true
          assert.throws(attempt, /reclaim\.lock while reclaiming/)
          assert.equal(lockIdOf(lockPath), "dead-1")
        }
        return checkPid(pid)
      },
    },
    (lock) => {
      assert.equal(existsSync(reclaimPath), false)
      assert.throws(attempt, /holds .*sync-handoff\.lock/)
      assert.equal(lockIdOf(lockPath), lock.lockId)
    },
  )
  assert.equal(interleaved, true)
  assert.equal(existsSync(lockPath), false)

  // 2. A caller whose dead-lock observation is outdated leaves the new live lock in place.
  writeFileSync(lockPath, lockText(deadPid, "dead-2"), "utf8")
  assert.throws(
    () =>
      withHandoffLock(
        host.configDir,
        {
          retryMs: 0,
          checkPid: (pid) => {
            if (pid === deadPid) writeFileSync(lockPath, lockText(process.pid, "live-winner"), "utf8")
            return checkPid(pid)
          },
        },
        () => assert.fail("must not enter while the winner holds the lock"),
      ),
    /holds .*sync-handoff\.lock/,
  )
  assert.equal(lockIdOf(lockPath), "live-winner")
  assert.equal(existsSync(reclaimPath), false)

  // 3. A recent dead reclaim lock is respected; an aged one is removed.
  writeFileSync(lockPath, lockText(deadPid, "dead-3"), "utf8")
  writeFileSync(reclaimPath, lockText(deadPid, "reclaim-recent"), "utf8")
  assert.throws(attempt, /reclaim\.lock while reclaiming/)
  assert.equal(lockIdOf(reclaimPath), "reclaim-recent")
  writeFileSync(reclaimPath, lockText(deadPid, "reclaim-aged", Date.now() - 60_000), "utf8")
  attempt()
  assert.equal(existsSync(lockPath), false)
  assert.equal(existsSync(reclaimPath), false)

  // 4. Separate processes race on a dead lock: each holder leaves another dead lock behind,
  //    so every acquisition goes through reclamation.
  const workerPath = join(host.root, "race-worker.mjs")
  const markerPath = join(host.root, "critical-section")
  const iterations = 15
  writeFileSync(
    workerPath,
    `import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { withHandoffLock } from ${JSON.stringify(new URL("./handoff.ts", import.meta.url).href)}
const [configDir, lockPath, markerPath] = process.argv.slice(2)
const deadPid = ${deadPid}
for (let i = 0; i < ${iterations}; i += 1) {
  withHandoffLock(configDir, { checkPid: (pid) => pid !== deadPid, retryMs: 30_000 }, (lock) => {
    closeSync(openSync(markerPath, "wx"))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2)
    if (JSON.parse(readFileSync(lockPath, "utf8")).lockId !== lock.lockId) throw new Error("live lock was replaced")
    unlinkSync(markerPath)
    const next = lockPath + "." + process.pid
    writeFileSync(next, JSON.stringify({ pid: deadPid, lockId: "dead-" + process.pid + "-" + i, createdAt: Date.now() }))
    renameSync(next, lockPath)
  })
}
`,
    "utf8",
  )
  const seedPath = `${lockPath}.seed`
  writeFileSync(seedPath, lockText(deadPid, "dead-seed"), "utf8")
  renameSync(seedPath, lockPath)
  const results = await Promise.all(
    Array.from(
      { length: 4 },
      () =>
        new Promise<{ code: number | null; stderr: string }>((resolveResult, reject) => {
          const child = spawn(process.execPath, [workerPath, host.configDir, lockPath, markerPath], {
            stdio: ["ignore", "ignore", "pipe"],
          })
          t.after(() => child.kill())
          let stderr = ""
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk)
          })
          child.on("error", reject)
          child.on("close", (code) => resolveResult({ code, stderr }))
        }),
    ),
  )
  for (const result of results) assert.equal(result.code, 0, result.stderr)
  assert.equal(existsSync(markerPath), false)
  assert.equal(existsSync(reclaimPath), false)
})
