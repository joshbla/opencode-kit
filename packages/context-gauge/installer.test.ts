import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import test, { type TestContext } from "node:test"
import {
  checkContextGauge, defaultOverrideTarget, expectedOpenCodeVersion, installContextGauge, isCustomTarget, OVERRIDE_MARKER_FILE, removeContextGauge, runContextGaugeCli,
  testAppBinary, verifyOpenCodeVersion,
} from "./installer.ts"
import { removeInstalled, swapInto } from "./swap.ts"

function tempDir(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "context-gauge-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function setEnv(t: TestContext, values: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name]
    t.after(() => { if (before === undefined) delete process.env[name]; else process.env[name] = before })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}
const locked = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" })
const folder = (path: string, text: string) => { mkdirSync(path); writeFileSync(join(path, "file"), text) }
const posixOnly = { skip: process.platform === "win32" ? "uses shell scripts as programs" : false }
/** A stand-in for OpenCode's CLI. */
function program(path: string, version: string): string {
  writeFileSync(path, `#!/bin/sh\necho ${version}\n`)
  chmodSync(path, 0o755)
  return path
}

test("a known version is checked under either name, also for a custom target", () => {
  const verified = { status: "verified", version: expectedOpenCodeVersion }
  assert.deepEqual(verifyOpenCodeVersion({ installedVersion: expectedOpenCodeVersion, explicitTarget: true }), verified)
  assert.deepEqual(verifyOpenCodeVersion({ openCodeVersion: expectedOpenCodeVersion }), verified)
  assert.throws(() => verifyOpenCodeVersion({ installedVersion: "2.0.0" }), /Expected OpenCode/)
})

test("the installed version is read from a named program, V2_TEST_APP_PATH or PATH", posixOnly, t => {
  const root = tempDir(t)
  const good = program(join(root, "opencode-cli"), expectedOpenCodeVersion)
  const old = program(join(root, "old"), "2.0.0")
  setEnv(t, { V2_TEST_APP_PATH: undefined, V2_TEST_BINARY_PATH: undefined })
  assert.equal(verifyOpenCodeVersion({ appBinary: good }).status, "verified")
  assert.throws(() => verifyOpenCodeVersion({ appBinary: old }), /found 2\.0\.0/)
  assert.equal(verifyOpenCodeVersion({ appBinary: old, explicitTarget: true }).status, "unverified")
  assert.throws(() => verifyOpenCodeVersion({ appBinary: old, explicitTarget: true, verifyVersion: true }), /found 2\.0\.0/)
  assert.equal(verifyOpenCodeVersion({ appBinary: join(root, "missing") }).status, "unverified")
  assert.equal(verifyOpenCodeVersion({ appBinary: program(join(root, "odd"), "nonsense") }).status, "unverified")
  setEnv(t, { V2_TEST_BINARY_PATH: old })
  assert.throws(() => verifyOpenCodeVersion(), /found 2\.0\.0/)
  if (process.platform === "darwin") return // An installed Desktop app comes before PATH there.
  setEnv(t, { V2_TEST_BINARY_PATH: undefined, PATH: [root, process.env.PATH].join(delimiter) })
  assert.equal(verifyOpenCodeVersion().status, "verified")
})

test("V2_TEST_APP_PATH can be the app's folder or its program", t => {
  const root = tempDir(t)
  const file = join(root, "program")
  writeFileSync(file, "")
  for (const platform of ["darwin", "win32", "linux"] as const) assert.equal(testAppBinary(platform, { V2_TEST_APP_PATH: file }), file)
  assert.equal(testAppBinary("darwin", { V2_TEST_APP_PATH: root }), join(root, "Contents", "Resources", "opencode-cli"))
  assert.equal(testAppBinary("win32", { V2_TEST_APP_PATH: root }), join(root, "opencode-cli.exe"))
  assert.equal(testAppBinary("linux", { V2_TEST_APP_PATH: root }), join(root, "opencode-cli"))
  assert.equal(testAppBinary("linux", {}), undefined)
  assert.equal(testAppBinary("linux", { V2_TEST_APP_PATH: root, V2_TEST_BINARY_PATH: file }), undefined)
})

test("naming the default target is not a custom target", posixOnly, t => {
  const root = tempDir(t)
  setEnv(t, { RUNE_DIRS_ROOT: join(root, "real"), V2_TEST_BINARY_PATH: program(join(root, "cli"), "2.0.0"), V2_TEST_APP_PATH: undefined })
  mkdirSync(join(root, "real"))
  symlinkSync(join(root, "real"), join(root, "link"))
  const target = defaultOverrideTarget()
  const linked = target.replace(join(root, "real"), join(root, "link"))
  assert.deepEqual([undefined, target, linked, join(root, "other")].map(path => isCustomTarget(path)), [false, false, false, true])
  assert.equal(isCustomTarget(target.toUpperCase(), target, "win32"), false)
  assert.throws(() => installContextGauge({ targetDir: linked }), /found 2\.0\.0/)
  assert.equal(existsSync(target), false)
  assert.match(installContextGauge({ targetDir: join(root, "other") }), /UNVERIFIED/)
  assert.throws(() => checkContextGauge({ targetDir: join(root, "other"), verifyVersion: true }), /found 2\.0\.0/)
})

test("an install replaces the previous copy and leaves nothing beside it", t => {
  const root = tempDir(t)
  const targetDir = join(root, "plugins-override", "context")
  installContextGauge({ targetDir })
  writeFileSync(join(targetDir, "stale.js"), "")
  installContextGauge({ targetDir })
  assert.equal(existsSync(join(targetDir, "stale.js")), false)
  assert.equal(existsSync(join(targetDir, OVERRIDE_MARKER_FILE)), true)
  assert.deepEqual(readdirSync(join(root, "plugins-override")), ["context"])
})

