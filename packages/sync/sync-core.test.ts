import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import test, { type TestContext } from "node:test"
import { createHash } from "node:crypto"
import { defaultOverrideTarget, installContextGauge } from "@opencode-kit/context-gauge/installer"
import { parseCompatManifest, type HostInfo } from "@opencode-kit/core/compat"
import { PLUGIN_PATHS, prefixPluginPaths } from "@opencode-kit/core/plugin-paths"
import { applyMachine } from "./apply.ts"
import { runCheck } from "./check.ts"
import { runDoctor } from "./doctor.ts"
import { compileMachineConfig, createPackRegistry, definePack, parseOptions, PLATFORMS, SURFACES, validateMachineManifest, type CompileProbes } from "./engine/index.ts"
import { initMachine } from "./init.ts"
import { checkNativeHelpers } from "./native-helpers.ts"
import { createHostProbes, detectSurface, hasNonEmptySecretFile, isExecutableFile, listPresentSecrets, probeLiveService, readOpencodeLogTail, redactDiagnosticText, resolveOnPath } from "./probes.ts"
import { genericSite, type SyncSite } from "./site.ts"
import { checkSkills, hashDirectory, MANAGED_SKILL_MARKER, syncSkills, uninstallSkills } from "./skills.ts"
import { assertPathOutsideSecrets, assertSafeBackupDir, atomicWriteFile, createPrivateBackup, emptySyncState, machineManifestPath, readSafeTextFile, readSyncState, sha256File, sha256SafeFile, sha256Text, syncStatePath, SyncStateSchemaVersionError, validateSyncState, writeSyncState, type SyncState } from "./state.ts"
import { uninstallMachine } from "./uninstall.ts"

function temporary(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "sync-core-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function put(path: string, content: string, mode = 0o600): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content, { mode })
  return path
}
const posixOnly = { skip: process.platform === "win32" ? "POSIX file modes" : false }

// ---- state ----

test("sync state survives a round trip and is absent before the first sync", t => {
  const dir = join(temporary(t), "opencode")
  assert.equal(readSyncState(dir), null)
  const state: SyncState = {
    ...emptySyncState(), appliedCommit: "abc123", knownPacks: ["page"],
    hashes: { ...emptySyncState().hashes, lockfile: sha256Text("lock"), shims: { "pdf-text": sha256Text("shim") } },
    pendingRestart: { level: "service", reason: "plugins changed", command: "opencode service restart", busySessions: ["ses_1"] },
    managedArtifacts: [{ kind: "cli-shim", path: "/bin/x", id: "pdf-text", sha256: sha256Text("shim") }],
  }
  assert.equal(writeSyncState(dir, state), syncStatePath(dir))
  assert.deepEqual(readSyncState(dir), state)
  const both: SyncState = { ...state, pendingRestart: { ...state.pendingRestart!, level: "service+desktop" } }
  writeSyncState(dir, both)
  assert.deepEqual(readSyncState(dir), both)
})

test("sync state from another schema has its own error", t => {
  const dir = temporary(t)
  put(syncStatePath(dir), JSON.stringify({ schemaVersion: 2, anything: true }))
  assert.throws(() => readSyncState(dir), error => error instanceof SyncStateSchemaVersionError && error.foundVersion === 2 && error.expectedVersion === 1)
  for (const schemaVersion of ["2", null]) {
    assert.throws(() => validateSyncState({ ...emptySyncState(), schemaVersion }), error => error instanceof Error && !(error instanceof SyncStateSchemaVersionError))
  }
})

test("malformed sync state is refused", t => {
  const dir = temporary(t)
  const refuses = (change: (draft: any) => void, expected: RegExp) => {
    const draft = structuredClone(emptySyncState())
    change(draft)
    assert.throws(() => validateSyncState(draft), expected)
  }
  refuses(draft => { draft.schemaVersion = 2 }, /schemaVersion must be 1, not 2/)
  refuses(draft => { delete draft.hashes }, /missing hashes/)
  refuses(draft => { draft.extra = 1 }, /unknown fields: extra/)
  refuses(draft => { draft.hashes.helpers = { a: 1 } }, /hashes\.helpers\.a/)
  refuses(draft => { draft.managedArtifacts = [{ kind: "database", path: "/x" }] }, /managedArtifacts\[0\]\.kind/)
  refuses(draft => { draft.pendingRestart = { level: "none", reason: "r", command: "c", busySessions: [] } }, /pendingRestart\.level/)
  for (const bad of [null, [], "x"]) assert.throws(() => validateSyncState(bad), /must be an object/)
  put(syncStatePath(dir), "{")
  assert.throws(() => readSyncState(dir), /not valid JSON/)
  put(syncStatePath(dir), "sk-secret")
  assert.throws(() => readSyncState(dir), error => error instanceof Error && !error.message.includes("sk-"))
})

test("atomic writes create folders, keep modes, replace symlinks and clean up", posixOnly, t => {
  const root = temporary(t)
  const file = join(root, "a", "b.json")
  atomicWriteFile(file, "one")
  assert.equal(statSync(file).mode & 0o777, 0o600)
  chmodSync(file, 0o644)
  atomicWriteFile(file, "two")
  assert.equal(statSync(file).mode & 0o777, 0o644)
  assert.equal(readFileSync(file, "utf8"), "two")
  assert.deepEqual(readdirSync(dirname(file)), ["b.json"])

  atomicWriteFile(file, "two", { mode: 0o600 })
  assert.equal(statSync(file).mode & 0o777, 0o600)

  const link = join(root, "link.json")
  symlinkSync(file, link)
  atomicWriteFile(link, "three")
  assert.equal(readFileSync(file, "utf8"), "two")

  mkdirSync(join(root, "folder", "child"), { recursive: true })
  assert.throws(() => atomicWriteFile(join(root, "folder"), "x"))
  assert.deepEqual(readdirSync(root).filter(name => name.endsWith(".tmp")), [])
})

