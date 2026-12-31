import assert from "node:assert/strict"
import { delimiter, win32 } from "node:path"
import test from "node:test"
import { agyLocations, agyStateDirectory } from "./agy-locations.ts"
import { resolveCliLaunch, type CompatFs } from "./compat.ts"
import { resolveStockCli, stockCliPath, stockEnvironment } from "./stock-app.ts"

test("V2_TEST_APP_PATH may name a bundle, a directory or the CLI on every platform", () => {
  const cases: [NodeJS.Platform, string, string][] = [
    ["darwin", "/x/OpenCode.app", "/x/OpenCode.app/Contents/Resources/opencode-cli"],
    ["darwin", "/x/bin", "/x/bin/opencode-cli"],
    ["darwin", "/x/custom-cli", "/x/custom-cli"],
    ["linux", "/x/OpenCode.app", "/x/OpenCode.app/Contents/Resources/opencode-cli"],
    ["linux", "/x/app", "/x/app/opencode-cli"],
    ["linux", "/x/custom-cli", "/x/custom-cli"],
    ["win32", "D:\\OpenCode", "D:\\OpenCode\\opencode-cli.exe"],
    ["win32", "D:\\OpenCode\\opencode-cli.exe", "D:\\OpenCode\\opencode-cli.exe"],
  ]
  for (const [platform, app, expected] of cases) {
    const options = { platform, env: { V2_TEST_APP_PATH: app }, isExecutable: (path: string) => path === expected }
    assert.equal(stockCliPath(options), expected)
  }
  const missing = resolveStockCli({ platform: "win32", env: { V2_TEST_APP_PATH: "D:\\None", PATH: "C:\\Tools" }, isExecutable: path => path.startsWith("C:\\Tools") })
  assert.ok(missing.status === "missing" && missing.source === "V2_TEST_APP_PATH")
})

test("PATH search strips quotes and skips relative and package-local entries", () => {
  const checked: string[] = []
  const located = resolveStockCli({
    platform: "win32",
    env: { Path: 'tools;"C:\\My Tools";C:\\repo\\node_modules\\.bin;C:\\Last' },
    isExecutable: path => { checked.push(path); return path === "C:\\Last\\opencode.cmd" },
  })
  assert.deepEqual(located, { status: "found", path: "C:\\Last\\opencode.cmd", source: "PATH" })
  assert.ok(checked.includes("C:\\My Tools\\opencode-cli.exe"))
  assert.ok(checked.every(path => win32.isAbsolute(path) && !path.includes("node_modules")))
  assert.throws(() => stockCliPath({ platform: "linux", env: { PATH: "/empty" }, isExecutable: () => false }), /No OpenCode CLI found/)
})

