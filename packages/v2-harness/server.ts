// Disposable OpenCode V2 server manager, cross-platform binary resolution, and failure-first logging.
import assert from "node:assert/strict"
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, rmSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { isAbsolute, join, posix, win32 } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { execCliSync, resolveCliLaunch, resolveStockCli } from "@opencode-kit/core/compat"
import { isolatedEnvironment } from "./isolation.ts"
import { HarnessClient, HarnessHttpError } from "./client.ts"

const MODULE_DIR = fileURLToPath(new URL("./", import.meta.url))
const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url))
const DEFAULT_FAILURE_LOG_DIR = /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(MODULE_DIR)
  ? join(tmpdir(), "opencode-kit", "harness-failure-logs")
  : join(REPO_ROOT, ".local/harness-failure-logs")
const DEFAULT_WATCHDOG_MS = 180_000
const DEFAULT_TERMINATE_GRACE_MS = 5_000
const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024
const DEFAULT_FAILURE_LOG_LINES = 80

export type BinaryResolutionOptions = {
  readonly binaryPath?: string
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly isExecutable?: (path: string) => boolean
}

/**
 * Resolves the stock OpenCode V2 CLI binary across macOS, Linux, and Windows.
 * Explicit `binaryPath`, `V2_TEST_BINARY_PATH`, or `V2_TEST_APP_PATH` overrides fail closed
 * immediately when missing instead of silently falling back to another binary.
 */
export function resolveV2Binary(options: BinaryResolutionOptions = {}): string {
  const platform = options.platform !== undefined ? options.platform : process.platform
  const located = resolveStockCli({
    binaryPath: options.binaryPath === "" ? undefined : options.binaryPath,
    env: options.env,
    platform,
    isExecutable: options.isExecutable,
  })
  if (located.status === "found") return located.path
  const { source, checked } = located
  if (source !== undefined) {
    throw new Error(`OpenCode V2 binary not found or not executable at ${source === "binaryPath" ? "explicit binaryPath" : source}: ${checked.join(", ")}`)
  }
  throw new Error(
    `Could not locate an OpenCode V2 binary for platform ${platform}. `
      + `Set V2_TEST_BINARY_PATH or V2_TEST_APP_PATH. Checked: ${checked.length === 0 ? "(empty PATH)" : checked.slice(0, 8).join(", ")}${checked.length > 8 ? ` (+${checked.length - 8} more)` : ""}`,
  )
}

export function readBinaryVersion(binary: string, env: NodeJS.ProcessEnv): string {
  const output = execCliSync(binary, ["--version"], { env, encoding: "utf8" }).trim()
  const match = /^(?:opencode v)?(2\.\d+\.\d+)$/.exec(output)
  if (match === null) throw new Error(`Unexpected OpenCode V2 binary version from ${binary}: ${output}`)
  return match[1]
}

export function redactSecrets(text: string, secrets: Iterable<string>): string {
  const list = [...new Set(secrets)].filter(secret => secret !== "").sort((a, b) => b.length - a.length)
  return list.reduce((result, secret) => result.replaceAll(secret, "[redacted]"), text)
}

/** True for OpenCode WARN/ERROR or plugin-load failure lines; excludes noisy INFO watcher chatter. */
export function isWarnOrErrorLogLine(line: string, extraPattern?: RegExp): boolean {
  if (/\blevel=INFO\b/.test(line)) {
    if (extraPattern !== undefined && extraPattern.test(line) && !/message=(?:"watcher started"|watcher started)/.test(line)) {
      return true
    }
    return false
  }
  if (/\blevel=(ERROR|WARN)\b/.test(line)) return true
  if (/failed to load plugin/i.test(line)) return true
  if (extraPattern !== undefined && extraPattern.test(line)) return true
  return false
}

export function filterFailureLogs(
  logs: string,
  options: {
    readonly secrets?: Iterable<string>
    readonly maxLines?: number
    readonly extraPattern?: RegExp
  } = {},
): string {
  const redacted = options.secrets !== undefined ? redactSecrets(logs, options.secrets) : logs
  const maxLines = options.maxLines !== undefined ? options.maxLines : DEFAULT_FAILURE_LOG_LINES
  return redacted
    .split("\n")
    .filter(line => isWarnOrErrorLogLine(line, options.extraPattern))
    .slice(-maxLines)
    .join("\n")
}