test("backups are private and never replace an earlier one", posixOnly, t => {
  const config = join(temporary(t), "it's config")
  const backups = join(config, "backups", "pre-cutover")
  const file = put(join(config, "opencode.jsonc"), "one", 0o644)
  const dry = createPrivateBackup(file, backups, "opencode.jsonc", { configDir: config, dryRun: true })
  assert.equal(existsSync(join(config, "backups")), false)
  const first = createPrivateBackup(file, backups, "opencode.jsonc", { configDir: config })
  assert.deepEqual(first, dry)
  assert.deepEqual([first.backup, first.wasSymlink], [join(backups, "opencode.jsonc.bak"), false])
  assert.equal(statSync(backups).mode & 0o777, 0o700)
  writeFileSync(file, "two")
  const second = createPrivateBackup(file, backups, "opencode.jsonc", { configDir: config })
  assert.equal(second.backup, join(backups, "opencode.jsonc.bak.1"))
  assert.deepEqual([first, second].map(item => readFileSync(item.backup, "utf8")), ["one", "two"])
  for (const { backup } of [first, second]) assert.equal(statSync(backup).mode & 0o777, 0o600)
  execFileSync("/bin/sh", ["-c", first.rollbackCommand], { env: { PATH: "/bin:/usr/bin" } })
  assert.equal(readFileSync(file, "utf8"), "one")
  assert.throws(() => createPrivateBackup(config, backups, "folder", { configDir: config }), /neither a regular file/)
  assert.throws(() => createPrivateBackup(file, backups, "../escape", { configDir: config }), /Invalid backup name/)
})

test("a backup takes the next unused name and tightens a loose folder", posixOnly, t => {
  const config = temporary(t)
  const backups = join(config, "backups")
  const file = put(join(config, "a.json"), "new", 0o644)
  const earlier = put(join(backups, "a.json.bak"), "earlier")
  // Exclusive creation also refuses to write through a link that leads nowhere.
  symlinkSync("elsewhere", join(backups, "a.json.bak.1"))
  chmodSync(backups, 0o755)
  const dry = createPrivateBackup(file, backups, "a.json", { configDir: config, dryRun: true })
  assert.equal(dry.backup, join(backups, "a.json.bak.2"))
  assert.equal(existsSync(dry.backup), false)
  assertSafeBackupDir(backups, config, { dryRun: true })
  assert.equal(statSync(backups).mode & 0o777, 0o755)

  assert.deepEqual(createPrivateBackup(file, backups, "a.json", { configDir: config }), dry)
  assert.equal(statSync(backups).mode & 0o777, 0o700)
  assert.equal(statSync(dry.backup).mode & 0o777, 0o600)
  assert.deepEqual([earlier, dry.backup].map(path => readFileSync(path, "utf8")), ["earlier", "new"])
  assert.equal(existsSync(join(backups, "elsewhere")), false)
})

test("a symlink is backed up as a link, without opening its target", posixOnly, t => {
  const config = temporary(t)
  const backups = join(config, "backups")
  // Unreadable, so any attempt to open it would fail.
  const secret = put(join(config, "secrets", "key"), "secret-value")
  chmodSync(secret, 0o000)
  const link = join(config, "opencode.jsonc")
  symlinkSync("secrets/key", link)
  const record = createPrivateBackup(link, backups, "opencode.jsonc", { configDir: config })
  assert.deepEqual([record.backup, record.wasSymlink, record.symlinkTarget], [join(backups, "opencode.jsonc.symlink.json"), true, "secrets/key"])
  assert.deepEqual(JSON.parse(readFileSync(record.backup, "utf8")), { original: link, target: "secrets/key", resolvedTarget: secret })
  assert.equal(statSync(record.backup).mode & 0o777, 0o600)
  assert.equal(createPrivateBackup(link, backups, "opencode.jsonc", { configDir: config }).backup, join(backups, "opencode.jsonc.symlink.json.1"))
  rmSync(link)
  put(link, "replacement")
  execFileSync("/bin/sh", ["-c", record.rollbackCommand], { env: { PATH: "/bin:/usr/bin" } })
  assert.equal(readlinkSync(link), "secrets/key")
})

test("a backup folder reached through a symlink is refused", posixOnly, t => {
  const root = temporary(t)
  const config = join(root, "config")
  const elsewhere = join(root, "elsewhere")
  mkdirSync(elsewhere)
  const file = put(join(config, "a.json"), "x")
  symlinkSync(elsewhere, join(config, "backups"))
  for (const dryRun of [true, false]) {
    assert.throws(() => createPrivateBackup(file, join(config, "backups"), "a.json", { dryRun }), /symbolic link/)
    assert.throws(() => createPrivateBackup(file, join(config, "backups", "pre-cutover"), "a.json", { configDir: config, dryRun }), /symbolic link/)
  }
  assert.deepEqual(readdirSync(elsewhere), [])
  assert.throws(() => assertSafeBackupDir(file, config), /not a folder/)
  assert.throws(() => assertSafeBackupDir(elsewhere, config), /outside/)
})

test("file hashes are null only for a missing file", t => {
  const root = temporary(t)
  assert.equal(sha256File(join(root, "none")), null)
  assert.equal(sha256File(put(join(root, "file"), "text")), sha256Text("text"))
  assert.throws(() => sha256File(root))
})

