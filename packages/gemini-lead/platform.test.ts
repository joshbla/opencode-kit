import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import { assertSettingsAsk } from "./config-shield.ts"
import { retryLocked } from "./file-locks.ts"
import { claimProfile, LEAD_AGENT_NAME, productionLaunch, reclaimProfile } from "./lead-agent.ts"
import { belowHome, pathSegments, rulePath, sameDirectory } from "./platform-paths.ts"
import { assertNoPersonalShadow, assertNoWorkspaceShadow } from "./shadow.ts"

function tempDir(t: TestContext, files: Record<string, string> = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gemini-lead-platform-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  return root
}
const failure = (code: string) => Object.assign(new Error(code), { code })
const launchOn = (platform: NodeJS.Platform, home: string, profile?: string) => {
  mkdirSync(join(home, "workspace"), { recursive: true })
  return productionLaunch(join(home, "workspace"), { home, env: {}, platform, agyCommand: "/fake/agy", ...(profile === undefined ? {} : { profile }) })
}

test("paths follow the rules of their platform", () => {
  assert.equal(sameDirectory("C:\\Work\\Repo", "c:/work/repo/", "win32"), true)
  assert.equal(sameDirectory("C:\\Work\\Repo", "C:\\Work\\Other", "win32"), false)
  assert.equal(sameDirectory("/work/Repo", "/work/repo", "linux"), false)
  assert.equal(sameDirectory("/work/repo/", "/work/repo", "linux"), true)
  assert.deepEqual(["~", "~/a", "~\\a", "~a"].map(path => belowHome(path, "win32")), ["", "a", "a", undefined])
  assert.deepEqual(["~", "~/a", "~\\a"].map(path => belowHome(path, "linux")), ["", "a", undefined])
  assert.deepEqual(pathSegments("a\\b/c", "win32"), ["a", "b", "c"])
  assert.deepEqual(pathSegments("a\\b/c", "linux"), ["a\\b", "c"])
  assert.equal(rulePath("src\\a.ts", "win32"), "src/a.ts")
  assert.equal(rulePath("src\\a.ts", "linux"), "src\\a.ts")
})

test("without a config shield, personal customizations refuse the launch and are named", t => {
  const hooks = '{"own":{"Stop":[{"command":"SECRET"}]}}'
  const cases: [string, string][] = [
    ["config/hooks.json", hooks], ["config/plugins/own/hooks.json", hooks], ["antigravity-cli/hooks.json", hooks],
    ["config/rules/a.md", "x"], ["config/skills/a/SKILL.md", "x"], ["config/AGENTS.md", "x"], ["config/plugins/own/skills/a/SKILL.md", "x"],
    ["AGENTS.md", "x"], ["GEMINI.md", "x"], ["skills/a/SKILL.md", "x"],
    ["antigravity-cli/skills/a/SKILL.md", "x"], ["antigravity-cli/mcp/tracker/tool.json", "{}"], ["antigravity-cli/plugin_data/own/state", "x"],
  ]
  for (const [path, text] of cases) {
    const home = tempDir(t, { [`.gemini/${path}`]: text })
    assert.throws(() => launchOn("linux", home), (error: Error) => {
      assert.match(error.message, /refusing to launch Gemini lead/i)
      assert.doesNotMatch(error.message, /SECRET/)
      const named = path.endsWith("hooks.json") ? path : path.split("/").slice(0, /^(?:AGENTS|GEMINI)|^skills/.test(path) ? 1 : path.includes("plugins/") ? 4 : 2).join("/")
      assert.ok(error.message.startsWith(join(home, ".gemini", named)), error.message)
      return true
    }, path)
    assert.equal(existsSync(join(home, ".local")), false, "Nothing is written for a refused launch")
    // Windows gives agy a configuration folder of its own.
    launchOn("win32", home).dispose!()
  }
})

test("without a config shield, what agy creates by itself does not refuse the launch", t => {
  const home = tempDir(t, {
    ".gemini/GEMINI.md": "", ".gemini/antigravity-cli/hooks.json": "{}", ".gemini/antigravity-cli/settings.json": "{}",
    ".gemini/antigravity-cli/mcp/opencode_0123456789abcdef/tool.json": "{}",
  })
  for (const name of ["skills", "config/skills", "antigravity-cli/plugin_data"]) mkdirSync(join(home, ".gemini", name), { recursive: true })
  launchOn("linux", home).dispose!()
  mkdirSync(join(home, ".gemini/antigravity-cli/mcp/opencode_other"))
  assert.throws(() => launchOn("linux", home), /mcp holds personal Antigravity customizations/)
})

test("only real folders in agy's mcp folder count as this plugin's own endpoints", t => {
  const own = "opencode_0123456789abcdef"
  const refused = (home: string, folder: string) => assert.throws(() => launchOn("linux", home), (error: Error) => {
    assert.ok(error.message.startsWith(`${join(home, ".gemini", folder)} holds personal Antigravity customizations`), error.message)
    return true
  }, folder)
  for (const folder of ["skills", "config/skills", "config/rules", "antigravity-cli/skills", "antigravity-cli/plugin_data"]) {
    refused(tempDir(t, { [`.gemini/${folder}/${own}/SKILL.md`]: "x" }), folder)
  }

  const mcp = "antigravity-cli/mcp"
  refused(tempDir(t, { [`.gemini/${mcp}/${own}`]: "x" }), mcp)
  const linked = tempDir(t, { "elsewhere/tool.json": "{}" })
  mkdirSync(join(linked, ".gemini", mcp), { recursive: true })
  symlinkSync(join(linked, "elsewhere"), join(linked, ".gemini", mcp, own), "junction")
  refused(linked, mcp)

  launchOn("linux", tempDir(t, { [`.gemini/${mcp}/${own}/tool.json`]: "{}" })).dispose!()
})