test("what changes in the target between the check and the move is kept", t => {
  const parent = join(tempDir(t), "plugins-override")
  const targetDir = join(parent, "context")
  const marker = join(targetDir, OVERRIDE_MARKER_FILE)
  const mine = join(targetDir, "mine.js")
  /** Changes the target just before the first rename, after the installer has checked it. */
  const racing = (change: () => void, after = renameSync as (from: string, to: string) => void) => {
    let calls = 0
    return { waits: [], rename: (from: string, to: string) => { if (++calls === 1) { change(); renameSync(from, to) } else after(from, to) } }
  }
  const addMine = () => writeFileSync(mine, "mine")
  const actions = [
    (swap: ReturnType<typeof racing>) => installContextGauge({ targetDir, swap }),
    (swap: ReturnType<typeof racing>) => removeContextGauge({ targetDir, swap }),
  ]
  for (const act of actions) {
    rmSync(parent, { recursive: true, force: true })
    installContextGauge({ targetDir })
    assert.throws(() => act(racing(addMine)), /contents changed meanwhile: mine\.js\. The previous copy was put back/)
    assert.equal(readFileSync(mine, "utf8"), "mine")
    assert.equal(existsSync(marker), true)

    assert.throws(() => act(racing(() => writeFileSync(mine, "rewritten"))), /contents changed meanwhile: mine\.js/)
    assert.equal(readFileSync(mine, "utf8"), "rewritten")

    assert.throws(() => act(racing(() => rmSync(marker))), /missing installer marker.*was put back/s)
    assert.equal(readFileSync(mine, "utf8"), "rewritten")
    assert.deepEqual(readdirSync(parent), ["context"], "Nothing is left beside it")

    rmSync(parent, { recursive: true })
    installContextGauge({ targetDir })
    assert.throws(() => act(racing(addMine, () => { throw locked() })), /remains at .*\.previous/)
    const [kept] = readdirSync(parent)
    assert.equal(readFileSync(join(parent, kept, "mine.js"), "utf8"), "mine")
  }
})

test("a swap retries locks, and puts the previous copy back when it fails", t => {
  const root = tempDir(t)
  const [staging, target] = [join(root, "staging"), join(root, "target")]
  const waits = [0, 0]
  folder(staging, "new")
  folder(target, "old")
  const text = () => readFileSync(join(target, "file"), "utf8")

  assert.throws(() => swapInto(staging, target, { waits, rename: () => { throw locked() } }), /previous copy is unchanged.*close OpenCode Desktop/s)
  assert.equal(text(), "old")
  const refuseNew = (from: string, to: string) => { if (from === staging) throw locked(); renameSync(from, to) }
  assert.throws(() => swapInto(staging, target, { waits, rename: refuseNew }), /was put back.*close OpenCode Desktop/s)
  assert.equal(text(), "old")
  assert.deepEqual(readdirSync(root).sort(), ["staging", "target"])

  let calls = 0
  assert.equal(swapInto(staging, target, { waits, rename: (from, to) => { if (++calls === 1) throw locked(); renameSync(from, to) } }), "")
  assert.equal(calls, 3)
  assert.equal(text(), "new")
  assert.deepEqual(readdirSync(root), ["target"])
})

test("a swap says where the previous copy is when it can neither be put back nor deleted", t => {
  const root = tempDir(t)
  const [staging, target] = [join(root, "staging"), join(root, "target")]
  folder(staging, "new")
  folder(target, "old")
  let calls = 0
  const once = (from: string, to: string) => { if (++calls > 1) throw locked(); renameSync(from, to) }
  assert.throws(() => swapInto(staging, target, { waits: [], rename: once }), /remains at .*\.previous/)
  const kept = readdirSync(root).find(name => name.endsWith(".previous"))!
  assert.equal(readFileSync(join(root, kept, "file"), "utf8"), "old")
  renameSync(join(root, kept), target)
  assert.match(swapInto(staging, target, { waits: [], remove: () => { throw locked() } }), /could not be deleted.*close OpenCode Desktop/s)
  assert.equal(readFileSync(join(target, "file"), "utf8"), "new")
})

test("a refused removal leaves the installed copy whole", t => {
  const target = join(tempDir(t), "target")
  folder(target, "old")
  assert.throws(() => removeInstalled(target, { waits: [], rename: () => { throw locked() } }), /It is unchanged.*close OpenCode Desktop/s)
  assert.equal(readFileSync(join(target, "file"), "utf8"), "old")
  assert.equal(removeInstalled(target), "")
  assert.equal(existsSync(target), false)
})

test("the command line takes verbs and the older flags", t => {
  const target = join(tempDir(t), "context")
  const exitCode = process.exitCode
  t.after(() => { process.exitCode = exitCode })
  const log = t.mock.method(console, "log", () => {})
  const error = t.mock.method(console, "error", () => {})
  const run = (...args: string[]) => {
    log.mock.resetCalls()
    error.mock.resetCalls()
    runContextGaugeCli([...args, "--target", target])
    return String([...log.mock.calls, ...error.mock.calls][0].arguments[0])
  }
  assert.match(run("install"), /^Installed/)
  assert.match(run("check"), /matches source/)
  assert.match(run("--check"), /matches source/)
  assert.match(run("uninstall"), /^Removed/)
  assert.match(run(), /^Installed/)
  assert.match(run("--remove"), /^Removed/)
  assert.match(run("remove-all"), /^Usage: .*install \| check \| uninstall/)
})