test("files in secrets are refused before they are opened, however they are reached", posixOnly, t => {
  const root = temporary(t)
  const config = join(root, "config")
  // Unreadable, so opening it would fail with a different error.
  const secret = put(join(config, "secrets", "key"), "secret-value")
  chmodSync(secret, 0o000)
  const link = (name: string, target: string) => { symlinkSync(target, join(config, name)); return join(config, name) }
  const outside = put(join(root, "outside"), "text")
  symlinkSync(outside, join(config, "secrets", "leads-out"))
  const folder = link("folder", "secrets")
  const direct = link("direct", "secrets/key")
  const refused = [
    secret, join(config, "secrets"), join(config, "x", "..", "secrets", "key"), direct, link("absolute", secret), link("chain", "direct"), join(folder, "key"),
    link("dangling", "secrets/none"), link("through", "secrets/leads-out"), link("through-folder", "folder/leads-out"),
  ]
  for (const path of refused) {
    for (const read of [assertPathOutsideSecrets, readSafeTextFile, sha256SafeFile]) assert.throws(() => read(path, config), /^Error: Refusing to read path inside secrets directory$/, path)
  }
  assert.throws(() => createPrivateBackup(join(folder, "key"), join(config, "backups"), "key", { configDir: config }), /secrets directory/)
  symlinkSync("secrets/key", syncStatePath(config))
  assert.throws(() => readSyncState(config), /secrets directory/)

  // The secrets folder can itself be a link.
  const other = join(root, "other")
  mkdirSync(other)
  symlinkSync(join(config, "secrets"), join(other, "secrets"))
  assert.throws(() => readSafeTextFile(secret, other), /secrets directory/)

  const allowed = link("allowed", outside)
  for (const path of [outside, allowed, put(join(config, "secrets-notes"), "text")]) {
    assert.equal(readSafeTextFile(path, config), "text")
    assert.equal(sha256SafeFile(path, config), sha256Text("text"))
  }
  assert.equal(sha256SafeFile(join(config, "none"), config), null)
  assert.throws(() => readSafeTextFile(join(config, "none"), config), { code: "ENOENT" })
  for (const read of [readSafeTextFile, sha256SafeFile]) assert.throws(() => read(root, config), /not a regular file/)
})

// ---- probes ----

test("programs are found on PATH by the platform's rules", posixOnly, t => {
  const root = temporary(t)
  const [first, second] = [join(root, "first"), join(root, "second")]
  put(join(first, "tool"), "", 0o644)
  put(join(second, "tool"), "", 0o755)
  mkdirSync(join(first, "folder"))
  const env = { PATH: `relative:${first}:${second}` }
  assert.equal(resolveOnPath("tool", { platform: "linux", env }), join(second, "tool"))
  assert.equal(resolveOnPath("folder", { platform: "linux", env }), undefined)
  assert.equal(resolveOnPath("../second/tool", { platform: "linux", env }), undefined)
  assert.equal(resolveOnPath("tool", { platform: "linux", env: {} }), undefined)
  assert.equal(resolveOnPath("tool", { platform: "linux", env: {}, pathDirs: [second] }), join(second, "tool"))
  assert.equal(isExecutableFile(join(root, "none")), false)
  // Windows rules require launchable extensions (.exe, .com, .cmd, .bat) regardless of POSIX +x bits.
  assert.equal(isExecutableFile(join(first, "tool"), "win32"), false)
  put(join(first, "tool.exe"), "", 0o644)
  put(join(first, "tool.cmd"), "", 0o644)
  put(join(first, "tool.txt"), "", 0o755)
  assert.equal(isExecutableFile(join(first, "tool.exe"), "win32"), true)
  assert.equal(isExecutableFile(join(first, "tool.cmd"), "win32"), true)
  assert.equal(isExecutableFile(join(first, "tool.txt"), "win32"), false)
  const probes = createHostProbes({ platform: "linux", env })
  assert.equal(probes.resolveBinary("tool"), join(second, "tool"))
  assert.equal(probes.hasBinary(join(first, "tool")), false)
})

test("secrets are checked by size alone", posixOnly, t => {
  const config = temporary(t)
  // Unreadable, so any attempt to open it would fail.
  const locked = put(join(config, "secrets", "locked"), "value")
  chmodSync(locked, 0o000)
  put(join(config, "secrets", "empty"), "")
  put(join(config, "secrets", ".DS_Store"), "x")
  mkdirSync(join(config, "secrets", "folder"))
  assert.equal(hasNonEmptySecretFile(locked), true)
  assert.deepEqual(listPresentSecrets(config), ["locked"])
  assert.deepEqual(listPresentSecrets(join(config, "none")), [])
})

test("the surface follows the installed app or graphical session", () => {
  const surface = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv, app = false) => detectSurface({ platform, env, appExists: () => app })
  assert.equal(surface("darwin", {}, true), "desktop")
  assert.equal(surface("darwin", {}), "headless")
  assert.equal(surface("win32", { LocalAppData: "C:\\Local" }, true), "desktop")
  assert.equal(
    detectSurface({
      platform: "win32",
      env: { LocalAppData: "C:\\Local" },
      appExists: candidate => candidate === "C:\\Local\\Programs\\@opencode-aidesktop\\opencode-desktop.exe",
    }),
    "desktop",
  )
  assert.equal(
    detectSurface({
      platform: "win32",
      env: { LocalAppData: "C:\\Local" },
      appExists: candidate => candidate === "C:\\Local\\Programs\\@opencode-aidesktop\\OpenCode.exe",
    }),
    "desktop",
  )
  assert.equal(surface("win32", {}, true), "headless")
  assert.equal(surface("linux", { DISPLAY: ":0" }), "desktop")
  assert.equal(surface("linux", { DISPLAY: ":0", SSH_CONNECTION: "x" }), "headless")
})