test("the check of personal agents and servers alone still leaves hooks to the config shield", t => {
  assertNoPersonalShadow(tempDir(t, { ".gemini/config/hooks.json": '{"own":{"Stop":[{"command":"x"}]}}', ".gemini/AGENTS.md": "x" }), LEAD_AGENT_NAME)
})

test("a UTF-8 byte order mark does not make a file unreadable or hide what it holds", t => {
  const home = tempDir(t, {
    ".gemini/antigravity-cli/settings.json": '\uFEFF{"toolPermission":"strict"}',
    "empty/.agents/mcp_config.json": '\uFEFF{"mcpServers":{}}',
    "full/.agents/mcp_config.json": '\uFEFF{"mcpServers":{"tracker":{}}}',
  })
  assertSettingsAsk(home)
  assertNoWorkspaceShadow(join(home, "empty"), LEAD_AGENT_NAME)
  assert.throws(() => assertNoWorkspaceShadow(join(home, "full"), LEAD_AGENT_NAME), /MCP servers of its own \(tracker\)/)
})

test("locks are retried a few times and other failures are not", () => {
  let calls = 0
  assert.equal(retryLocked(() => { if (++calls < 3) throw failure("EBUSY"); return "done" }, [0, 0]), "done")
  assert.equal(calls, 3)
  calls = 0
  assert.throws(() => retryLocked(() => { calls++; throw failure("EPERM") }, [0, 0]), /EPERM/)
  assert.equal(calls, 3)
  calls = 0
  assert.throws(() => retryLocked(() => { calls++; throw failure("ENOSPC") }, [0, 0]), /ENOSPC/)
  assert.equal(calls, 1)
})

test("a claim refused with EPERM is retried unless another launch holds the folder", t => {
  const root = tempDir(t)
  const folder = join(root, "0123456789abcdef")
  let calls = 0
  const claim = claimProfile(folder, (from, to) => {
    if (++calls === 1) throw failure("EPERM")
    mkdirSync(to)
    writeFileSync(join(to, readdirSync(from)[0]), "")
  })
  assert.equal(calls, 2)
  assert.deepEqual(readdirSync(`${folder}.claim`), [claim!.owner])
  calls = 0
  assert.equal(claimProfile(folder, () => { calls++; throw failure("EPERM") }), undefined)
  assert.equal(calls, 1, "The folder is in use, so waiting would not help")
  calls = 0
  assert.equal(claimProfile(join(root, "0000000000000001"), () => { calls++; throw failure("EPERM") }), undefined)
  assert.equal(calls, 4)
  assert.throws(() => claimProfile(join(root, "0000000000000002"), () => { throw failure("ENOSPC") }), /ENOSPC/)
  assert.deepEqual(readdirSync(root), ["0123456789abcdef.claim"], "No unfinished claim is left")
})

const GONE = "999999999-00000000-0000-4000-8000-000000000000"
const unremovable = process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX permissions and no root" : false

test("a leftover that cannot be removed does not keep other chats from launching", { skip: unremovable }, t => {
  const home = tempDir(t)
  const launches = join(home, ".local/share/opencode/gemini-lead/launches")
  const locked = [join(launches, GONE), join(launches, "00000000deadbeef")]
  for (const path of locked) {
    mkdirSync(join(path, "inner"), { recursive: true })
    writeFileSync(join(path, "inner", "file"), "x")
    chmodSync(join(path, "inner"), 0o500)
  }
  mkdirSync(join(launches, "00000000deadbeef.claim", GONE), { recursive: true })
  mkdirSync(join(launches, "00000000deadbee0.claim", GONE), { recursive: true })
  const unlock = () => { for (const path of locked) if (existsSync(join(path, "inner"))) chmodSync(join(path, "inner"), 0o700) }
  t.after(unlock)
  const warnings = t.mock.method(console, "warn", () => {})

  assert.throws(() => reclaimProfile(locked[1], GONE), /EACCES|EPERM|ENOTEMPTY/)
  assert.deepEqual(readdirSync(`${locked[1]}.claim`), [GONE], "The leftover stays marked as one")
  const launch = launchOn("linux", home, "0123456789abcdef")
  assert.equal(basename(launch.args![1]), "0123456789abcdef")
  assert.equal(warnings.mock.callCount(), 2)
  assert.equal(existsSync(join(launches, "00000000deadbee0.claim")), false, "Later leftovers are still removed")
  launch.dispose!()

  // Its own chat gets another folder meanwhile.
  const own = launchOn("linux", home, "00000000deadbeef")
  assert.notEqual(basename(own.args![1]), "00000000deadbeef")
  own.dispose!()
  unlock()
  launchOn("linux", home).dispose!()
  assert.deepEqual(readdirSync(launches), [])
})