test("resolveCliLaunch starts Windows command scripts without spawning them directly", () => {
  const shim = "C:\\npm\\opencode.cmd"
  const at = (source: string, target?: string): Pick<CompatFs, "isFile" | "readText"> => ({
    readText: path => path === shim ? source : undefined,
    isFile: path => path === target,
  })
  const launch = (fs: Pick<CompatFs, "isFile" | "readText">, args = ["--version"]) =>
    resolveCliLaunch(shim, args, { platform: "win32", env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" }, fs })
  const script = "C:\\npm\\node_modules\\opencode-ai\\bin\\opencode"
  const npm = (line: string) => `@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n${line}\r\n`

  assert.deepEqual(launch(at(npm('endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*'), script)),
    { command: process.execPath, args: [script, "--version"], windowsVerbatimArguments: false, direct: false })
  assert.deepEqual(launch(at(npm('"%_prog%" --no-warnings "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*'), script)).args, ["--no-warnings", script, "--version"])
  assert.deepEqual(launch(at('@node "%~dp0\\node_modules\\opencode-ai\\bin\\opencode" %*', script)).args, [script, "--version"])
  assert.deepEqual(launch(at('@"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*', `${script}.exe`)),
    { command: `${script}.exe`, args: ["--version"], windowsVerbatimArguments: false, direct: true })

  // Unknown scripts, shims for other interpreters and shims with a missing target go through cmd.exe.
  const wrapped = {
    command: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", '""C:\\npm\\opencode.cmd" "serve" "a b&c""'],
    windowsVerbatimArguments: true,
    direct: false,
  }
  const shell = '@SET "_prog=sh"\r\n"%_prog%" "%dp0%\\node_modules\\opencode-ai\\bin\\opencode" %*'
  for (const fs of [at("@echo hi"), at(shell, script), at(npm('"%_prog%" "%dp0%\\gone.js" %*'))]) assert.deepEqual(launch(fs, ["serve", "a b&c"]), wrapped)
  for (const argument of ['a"b', "%PATH%", "a\nb"]) assert.throws(() => launch(at("@echo hi"), [argument]), /Cannot pass/)

  assert.deepEqual(resolveCliLaunch("/bin/opencode.cmd", ["x"], { platform: "linux" }),
    { command: "/bin/opencode.cmd", args: ["x"], windowsVerbatimArguments: false, direct: true })
})

test("stockEnvironment clears another runtime's folders but keeps the user's own XDG and session settings", () => {
  const session = { XDG_RUNTIME_DIR: "/run/user/1", XDG_SESSION_TYPE: "wayland", XDG_CURRENT_DESKTOP: "GNOME", XDG_DATA_DIRS: "/usr/share", ELECTRON_OZONE_PLATFORM_HINT: "auto" }
  const homes = { XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d", XDG_STATE_HOME: "/s", XDG_CACHE_HOME: "/k" }
  const overrides = { ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "--inspect", NODE_PATH: "/n", npm_config_cache: "/n", NPM_CONFIG_PREFIX: "/p" }
  assert.deepEqual(stockEnvironment({ ...session, ...homes, ...overrides, HOME: "/h" }), { ...session, ...homes, HOME: "/h" })
  assert.deepEqual(stockEnvironment({ ...session, ...homes, ...overrides, HOME: "/h", OPENCODE_DB: "/v1.db" }), { ...session, HOME: "/h" })
  const path = ["/a", "/repo/node_modules/.bin", "/a", "/b"].join(delimiter)
  assert.deepEqual(stockEnvironment({ PATH: path }), { PATH: ["/a", "/b"].join(delimiter) })
})

test("stockEnvironment filters OPENCODE_, ELECTRON_, NODE_, and XDG_ overrides case-insensitively on Windows", () => {
  const kept = {
    USERPROFILE: "C:\\Users\\alice",
    Xdg_Runtime_Dir: "C:\\run",
    electron_ozone_platform_hint: "auto",
  }
  const xdgHomesMixed = {
    xdg_config_home: "C:\\c",
    Xdg_Data_Home: "C:\\d",
    XDG_state_home: "C:\\s",
    xdg_CACHE_home: "C:\\k",
  }
  const overridesMixed = {
    Electron_Run_As_Node: "1",
    node_options: "--inspect",
    Node_Path: "C:\\n",
    Npm_Config_Cache: "C:\\npm-cache",
  }
  assert.deepEqual(
    stockEnvironment({ ...kept, ...xdgHomesMixed, ...overridesMixed }, "win32"),
    { ...kept, ...xdgHomesMixed },
  )
  assert.deepEqual(
    stockEnvironment({ ...kept, ...xdgHomesMixed, ...overridesMixed, opencode_db: "C:\\v1.db", OpenCode_Config: "C:\\cfg" }, "win32"),
    kept,
  )
})

test("agy locations use the target platform's separators and ignore variable-name case on Windows", () => {
  const home = "C:\\Users\\alice"
  const env = { LocalAppData: `${home}\\AppData\\Local` }
  assert.deepEqual(agyLocations(home, "win32", env, () => true), {
    agy: `${home}\\AppData\\Local\\agy\\bin\\agy.exe`,
    logDirectory: `${home}\\.local\\share\\opencode\\agy-provider`,
    customizationDirectory: `${home}\\.gemini\\config`,
  })
  assert.equal(agyLocations("/home/alice", "linux", {}, () => true).agy, "/home/alice/.local/bin/agy")
  assert.equal(agyStateDirectory(home, { XDG_DATA_HOME: "D:\\data" }, "win32"), "D:\\data\\opencode\\agy-provider")
  assert.throws(() => agyLocations(home, "win32", {}, () => true), /absolute LOCALAPPDATA/)
  assert.throws(() => agyLocations(home, "win32", env, () => false), /requires the official agy CLI/)
})