test("the live service is asked directly and anything unclear is unreachable", async t => {
  const stateDir = temporary(t)
  const registration = { id: "x", version: "2.7.0", url: "http://127.0.0.1:4096", pid: 42, password: "hunter2" }
  const calls: { url: string; headers: Record<string, string> }[] = []
  const answers: Record<string, () => Response> = {
    "/api/session/active": () => Response.json({ data: { ses_b: { type: "running" }, ses_a: true, ses_idle: null, ses_stopped: { type: "idle" } } }),
    "/api/plugin": () => Response.json({ data: [{ id: "one" }] }),
  }
  const probe = (extra = {}) => probeLiveService({
    stateDir, checkoutDir: "/srv/config", isPidAlive: () => true, ...extra,
    fetchImpl: (async (url: URL, init: any) => { calls.push({ url: url.href, headers: init.headers }); return answers[url.pathname]() }) as unknown as typeof fetch,
  })
  assert.equal((await probe()).state, "not-running")
  const file = join(stateDir, "service.json")
  put(file, JSON.stringify(registration))
  assert.deepEqual(await probe({ includePlugins: true }), { state: "running", url: registration.url, pid: 42, version: "2.7.0", busySessions: ["ses_a", "ses_b"], plugins: [{ id: "one" }] })
  assert.equal(calls[0].headers.authorization, `Basic ${Buffer.from("opencode:hunter2").toString("base64")}`)
  assert.equal(calls[0].headers["x-opencode-directory"], "/srv/config")
  assert.equal((await probe({ isPidAlive: () => false })).state, "not-running")

  answers["/api/plugin"] = () => new Response("no", { status: 500 })
  const partial = await probe({ includePlugins: true })
  assert.ok(partial.state === "running" && partial.plugins === null && partial.pluginsError?.includes("500"))
  for (const answer of [
    () => new Response("no", { status: 401 }),
    () => Response.json({}),
    () => Response.json({ data: { ses_bad: {} } }),
    () => Response.json({ data: { ses_bad: { type: "unknown" } } }),
    () => { throw new Error("refused") },
  ]) {
    answers["/api/session/active"] = answer
    assert.equal((await probe()).state, "unreachable")
  }

  const sent = calls.length
  for (const bad of [{ ...registration, url: "http://example.com:4096" }, { ...registration, pid: "42" }, { ...registration, password: "" }]) {
    put(file, JSON.stringify(bad))
    assert.equal((await probe()).state, "unreachable")
  }
  put(file, "{\"password\":\"hunter2\"")
  const broken = await probe()
  assert.ok(broken.state === "unreachable" && !broken.reason.includes("hunter2"))
  assert.equal(calls.length, sent, "nothing is sent to an invalid address")
})

test("only problems since the last service start are reported", t => {
  const data = temporary(t)
  assert.equal(readOpencodeLogTail(data).exists, false)
  const boot = `level=INFO run=b message="cli starting" args="[\\"serve\\",\\"--service\\"]" role=cli`
  const log = join(data, "log", "opencode.log")
  put(log, [
    `level=ERROR run=a message="old"`, boot,
    `level=INFO run=b message="Sent HTTP response" http.url=/server/listening`,
    `level=INFO run=c message="cli starting" args="[\\"api\\",\\"get\\"]" role=cli`,
    `level=WARN run=b message="plugin page failed to start"`, `level=ERROR run=b message="new"`, "",
  ].join("\n"))
  const result = readOpencodeLogTail(data)
  assert.equal(result.bootLine, boot)
  assert.deepEqual(result.errorLines.map(line => /message="([^"]+)"/.exec(line)![1]), ["plugin page failed to start", "new"])
  assert.equal(readOpencodeLogTail(data, { maxErrors: 1 }).errorLines.length, 1)
  const tail = readOpencodeLogTail(data, { maxBytes: 60 })
  assert.deepEqual([tail.bootLine, tail.linesScanned], [null, 1])
})

test("credentials are removed from diagnostic text", () => {
  const secret = "Zq9".repeat(10)
  const hidden = [
    `Authorization: Bearer ${secret}`, `authorization=Basic ${secret}==`, `"Authorization":"Bearer ${secret}"`, `sent Bearer ${secret}`,
    ...["sk-", "sk-ant-", "sk-or-v1-", "AIza", "ghp_", "sbp_", "lin_api_"].map(prefix => `key ${prefix}${secret} rejected`),
    `GET https://host/x?api_key=${secret}&page=2`, `?access_token=${secret}`, `http://user:${secret}@host/`,
    ...["apiKey", "token", "password", "secret", "userKey", "appToken"].map(name => `{"${name}": "${secret}"}`),
    `message="{\\"token\\":\\"${secret}\\",\\"page\\":2}"`, `{"password":"a\\"${secret}"}`, `password="two words ${secret}"`,
  ]
  for (const text of hidden) {
    const result = redactDiagnosticText(text)
    assert.ok(result.includes("[REDACTED]") && !result.includes(secret), result)
    assert.equal(redactDiagnosticText(result), result)
  }
  assert.equal(redactDiagnosticText("GET /x?token=abc&page=2"), "GET /x?token=[REDACTED]&page=2")
  assert.equal(redactDiagnosticText('{"token":"abc","page":2}'), '{"token":"[REDACTED]","page":2}')
  for (const text of ["plugin task-worktree-something-long failed to load", "Unexpected token } in JSON", "at http://127.0.0.1:4096/api"]) assert.equal(redactDiagnosticText(text), text)
})

test("reported log lines hold no credentials, even at the cut", t => {
  const data = temporary(t)
  const secret = "Zq9".repeat(20)
  put(join(data, "log", "opencode.log"), [
    `level=INFO message="server listening" password=${secret}`, `level=ERROR message="refused" header="Authorization: Bearer ${secret}"`,
    `level=ERROR message="${"x".repeat(565)} sk-${secret}"`,
  ].join("\n"))
  const result = readOpencodeLogTail(data)
  assert.equal(result.errorLines.length, 2)
  assert.ok(result.bootLine!.includes("[REDACTED]"))
  assert.doesNotMatch(JSON.stringify(result), /Zq9/)
})

// ---- toolkitDir (standalone vs split-toolkit) ----