export async function persistFailureLog(
  logs: string,
  options: {
    readonly label: string
    readonly secrets?: Iterable<string>
    readonly directory?: string
  },
): Promise<string> {
  const baseDir = options.directory !== undefined
    ? options.directory
    : DEFAULT_FAILURE_LOG_DIR
  const stripped = options.label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "")
  const safeLabel = stripped === "" ? "v2-server" : stripped
  const filename = `${safeLabel}-${randomUUID().slice(0, 8)}.log`
  const fullPath = join(baseDir, filename)
  const content = options.secrets !== undefined ? redactSecrets(logs, options.secrets) : logs
  await mkdir(baseDir, { recursive: true })
  await writeFile(fullPath, content, "utf8")
  return fullPath
}

/**
 * Formats a smoke failure with the assertion/error FIRST, followed by filtered WARN/ERROR
 * server lines and the path to the persisted full server log.
 */
export function formatFailureReport(
  error: unknown,
  logs: string,
  options: {
    readonly label?: string
    readonly logFile?: string
    readonly secrets?: Iterable<string>
    readonly maxLines?: number
    readonly extraPattern?: RegExp
  } = {},
): string {
  const sections: string[] = []
  const errorText = error instanceof Error
    ? (error.stack !== undefined ? error.stack : `${error.name}: ${error.message}`)
    : String(error)
  sections.push(errorText)

  const filtered = filterFailureLogs(logs, {
    secrets: options.secrets,
    maxLines: options.maxLines,
    extraPattern: options.extraPattern,
  })
  const heading = options.label !== undefined
    ? `--- Filtered server logs [${options.label}] (WARN/ERROR) ---`
    : "--- Filtered server logs (WARN/ERROR) ---"
  if (filtered !== "") {
    sections.push(`${heading}\n${filtered}`)
  } else {
    sections.push(`${heading}\n(no WARN/ERROR lines captured)`)
  }
  if (options.logFile !== undefined) {
    sections.push(`Full server log saved to: ${options.logFile}`)
  }
  return sections.join("\n\n")
}

export type HarnessModuleSpec = {
  readonly packageName?: string
  readonly source: string
  readonly files?: Readonly<Record<string, string>>
}

export type HarnessServerPaths = {
  readonly temp: string
  readonly home: string
  readonly workspace: string
  readonly configDir: string
  readonly configFile: string
  readonly dbPath: string
  readonly moduleUrl: (name: string) => string
}

export type V2ServerOptions = {
  readonly name?: string
  readonly prefix?: string
  readonly binaryPath?: string
  /** Managed `serve --service` resumes suspended sessions across restarts and writes `service*.json`. */
  readonly managed?: boolean
  /** Override the server working directory (defaults to `<temp>/workspace`, or a custom subpath). */
  readonly workspaceSubpath?: string
  /** Existing isolated temp root to reuse instead of creating a new one. */
  readonly tempRoot?: string
  /** Delete tempRoot on close (defaults to true when harness created tempRoot, false if caller passed tempRoot). */
  readonly cleanupTemp?: boolean
  /** Optional local plugin modules written under `<temp>/modules/<name>/`. */
  readonly modules?: (paths: HarnessServerPaths) => Readonly<Record<string, string | HarnessModuleSpec>>
  /** Global config written to `<temp>/config/opencode/opencode.json`. */
  readonly config?: Record<string, unknown> | ((paths: HarnessServerPaths) => Record<string, unknown>)
  /** Optional project config written to `<workspace>/opencode.json`. */
  readonly projectConfig?: Record<string, unknown> | ((paths: HarnessServerPaths) => Record<string, unknown>)
  /** Disable project config discovery (`OPENCODE_DISABLE_PROJECT_CONFIG=1`). */
  readonly disableProjectConfig?: boolean
  /** Plugin IDs that must report `active` before `start()` resolves. */
  readonly pluginIDs?: readonly string[]
  /** Extra secrets redacted from logs and errors. */
  readonly secrets?: readonly string[]
  /** Watchdog timeout in milliseconds before hard-killing the disposable server. */
  readonly watchdogMs?: number
  readonly terminateGraceMs?: number
  readonly startTimeoutMs?: number
  readonly apiTimeoutMs?: number
  readonly failureLogDir?: string
  /** If false, create paths/config without launching the process yet. Defaults to true. */
  readonly autoStart?: boolean
  /** Optional hook run after the server starts (including after every restart). */
  readonly onStarted?: (info: { readonly pid: number; readonly url: string; readonly password: string; readonly version: string }) => void | Promise<void>
}