test("sync, init, doctor, check, skills, native-helpers, and uninstall work in both standalone and split-toolkit layouts", async t => {
  const platform = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux"
  const arch = process.arch === "x64" ? "x64" : "arm64"
  const probes: CompileProbes = { hasBinary: () => false, resolveBinary: () => undefined, hasSecret: () => false }

  const publicCompat = parseCompatManifest(JSON.stringify({
    schemaVersion: 1,
    pinnedVersion: "2.7.0",
    effectAbi: "4.1.0",
    supportedHostRange: ">=2.7.0 <2.8.0",
    guiContract: "1.23",
    compactionCapsVersion: "2.7.0",
    overrides: { "context-gauge": { pinnedVersion: "2.7.0", guiContract: "1.23" } },
    packages: { "@opencode/plugin": "2.7.0", "@opencode/schema": "2.7.0", effect: "4.1.0" },
  }))

  const runLifecycle = async (mode: "standalone" | "split") => {
    const root = realpathSync(temporary(t))
    const homeDir = join(root, "home")
    const configDir = join(homeDir, ".config", "opencode")
    const binDir = join(homeDir, ".local", "bin")
    const checkoutDir = join(root, "checkout")
    const toolkitDir = mode === "split" ? join(checkoutDir, ".toolkit") : checkoutDir

    // Public assets live in toolkitDir.
    put(join(toolkitDir, "rules", "core", "01-base.md"), "---\nscope: all\n---\n\nToolkit core rule.\n")
    put(join(toolkitDir, "skills", "demo-skill", "SKILL.md"), "# Demo Skill\n")
    put(join(toolkitDir, "packages", "context-gauge", "gui", "plugin.toml"), 'name = "context"\n')
    put(join(toolkitDir, "packages", "context-gauge", "gui", "init.js"), "export function init() {}\n")
    put(join(toolkitDir, "packages", "context-gauge", "gui", "indicator.js"), "export function indicator() {}\n")
    put(join(toolkitDir, "packages", "context-gauge", "gui", "LICENSE"), "MIT\n")
    put(join(toolkitDir, "packages", "unknown-gui", "package.json"), JSON.stringify({ exports: { "./gui-experimental": "./gui.js" } }))

    // Private assets live in checkoutDir.
    put(join(checkoutDir, "rules", "personal", "01-personal.md"), "---\nscope: primary\n---\n\nPrivate personal rule.\n")
    put(join(checkoutDir, "scripts", "oc-sync.ts"), "console.log('ok')\n")
    put(join(checkoutDir, "opencode-compat.json"), JSON.stringify(publicCompat))
    put(join(configDir, "machine-local.md"), "## Local\n\nHost note.\n")

    const splitPack = definePack({
      id: "toolkit-demo",
      description: "Exercises split-toolkit skills, plugin GUI, and context-gauge.",
      activation: "required",
      platforms: PLATFORMS,
      surfaces: SURFACES,
      restartClass: "desktop",
      validateOptions: input => parseOptions(input, {}),
      plugins: () => [
        { plugin: "done", slot: "40-tools", order: 1 },
        { plugin: "unknown-gui", slot: "40-tools", order: 2 },
      ],
      skills: () => [{ id: "demo-skill", source: "skills/demo-skill" }],
      desktopOverrides: () => ["context-gauge"],
    })

    const site: SyncSite = {
      ...genericSite,
      packs: createPackRegistry([splitPack]),
      pluginPaths:
        mode === "split"
          ? { ...prefixPluginPaths(PLUGIN_PATHS, ".toolkit"), "unknown-gui": ".toolkit/packages/unknown-gui" }
          : { "unknown-gui": "packages/unknown-gui" },
      instructions: { requirePersonalRules: true },
      ...(mode === "split" ? { toolkitDir: dir => join(dir, ".toolkit") } : {}),
    }

    // 1. initMachine checks GUI paths (including under toolkitDir) and previews split rules.
    const initRes = initMachine({
      site,
      checkoutDir,
      configDir,
      homeDir,
      platform,
      arch,
      surface: "desktop",
      label: `Test-${mode}`,
      probes,
      dryRun: false,
    })
    assert.equal(initRes.ok, true, `${mode} init: ${initRes.compileProblems.join("; ")}`)
    assert.equal(initRes.warnings.length, 0, `${mode} init warnings: ${initRes.warnings.join("; ")}`)
    const trustItem = initRes.checklist.find(item => item.category === "desktop-trust")
    assert.ok(trustItem, `${mode}: expected desktop-trust checklist item`)
    assert.match(trustItem.detail, /unknown-gui/)
    assert.match(trustItem.detail, /context-gauge/)

    // 2. Standalone & split skills API check directly.
    const syncedSkills = syncSkills({
      checkoutDir,
      ...(mode === "split" ? { toolkitDir } : {}),
      configDir,
      skills: ["demo-skill"],
      platform,
    })
    assert.equal(syncedSkills.ok, true)
    assert.equal(syncedSkills.skills[0].sourceDir, join(toolkitDir, "skills", "demo-skill"))
    assert.equal(checkSkills({ checkoutDir, ...(mode === "split" ? { toolkitDir } : {}), configDir, skills: ["demo-skill"], platform }).ok, true)
    assert.equal(uninstallSkills({ checkoutDir, ...(mode === "split" ? { toolkitDir } : {}), configDir, skills: ["demo-skill"], platform }).ok, true)

    // 3. applyMachine -> runCheck -> runDoctor -> uninstallMachine end to end.
    const applied = await applyMachine({
      site,
      checkoutDir,
      configDir,
      hostHomeDir: homeDir,
      binDir,
      noGit: true,
      skipModelCheck: true,
      probes,
      deps: {
        detectOpencodeVersion: () => "2.7.0",
        installDesktopOverride: opts => installContextGauge({ ...opts, openCodeVersion: "2.7.0" }),
      },
    })
    assert.equal(applied.ok, true, `${mode} apply: ${applied.errors.join("; ")}`)
    const agents = readFileSync(join(configDir, "AGENTS.md"), "utf8")
    assert.match(agents, /Toolkit core rule\./)
    assert.match(agents, /Private personal rule\./)
    assert.match(agents, /Host note\./)
    const installedOverrideDir = defaultOverrideTarget(platform, process.env, homeDir)
    assert.equal(existsSync(join(installedOverrideDir, "plugin.toml")), true)

    const checked = await runCheck({ site, checkoutDir, configDir, noGit: true, probes })
    assert.equal(checked.ok, true, `${mode} check: ${checked.summary}`)
    assert.equal(checked.drift.configDrift, false)
    assert.equal(checked.drift.instructionsDrift, false)
    assert.deepEqual(checked.reasons.map(r => r.kind), ["pending-restart"])

    const publicHost: HostInfo = {
      platform,
      surface: "desktop",
      binary: { status: "found", path: "/fake/opencode", version: "2.7.0" },
      packages: {
        "@opencode/plugin": { status: "found", version: "2.7.0" },
        "@opencode/schema": { status: "found", version: "2.7.0" },
        effect: { status: "found", version: "4.1.0" },
      },
      repoEffectAbi: "4.1.0",
      hostEffectAbi: "4.1.0",
    }
    const doc = await runDoctor({
      site,
      checkoutDir,
      configDir,
      binDir,
      probes,
      deps: {
        detectHost: () => publicHost,
        runScheduleCommand: () => ({ exitCode: 1, stdout: "", stderr: "" }),
      },
    })
    assert.equal(doc.ok, true, `${mode} doctor: ${JSON.stringify(doc.checks.filter(c => c.status === "fail"))}`)
    assert.equal(doc.checks.find(c => c.id === "host-compat")?.status, "pass")
    assert.equal(doc.checks.find(c => c.id === "skills")?.status, "pass")
    assert.equal(doc.checks.find(c => c.id === "desktop-overrides")?.status, "pass")
    assert.equal(doc.checks.find(c => c.id === "instructions")?.status, "pass")

    // Verify split doctor hint mentions toolkitDir core rules path when core rules are removed.
    if (mode === "split") {
      rmSync(join(toolkitDir, "rules", "core"), { recursive: true, force: true })
      const missingRulesDoc = await runDoctor({
        site,
        checkoutDir,
        configDir,
        binDir,
        probes,
        deps: {
          detectHost: () => publicHost,
          runScheduleCommand: () => ({ exitCode: 1, stdout: "", stderr: "" }),
        },
      })
      const instCheck = missingRulesDoc.checks.find(c => c.id === "instructions")
      assert.equal(instCheck?.status, "fail")
      assert.ok(instCheck?.hint?.includes(join(toolkitDir, "rules", "core")), `hint: ${instCheck?.hint}`)
      assert.ok(instCheck?.hint?.includes(join(checkoutDir, "rules", "personal")), `hint: ${instCheck?.hint}`)
      put(join(toolkitDir, "rules", "core", "01-base.md"), "---\nscope: all\n---\n\nToolkit core rule.\n")
    }

    const removed = uninstallMachine({ site, configDir, checkoutDir, homeDir, binDir })
    assert.equal(removed.ok, true, `${mode} uninstall: ${removed.errors.join("; ")}`)
    assert.equal(existsSync(join(configDir, "skills", "demo-skill")), false)
    assert.equal(existsSync(installedOverrideDir), false)
  }

  await runLifecycle("standalone")
  await runLifecycle("split")
})