export type V2Server = {
  readonly name: string
  readonly binary: string
  readonly version: string
  readonly temp: string
  readonly home: string
  readonly workspace: string
  readonly configDir: string
  readonly configFile: string
  readonly dbPath: string
  readonly env: NodeJS.ProcessEnv
  readonly moduleUrl: (name: string) => string
  readonly pid: number | undefined
  readonly url: string
  readonly password: string
  readonly client: HarnessClient
  readonly logs: string
  readonly alive: () => boolean
  readonly assertRunning: (label?: string) => void
  readonly configure: (config: Record<string, unknown>) => Promise<void>
  readonly writeRegistrationFile: (filePath: string, overrides?: { readonly url?: string }) => Promise<void>
  readonly start: () => Promise<void>
  readonly stop: (options?: { readonly force?: boolean }) => Promise<boolean>
  readonly restart: (options?: { readonly afterStop?: () => void | Promise<void>; readonly force?: boolean }) => Promise<void>
  readonly close: () => Promise<void>
  readonly persistLog: (label?: string) => Promise<string>
  readonly reportFailure: (error: unknown, options?: { readonly maxLines?: number; readonly extraPattern?: RegExp }) => Promise<string>
}

export function basicAuthToken(password: string, username = "opencode"): string {
  return Buffer.from(`${username}:${password}`).toString("base64")
}

function addPasswordSecrets(secrets: Set<string>, password: string): void {
  if (password === "") return
  secrets.add(password)
  secrets.add(basicAuthToken(password))
}

/** Windows variables that programs need to start and that hold no user data. */
const WINDOWS_SYSTEM_VARIABLES = ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PATHEXT"]

/** The host variables a disposable server starts with, pointing its home and temporary folders into the sandbox. */
export function sandboxHostEnvironment(options: {
  readonly temp: string
  readonly home: string
  readonly managed: boolean
  readonly env?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
}): NodeJS.ProcessEnv {
  const { temp, home, managed, env = process.env, platform = process.platform } = options
  if (platform !== "win32") return { PATH: env.PATH, HOME: home, TMPDIR: managed ? posix.join(temp, "tmp") : tmpdir() }

  const inherited = Object.fromEntries(Object.entries(env)
    .map(([name, value]) => [name.toUpperCase(), value] as const)
    .filter(([name]) => name === "PATH" || WINDOWS_SYSTEM_VARIABLES.includes(name)))
  const tmp = win32.join(temp, "tmp")
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    APPDATA: win32.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: win32.join(home, "AppData", "Local"),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp,
    // Empty rather than absent: libuv copies missing profile variables from the parent process.
    HOMEDRIVE: "",
    HOMEPATH: "",
  }
}

/** Signals a child, or on Windows ends its process tree. Returns true when that was a forced kill rather than a request to exit. */
export function signalChild(child: ChildProcess, signal: NodeJS.Signals): boolean {
  const pid = child.pid
  if (pid === undefined) return false
  const forced = process.platform === "win32" || signal === "SIGKILL"
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", timeout: 5000 })
      return forced
    } catch {
      // Process may already have exited or taskkill may be unavailable; fall through to child.kill.
    }
  }
  try {
    child.kill(signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
  }
  return forced
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

export async function startV2Server(options: V2ServerOptions = {}): Promise<V2Server> {
  const name = options.name !== undefined ? options.name : "v2"
  const managed = options.managed === true
  const binary = resolveV2Binary({ binaryPath: options.binaryPath })
  const ownedTemp = options.tempRoot === undefined
  const cleanupTemp = options.cleanupTemp !== undefined ? options.cleanupTemp : ownedTemp
  const prefix = options.prefix !== undefined ? options.prefix : `v2-${name}-`
  let temp: string
  if (options.tempRoot !== undefined) {
    temp = await realpath(options.tempRoot)
  } else {
    const tempParent = join(tmpdir(), "opencode")
    await mkdir(tempParent, { recursive: true })
    temp = await realpath(await mkdtemp(join(tempParent, prefix)))
  }

  const home = join(temp, "home")
  const workspace = options.workspaceSubpath !== undefined
    ? (isAbsolute(options.workspaceSubpath) ? options.workspaceSubpath : join(temp, options.workspaceSubpath))
    : join(temp, "workspace")
  const configDir = join(temp, "config/opencode")
  const configFile = join(configDir, "opencode.json")
  const moduleDir = (moduleName: string) => join(temp, "modules", moduleName)
  const moduleUrl = (moduleName: string) => pathToFileURL(moduleDir(moduleName)).href

  const env = isolatedEnvironment(
    sandboxHostEnvironment({ temp, home, managed }),
    temp,
  )
  env.OPENCODE_DISABLE_MODELS_FETCH = "1"
  if (options.disableProjectConfig === true) {
    assert.equal(options.projectConfig, undefined, "disableProjectConfig cannot be combined with projectConfig")
    env.OPENCODE_DISABLE_PROJECT_CONFIG = "1"
  }
  const dbPath = env.OPENCODE_DB!
  for (const dir of [home, join(temp, "tmp"), env.APPDATA, env.LOCALAPPDATA]) {
    if (dir !== undefined) await mkdir(dir, { recursive: true })
  }
  const version = readBinaryVersion(binary, env)
  const launch = resolveCliLaunch(
    binary,
    ["serve", ...(managed ? ["--service"] : []), "--hostname", "127.0.0.1", "--port", "0", "--print-logs"],
    { env },
  )

  let currentPassword = managed ? "" : randomUUID()
  const secrets = new Set<string>(options.secrets !== undefined ? options.secrets : [])
  if (!managed) {
    env.OPENCODE_PASSWORD = currentPassword
    addPasswordSecrets(secrets, currentPassword)
  }
  const redact = (text: string) => redactSecrets(text, secrets)

  const paths: HarnessServerPaths = {
    temp,
    home,
    workspace,
    configDir,
    configFile,
    dbPath,
    moduleUrl,
  }

  let child: ChildProcess | undefined
  // The server's own PID once registered; differs from the child's when a wrapper started it.
  let serverPid: number | undefined
  let earlierRegistrations = new Set<string>()
  let childError: Error | undefined
  let currentUrl: string | undefined
  let currentClient: HarnessClient | undefined
  let logs = ""
  let runs = 0
  let closing: Promise<void> | undefined

  const alive = () => child !== undefined && child.pid !== undefined && child.exitCode === null && child.signalCode === null

  const terminateGraceMs = options.terminateGraceMs !== undefined ? options.terminateGraceMs : DEFAULT_TERMINATE_GRACE_MS
  const watchdogMs = options.watchdogMs !== undefined ? options.watchdogMs : DEFAULT_WATCHDOG_MS
  const startTimeoutMs = options.startTimeoutMs !== undefined ? options.startTimeoutMs : 30_000

  let watchdogForce: NodeJS.Timeout | undefined
  const watchdog = setTimeout(() => {
    if (!alive()) return
    const proc = child!
    signalChild(proc, "SIGTERM")
    watchdogForce = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        signalChild(proc, "SIGKILL")
      }
    }, terminateGraceMs)
    watchdogForce.unref()
  }, watchdogMs)
  watchdog.unref()

  const onProcessExit = () => {
    if (alive()) {
      try { signalChild(child!, "SIGKILL") } catch {}
    }
    if (cleanupTemp) {
      try { rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch {}
    }
  }
  process.once("exit", onProcessExit)

  function assertRunning(label?: string): void {
    if (childError !== undefined) throw childError
    if (!alive()) {
      const detail = `code=${String(child?.exitCode)}, signal=${String(child?.signalCode)}`
      throw new Error(
        label !== undefined
          ? `Disposable V2 server (${name}) exited while waiting for ${label} (${detail})`
          : `Disposable V2 server (${name}) is not running (${detail})`,
      )
    }
  }

  type Registration = { readonly pid: number; readonly url: string; readonly password: string }

  async function readRegistrations(): Promise<Registration[]> {
    const stateDir = join(env.XDG_STATE_HOME!, "opencode")
    if (!existsSync(stateDir)) return []
    const found: Registration[] = []
    for (const file of await readdir(stateDir)) {
      if (!/^service.*\.json$/.test(file)) continue
      const text = await readFile(join(stateDir, file), "utf8")
      if (!text.trimEnd().endsWith("}")) continue
      const record = JSON.parse(text) as { pid?: number; url?: string; password?: string }
      if (typeof record.pid === "number" && typeof record.url === "string" && typeof record.password === "string") {
        found.push({ pid: record.pid, url: record.url.replace(/\/$/, ""), password: record.password })
      }
    }
    return found
  }

  const registrationKey = (record: Registration) => `${record.pid} ${record.url}`

  async function readManagedRegistration(): Promise<Registration | undefined> {
    // A wrapped server registers its own PID, so accept any live one that this run added to the private state folder.
    return (await readRegistrations()).find(record => record.pid === child?.pid
      || (!launch.direct && !earlierRegistrations.has(registrationKey(record)) && processExists(record.pid)))
  }

  /** Resolves true when the server exited by itself, false when it was killed. Windows always kills: it has no graceful signal. */
  async function stop(stopOptions: { readonly force?: boolean } = {}): Promise<boolean> {
    currentClient?.close()
    currentClient = undefined
    currentUrl = undefined
    serverPid = undefined
    if (!alive()) {
      child = undefined
      return true
    }
    const proc = child!
    const exited = once(proc, "exit")
    let forced = false
    if (stopOptions.force === true) {
      forced = signalChild(proc, "SIGKILL")
      await exited
    } else {
      forced = signalChild(proc, "SIGTERM")
      const forceTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          forced = true
          signalChild(proc, "SIGKILL")
        }
      }, terminateGraceMs)
      try {
        await exited
      } finally {
        clearTimeout(forceTimer)
      }
    }
    child = undefined
    return !forced
  }

  async function start(): Promise<void> {
    assert.ok(!alive(), `Disposable V2 server (${name}) is already running`)
    runs++
    logs += `\n--- run ${runs} ---\n`
    const logOffset = logs.length
    currentUrl = undefined
    childError = undefined
    serverPid = undefined
    if (managed && !launch.direct) earlierRegistrations = new Set((await readRegistrations()).map(registrationKey))

    const spawnEnv = { ...env }
    if (managed) delete spawnEnv.OPENCODE_PASSWORD

    // Keep disposable V2 servers in the probe's process group on POSIX so
    // verification-runner's process.kill(-pid, "SIGKILL") cleans up both on cancel/timeout.
    const proc = spawn(
      launch.command,
      launch.args,
      {
        cwd: workspace, env: spawnEnv, stdio: ["ignore", "pipe", "pipe"], detached: false,
        windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments,
      },
    )
    child = proc
    proc.on("error", error => {
      childError = error
      logs += `${String(error)}\n`
    })
    for (const stream of [proc.stdout!, proc.stderr!]) {
      stream.setEncoding("utf8")
      stream.on("data", (chunk: string) => {
        const next = logs.slice(logOffset) + chunk
        logs = logs.slice(0, logOffset) + (next.length > DEFAULT_MAX_LOG_BYTES ? next.slice(-DEFAULT_MAX_LOG_BYTES) : next)
      })
    }

    const deadline = Date.now() + startTimeoutMs
    while (Date.now() < deadline && currentUrl === undefined) {
      assertRunning(managed ? "service registration" : "server startup")
      if (!managed) {
        const match = /http:\/\/127\.0\.0\.1:\d+(?=\D|$)/.exec(logs.slice(logOffset))
        if (match !== null) {
          currentUrl = match[0]
          break
        }
      } else {
        const reg = await readManagedRegistration()
        if (reg !== undefined) {
          currentUrl = reg.url
          currentPassword = reg.password
          serverPid = reg.pid
          addPasswordSecrets(secrets, currentPassword)
          break
        }
      }
      await delay(50)
    }

    if (currentUrl === undefined) {
      throw new Error(`Disposable V2 server (${name}) did not report a loopback URL within ${startTimeoutMs}ms`)
    }

    currentClient = new HarnessClient({
      url: currentUrl,
      directory: workspace,
      password: currentPassword,
      timeoutMs: options.apiTimeoutMs,
      redact,
    })

    if (options.pluginIDs !== undefined && options.pluginIDs.length > 0) {
      await currentClient.waitForPlugins(options.pluginIDs, {
        timeoutMs: startTimeoutMs,
        checkError: () => assertRunning("plugin activation"),
      })
    } else if (managed) {
      // Wait for managed service HTTP readiness even when no specific pluginIDs were requested.
      const readyDeadline = Date.now() + startTimeoutMs
      while (Date.now() < readyDeadline) {
        assertRunning("managed service readiness")
        try {
          await currentClient.plugin.list()
          break
        } catch (error) {
          if (!(error instanceof HarnessHttpError && error.status === 503)) throw error
        }
        await delay(50)
      }
    }

    if (options.onStarted !== undefined) {
      await options.onStarted({ pid: serverPid !== undefined ? serverPid : proc.pid!, url: currentUrl, password: currentPassword, version })
    }
  }

  async function restart(restartOptions: { readonly afterStop?: () => void | Promise<void>; readonly force?: boolean } = {}): Promise<void> {
    await stop({ force: restartOptions.force })
    if (restartOptions.afterStop !== undefined) await restartOptions.afterStop()
    await start()
  }

  async function configure(config: Record<string, unknown>): Promise<void> {
    await writeFile(configFile, JSON.stringify(config), "utf8")
  }

  async function writeRegistrationFile(filePath: string, overrides: { readonly url?: string } = {}): Promise<void> {
    assert.ok(child?.pid !== undefined && currentUrl !== undefined, `Server (${name}) must be started before writing registration file`)
    await writeFile(
      filePath,
      JSON.stringify({
        version,
        pid: serverPid !== undefined ? serverPid : child.pid,
        url: overrides.url !== undefined ? overrides.url : currentUrl,
        password: currentPassword,
      }),
      { mode: 0o600 },
    )
  }

  function close(): Promise<void> {
    if (closing !== undefined) return closing
    closing = (async () => {
      clearTimeout(watchdog)
      if (watchdogForce !== undefined) clearTimeout(watchdogForce)
      try {
        await stop()
      } finally {
        if (cleanupTemp) {
          await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
        }
        process.removeListener("exit", onProcessExit)
      }
    })()
    return closing
  }

  async function persistLog(label = name): Promise<string> {
    return await persistFailureLog(logs, {
      label,
      secrets,
      directory: options.failureLogDir,
    })
  }

  async function reportFailure(
    error: unknown,
    reportOptions: { readonly maxLines?: number; readonly extraPattern?: RegExp } = {},
  ): Promise<string> {
    const logFile = await persistLog(name)
    const formatted = formatFailureReport(error, logs, {
      label: name,
      logFile,
      secrets,
      maxLines: reportOptions.maxLines,
      extraPattern: reportOptions.extraPattern,
    })
    console.error(formatted)
    return logFile
  }

  try {
    for (const dir of [workspace, configDir]) {
      await mkdir(dir, { recursive: true })
    }
    if (options.modules !== undefined) {
      for (const [modName, entry] of Object.entries(options.modules(paths))) {
        const dir = moduleDir(modName)
        await mkdir(dir, { recursive: true })
        const spec: HarnessModuleSpec = typeof entry === "string" ? { source: entry } : entry
        await writeFile(
          join(dir, "package.json"),
          JSON.stringify({
            name: spec.packageName !== undefined ? spec.packageName : `harness-probe-${modName}`,
            private: true,
            type: "module",
            exports: "./index.ts",
          }),
        )
        if (spec.files !== undefined) {
          for (const [fileName, content] of Object.entries(spec.files)) {
            await writeFile(join(dir, fileName), content)
          }
        }
        await writeFile(join(dir, "index.ts"), spec.source)
      }
    }
    if (options.config !== undefined) {
      const data = typeof options.config === "function" ? options.config(paths) : options.config
      await configure(data)
    }
    if (options.projectConfig !== undefined) {
      const data = typeof options.projectConfig === "function" ? options.projectConfig(paths) : options.projectConfig
      await writeFile(join(workspace, "opencode.json"), JSON.stringify(data), "utf8")
    }

    if (options.autoStart !== false) {
      await start()
    }

    return {
      name,
      binary,
      version,
      temp,
      home,
      workspace,
      configDir,
      configFile,
      dbPath,
      env,
      moduleUrl,
      get pid() { return serverPid !== undefined ? serverPid : child?.pid },
      get url() {
        assert.ok(currentUrl !== undefined, `Disposable V2 server (${name}) is not started`)
        return currentUrl
      },
      get password() { return currentPassword },
      get client() {
        assert.ok(currentClient !== undefined, `Disposable V2 server (${name}) is not started`)
        return currentClient
      },
      get logs() { return logs },
      alive,
      assertRunning,
      configure,
      writeRegistrationFile,
      start,
      stop,
      restart,
      close,
      persistLog,
      reportFailure,
    }
  } catch (error) {
    if (logs !== "") {
      await reportFailure(error).catch(() => {})
    }
    await close()
    throw error
  }
}

/**
 * Convenience helper to poll a local predicate (e.g., disk state or mock provider count)
 * with immediate error surfacing and a clean timeout message.
 */
export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options: {
    readonly label: string
    readonly timeoutMs?: number
    readonly intervalMs?: number
    readonly checkError?: () => void
  },
): Promise<void> {
  const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 20_000
  const intervalMs = options.intervalMs !== undefined ? options.intervalMs : 50
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    options.checkError?.()
    if (await predicate()) return
    await delay(intervalMs)
  }
  options.checkError?.()
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${options.label}`)
}