// ---- skills moved to another source root ----

const hostPlatform = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux"
const linkType = process.platform === "win32" ? "junction" : "dir"

/** A machine whose skills came from `<checkout>/skills` before the site moved them to `<checkout>/.toolkit/skills`. */
function movedSkills(t: TestContext) {
  const root = realpathSync(temporary(t))
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  const checkoutDir = join(root, "checkout")
  const toolkitDir = join(checkoutDir, ".toolkit")
  const oldSource = join(checkoutDir, "skills", "demo-skill")
  const newSource = join(toolkitDir, "skills", "demo-skill")
  const dest = join(configDir, "skills", "demo-skill")
  put(join(oldSource, "SKILL.md"), "# Before\n")
  put(join(newSource, "SKILL.md"), "# After\n")
  mkdirSync(dirname(dest), { recursive: true })
  const options = { checkoutDir, toolkitDir, configDir, skills: ["demo-skill"], platform: hostPlatform, legacyManagedBy: ["old-installer"], legacySourceDirs: [join(checkoutDir, "skills")] } as const
  const link = (target: string) => symlinkSync(target, dest, linkType)
  const copy = (managedBy = "oc-sync", sourceDir = oldSource) => {
    put(join(dest, "SKILL.md"), "# Before\n")
    put(join(dest, MANAGED_SKILL_MARKER), JSON.stringify({ managedBy, skill: "demo-skill", sourceDir, contentSha256: hashDirectory(oldSource) }))
  }
  const removeOldRoot = () => rmSync(join(checkoutDir, "skills"), { recursive: true })
  return { root, homeDir, configDir, checkoutDir, oldSource, newSource, dest, options, link, copy, removeOldRoot }
}
type MovedSkills = ReturnType<typeof movedSkills>

function assertMigrates({ configDir, newSource, dest, options }: MovedSkills): void {
  assert.equal(checkSkills(options).skills[0].status, "stale")
  assert.equal(syncSkills(options).skills[0].status, "updated")
  assert.equal(realpathSync(dest), newSource)
  assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), "# After\n")
  assert.equal(syncSkills(options).skills[0].status, "up-to-date")
  assert.equal(checkSkills(options).ok, true)
  assert.deepEqual(readdirSync(join(configDir, "skills")), ["demo-skill"], "no staged or backup entries remain")
}

test("skill links and unmodified copies from a previous source root migrate, whether or not it still exists", t => {
  const installs: ((moved: MovedSkills) => void)[] = [
    moved => moved.link(moved.oldSource),
    moved => moved.copy(),
    moved => moved.copy("old-installer"),
  ]
  if (process.platform !== "win32") installs.push(moved => moved.link(relative(dirname(moved.dest), moved.oldSource)))
  for (const install of installs) {
    for (const removed of [false, true]) {
      const moved = movedSkills(t)
      install(moved)
      if (removed) moved.removeOldRoot()
      assertMigrates(moved)
      if (!removed) assert.equal(readFileSync(join(moved.oldSource, "SKILL.md"), "utf8"), "# Before\n", "the old source is untouched")

      const uninstalled = movedSkills(t)
      install(uninstalled)
      if (removed) uninstalled.removeOldRoot()
      assert.equal(uninstallSkills(uninstalled.options).skills[0].status, "removed")
      assert.equal(lstatSync(uninstalled.dest, { throwIfNoEntry: false }), undefined)
    }
  }
})

test("a dangling skill link reached through an aliased checkout path still migrates", posixOnly, t => {
  const moved = movedSkills(t)
  const alias = join(moved.root, "alias")
  symlinkSync(moved.checkoutDir, alias)
  moved.link(join(alias, "skills", "demo-skill"))
  moved.removeOldRoot()
  assertMigrates(moved)
})

test("edited copies, foreign links and undeclared roots are preserved as conflicts", t => {
  const refuses = (moved: MovedSkills, options: MovedSkills["options"] | Omit<MovedSkills["options"], "legacySourceDirs"> = moved.options) => {
    for (const run of [checkSkills, syncSkills, uninstallSkills]) {
      const result = run(options)
      assert.deepEqual([result.ok, result.skills[0].status], [false, "conflict"], result.skills[0].detail)
    }
  }
  for (const removed of [false, true]) {
    const edited = movedSkills(t)
    edited.copy()
    writeFileSync(join(edited.dest, "SKILL.md"), "# Mine\n")
    if (removed) edited.removeOldRoot()
    refuses(edited)
    assert.equal(readFileSync(join(edited.dest, "SKILL.md"), "utf8"), "# Mine\n")
  }

  const targets: ((moved: MovedSkills) => string)[] = [
    moved => join(moved.root, "elsewhere", "demo-skill"),
    moved => join(moved.checkoutDir, "skills", "other-skill"),
    moved => join(moved.oldSource, "nested"),
    moved => join(moved.checkoutDir, "skills-other", "demo-skill"),
  ]
  for (const target of targets) {
    for (const exists of [true, false]) {
      const foreign = movedSkills(t)
      if (exists) mkdirSync(target(foreign), { recursive: true })
      foreign.link(target(foreign))
      const before = readlinkSync(foreign.dest)
      refuses(foreign)
      assert.equal(readlinkSync(foreign.dest), before)
    }
  }

  const unknownOwner = movedSkills(t)
  unknownOwner.copy("someone-else")
  refuses(unknownOwner)
  const foreignCopy = movedSkills(t)
  foreignCopy.copy("oc-sync", join(foreignCopy.root, "elsewhere", "demo-skill"))
  refuses(foreignCopy)

  const undeclared = movedSkills(t)
  undeclared.link(undeclared.oldSource)
  const { legacySourceDirs: _, ...withoutLegacy } = undeclared.options
  refuses(undeclared, withoutLegacy)
})

test("Windows rules ignore case and fall back to a managed copy when a junction fails", posixOnly, t => {
  const failJunction = (code: string) => () => { throw Object.assign(new Error(code), { code }) }
  for (const install of [(moved: MovedSkills) => moved.link(join(moved.checkoutDir, "SKILLS", "Demo-Skill")), (moved: MovedSkills) => moved.copy()]) {
    const moved = movedSkills(t)
    install(moved)
    moved.removeOldRoot()
    const options = { ...moved.options, platform: "win32" as const }
    assert.equal(checkSkills(options).skills[0].status, "stale")
    assert.throws(() => syncSkills({ ...options, createJunction: failJunction("EIO") }), { code: "EIO" })
    assert.equal(checkSkills(options).skills[0].status, "stale", "a failed migration leaves the destination alone")
    const synced = syncSkills({ ...options, createJunction: failJunction("EPERM") })
    assert.deepEqual([synced.skills[0].status, synced.skills[0].mode], ["updated", "copy"])
    assert.equal(readFileSync(join(moved.dest, "SKILL.md"), "utf8"), "# After\n")
    assert.equal(checkSkills(options).ok, true)
    assert.deepEqual(readdirSync(dirname(moved.dest)), ["demo-skill"])
  }
})

test("apply, doctor and uninstall honour a site's previous skill source roots", async t => {
  const probes: CompileProbes = { hasBinary: () => false, resolveBinary: () => undefined, hasSecret: () => false }
  const pack = definePack({
    id: "demo",
    description: "Installs one skill.",
    activation: "required",
    platforms: PLATFORMS,
    surfaces: SURFACES,
    restartClass: "reload",
    validateOptions: input => parseOptions(input, {}),
    skills: () => [{ id: "demo-skill", source: "skills/demo-skill" }],
  })
  const site: SyncSite = {
    ...genericSite,
    packs: createPackRegistry([pack]),
    toolkitDir: dir => join(dir, ".toolkit"),
    legacyOwners: { skillSourceDirs: () => ["skills"] },
  }
  const installs: ((moved: MovedSkills) => void)[] = [moved => moved.link(moved.oldSource), moved => moved.copy()]
  for (const install of installs) {
    const moved = movedSkills(t)
    const { homeDir, configDir, checkoutDir, oldSource, newSource, dest } = moved
    const binDir = join(homeDir, ".local", "bin")
    put(join(checkoutDir, ".toolkit", "rules", "core", "01-base.md"), "---\nscope: all\n---\n\nCore rule.\n")
    put(join(checkoutDir, "scripts", "oc-sync.ts"), "console.log('ok')\n")
    const init = initMachine({ site, checkoutDir, configDir, homeDir, platform: hostPlatform, arch: process.arch === "x64" ? "x64" : "arm64", surface: "headless", label: "Moved", probes, dryRun: false })
    assert.equal(init.ok, true, init.compileProblems.join("; "))
    const apply = (dryRun = false) => applyMachine({ site, checkoutDir, configDir, hostHomeDir: homeDir, binDir, noGit: true, skipModelCheck: true, dryRun, probes, deps: { detectOpencodeVersion: () => "2.7.0" } })
    const skillsStep = (result: Awaited<ReturnType<typeof apply>>) => {
      assert.equal(result.ok, true, result.errors.join("; "))
      return result.steps.find(step => step.name === "skills")?.status
    }
    const doctorSkills = async () => (await runDoctor({ site, checkoutDir, configDir, binDir, probes, deps: { runScheduleCommand: () => ({ exitCode: 1, stdout: "", stderr: "" }) } })).checks.find(check => check.id === "skills")

    install(moved)
    const oldSha = hashDirectory(oldSource)
    moved.removeOldRoot()
    const stale = await doctorSkills()
    assert.equal(stale?.status, "fail")
    assert.match(stale.detail, /\(stale\)/)
    assert.equal(skillsStep(await apply(true)), "planned")
    assert.equal(skillsStep(await apply()), "changed")
    assert.equal(realpathSync(dest), newSource)
    assert.equal(skillsStep(await apply()), "ok")
    assert.equal((await doctorSkills())?.status, "pass")

    // Uninstalling before the first apply after the move removes the old install too.
    rmSync(dest, { recursive: true })
    put(join(oldSource, "SKILL.md"), "# Before\n")
    install(moved)
    moved.removeOldRoot()
    const state = readSyncState(configDir)!
    writeSyncState(configDir, { ...state, managedArtifacts: state.managedArtifacts.map(item => item.kind === "skill" ? { ...item, sha256: oldSha } : item) })
    const removed = uninstallMachine({ site, configDir, checkoutDir, homeDir, binDir })
    assert.equal(removed.ok, true, removed.errors.join("; "))
    assert.equal(lstatSync(dest, { throwIfNoEntry: false }), undefined)
  }
})

test("checkNativeHelpers resolves public helper sources and caches from toolkitDir while keeping page-notifier capability rooted at checkoutDir", async t => {
  const root = realpathSync(temporary(t))
  const checkoutDir = join(root, "checkout")
  const toolkitDir = join(checkoutDir, ".toolkit")

  const procargsSource = "int main(void) { return 0; }\n"
  const sourceSha256 = createHash("sha256").update(procargsSource).digest("hex")
  put(join(toolkitDir, "packages", "machine-guard", "darwin-procargs.c"), procargsSource)

  // Seed a verified binary & manifest in toolkitDir/.local/process-ownership (matching runtime resolveHelperCacheDir!).
  const cacheDir = join(toolkitDir, ".local", "process-ownership")
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 })
  const binaryPath = join(cacheDir, `darwin-procargs-arm64-${sourceSha256.slice(0, 12)}`)
  const binaryBytes = Buffer.from("#!/bin/sh\nexit 0\n")
  const binarySha256 = createHash("sha256").update(binaryBytes).digest("hex")
  writeFileSync(binaryPath, binaryBytes, { mode: 0o700 })
  writeFileSync(
    `${binaryPath}.manifest.json`,
    JSON.stringify({ version: 1, arch: "arm64", sourceSha256, binarySha256 }),
    { mode: 0o600 },
  )

  let seenManifestPath = ""
  const pageNotifier = {
    verify: async (opts: { readonly checkoutDir: string; readonly manifestPath: string }) => {
      seenManifestPath = opts.manifestPath
      return {
        status: "up-to-date" as const,
        sourceSha256: "a".repeat(64),
        binarySha256: "b".repeat(64),
        outputPath: `${opts.checkoutDir}/custom-page-notifier.app`,
        manifestPath: opts.manifestPath,
        detail: "Verified via site.pageNotifier capability",
      }
    },
    build: async () => ({ path: `${checkoutDir}/custom-page-notifier.app`, built: false }),
  }

  const checked = await checkNativeHelpers({
    checkoutDir,
    toolkitDir,
    platform: "darwin",
    arch: "arm64",
    surface: "desktop",
    ids: ["process-ownership", "page-notifier"],
    pageNotifier,
  })
  const procEntry = checked.helpers.find(h => h.id === "process-ownership")
  assert.equal(procEntry?.status, "up-to-date", procEntry?.detail)
  assert.equal(procEntry?.outputPath, binaryPath)

  const pageEntry = checked.helpers.find(h => h.id === "page-notifier")
  assert.equal(pageEntry?.status, "up-to-date", pageEntry?.detail)
  assert.equal(pageEntry?.detail, "Verified via site.pageNotifier capability")
  assert.equal(pageEntry?.outputPath, `${checkoutDir}/custom-page-notifier.app`)
  assert.equal(seenManifestPath, join(checkoutDir, ".local", "page-notifier", "manifest.json"))

  // Explicitly requesting page-notifier without a configured capability fails closed.
  await assert.rejects(
    () =>
      checkNativeHelpers({
        checkoutDir,
        toolkitDir,
        platform: "darwin",
        arch: "arm64",
        surface: "desktop",
        ids: ["page-notifier"],
      }),
    /requires site\.pageNotifier/,
  )
})

test("compileMachineConfig auto-resolves public PLUGIN_PATHS from site.toolkitDir while honoring explicit site.pluginPaths", () => {
  const probes: CompileProbes = { hasBinary: () => false, resolveBinary: () => undefined, hasSecret: () => false }
  const checkoutDir = "/srv/site-config"
  const toolkitDir = "/opt/opencode-kit"
  const pack = definePack({
    id: "mixed-plugins",
    description: "Combines a public plugin, an overridden public plugin, and a site-specific plugin.",
    activation: "required",
    platforms: PLATFORMS,
    surfaces: SURFACES,
    restartClass: "reload",
    validateOptions: input => parseOptions(input, {}),
    plugins: () => [
      { plugin: "done", slot: "40-tools", order: 1 },
      { plugin: "afk", slot: "40-tools", order: 2 },
      { plugin: "site-custom", slot: "40-tools", order: 3 },
    ],
  })
  const splitSite: SyncSite = {
    ...genericSite,
    packs: createPackRegistry([pack]),
    toolkitDir: () => toolkitDir,
    // Do NOT prefix public PLUGIN_PATHS; only declare a site-specific plugin and one explicit override.
    pluginPaths: {
      "site-custom": "site-plugins/site-custom",
      afk: "custom-overrides/afk",
    },
  }
  const compiled = compileMachineConfig(
    validateMachineManifest(
      {
        schemaVersion: 1,
        label: "Split-Auto",
        platform: "linux",
        arch: "x64",
        surface: "headless",
        checkoutDir,
        homeDir: "/home/tester",
        packs: {},
      },
      splitSite,
    ),
    probes,
    splitSite,
  )
  assert.deepEqual(compiled.config.plugin, [
    "file:///opt/opencode-kit/packages/done",
    "file:///srv/site-config/custom-overrides/afk",
    "file:///srv/site-config/site-plugins/site-custom",
  ])
})
