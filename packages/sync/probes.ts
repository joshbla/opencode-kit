import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs"
import { dirname, join, posix, win32 } from "node:path"
import { serverOptions, type ServerOptions } from "@opencode-kit/core/service-http"
import type { CompileProbes, Surface } from "./engine/index.ts"
import { assertPathOutsideSecrets } from "./state.ts"

// ---- Programs and secrets ----

export type HostProbesOptions = {
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  /** Searched instead of PATH. */
  readonly pathDirs?: readonly string[]
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)
const pathsOf = (platform: NodeJS.Platform) => platform === "win32" ? win32 : posix

/** Windows variable names ignore case. */
function variable(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name]
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1]
}

const WINDOWS_LAUNCHABLE_EXTENSIONS = new Set([".exe", ".com", ".cmd", ".bat"])
const DEFAULT_WINDOWS_PATHEXT = [".com", ".exe", ".bat", ".cmd"] as const

export function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false
    if (platform === "win32") {
      return WINDOWS_LAUNCHABLE_EXTENSIONS.has(win32.extname(filePath).toLowerCase())
    }
    accessSync(filePath, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The absolute path of a program, or undefined. Relative PATH entries are ignored: they depend on the current folder. */
export function resolveOnPath(name: string, options: HostProbesOptions = {}): string | undefined {
  const { platform = process.platform, env = process.env } = options
  const native = pathsOf(platform)
  if (name === "" || /[\\/]/.test(name)) return undefined
  const search = options.pathDirs === undefined ? variable(env, "PATH", platform)?.split(native.delimiter) : options.pathDirs
  if (search === undefined) return undefined
  let names = [name]
  if (platform === "win32") {
    const configured = variable(env, "PATHEXT", platform)
    const filtered = (configured === undefined || configured.trim() === "" ? DEFAULT_WINDOWS_PATHEXT.join(";") : configured)
      .split(";")
      .map(extension => extension.trim().toLowerCase())
      .filter(extension => WINDOWS_LAUNCHABLE_EXTENSIONS.has(extension))
    const extensions = filtered.length > 0 ? filtered : [...DEFAULT_WINDOWS_PATHEXT]
    // Only launchable Windows extensions (.exe, .com, .cmd, .bat) can be executed directly on Windows.
    if (!WINDOWS_LAUNCHABLE_EXTENSIONS.has(win32.extname(name).toLowerCase())) {
      names = extensions.map(extension => `${name}${extension}`)
    }
  }
  for (const entry of search) {
    const directory = platform === "win32" ? entry.trim().replace(/^"(.*)"$/, "$1") : entry
    if (!native.isAbsolute(directory)) continue
    for (const candidate of names) {
      const path = native.join(directory, candidate)
      if (isExecutableFile(path, platform)) return path
    }
  }
  return undefined
}

/** Looks only at the file's type and size; its contents are never read. */
export function hasNonEmptySecretFile(filePath: string): boolean {
  try {
    const info = statSync(filePath)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

export function createHostProbes(options: HostProbesOptions = {}): CompileProbes {
  const { platform = process.platform } = options
  return {
    hasBinary: path => isExecutableFile(path, platform),
    resolveBinary: name => resolveOnPath(name, options),
    hasSecret: hasNonEmptySecretFile,
  }
}

/** Names of the nonempty files in `<configDir>/secrets`, never their contents. */
export function listPresentSecrets(configDir: string): readonly string[] {
  const directory = join(configDir, "secrets")
  if (!existsSync(directory)) return []
  return readdirSync(directory).filter(name => !name.startsWith(".") && hasNonEmptySecretFile(join(directory, name))).sort()
}

/** Desktop when the app is installed. Linux has no fixed install location, so there a local graphical session counts. */
export function detectSurface(options: { readonly platform?: NodeJS.Platform; readonly env?: NodeJS.ProcessEnv; readonly appExists?: (p: string) => boolean } = {}): Surface {
  const { platform = process.platform, env = process.env, appExists = existsSync } = options
  if (platform === "darwin") return appExists("/Applications/OpenCode.app") ? "desktop" : "headless"
  if (platform === "win32") {
    const local = variable(env, "LOCALAPPDATA", platform)
    if (local === undefined) return "headless"
    const dir = win32.join(local, "Programs", "@opencode-aidesktop")
    return appExists(win32.join(dir, "opencode-desktop.exe")) || appExists(win32.join(dir, "OpenCode.exe")) ? "desktop" : "headless"
  }
  const set = (name: string) => env[name] !== undefined && env[name] !== ""
  return (set("DISPLAY") || set("WAYLAND_DISPLAY")) && !set("SSH_CONNECTION") && !set("SSH_TTY") ? "desktop" : "headless"
}

// ---- The running service ----

export type BusySessionModel = {
  readonly sessionID: string
  readonly providerID: string | null
  readonly modelID?: string
  readonly error?: string
}

export type LiveServiceStatus =
  | {
    readonly state: "running"
    readonly url: string
    readonly pid: number
    readonly version: string
    readonly busySessions: readonly string[]
    /** Populated only when `includeBusySessionModels` is requested. */
    readonly busySessionModels?: readonly BusySessionModel[]
    /** Null unless asked for and answered. */
    readonly plugins: readonly unknown[] | null
    readonly pluginsError?: string
  }
  | { readonly state: "not-running"; readonly reason: string }
  | { readonly state: "unreachable"; readonly url?: string; readonly pid?: number; readonly reason: string }
export type ProbeLiveServiceOptions = {
  readonly stateDir: string
  readonly checkoutDir: string
  readonly configDir?: string
  readonly registrationFile?: string
  readonly timeoutMs?: number
  readonly fetchImpl?: typeof fetch
  readonly isPidAlive?: (pid: number) => boolean
  readonly includePlugins?: boolean
  readonly includeBusySessionModels?: boolean
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Any other refusal, such as EPERM, means the process exists.
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

function extractModelRef(value: unknown): { readonly providerID: string; readonly modelID?: string } | null {
  if (!isObject(value)) return null
  const providerID = typeof value.providerID === "string" ? value.providerID.trim() : ""
  if (providerID === "") return null
  const modelID = typeof value.id === "string" && value.id.trim() !== "" ? value.id.trim() : undefined
  return modelID !== undefined ? { providerID, modelID } : { providerID }
}

function parseActiveSessionEntry(sessionID: string, value: unknown): boolean {
  if (sessionID.trim().length === 0) {
    throw new Error("GET /api/session/active returned an empty session ID")
  }
  if (value === true) return true
  if (value === false || value === null) return false
  if (isObject(value)) {
    if (value.type === "running") return true
    if (value.type === "idle") return false
  }
  throw new Error(`GET /api/session/active returned malformed status entry for session ${JSON.stringify(sessionID)}`)
}

/**
 * Asks the registered service which sessions are busy, over loopback HTTP only. `opencode api` is never used, because it
 * restarts a service it cannot reach. Anything short of a clear answer is `unreachable`, never "idle".
 */
export async function probeLiveService(options: ProbeLiveServiceOptions): Promise<LiveServiceStatus> {
  const { registrationFile = join(options.stateDir, "service.json"), timeoutMs = 2500, fetchImpl = fetch, isPidAlive: checkPidAlive = isPidAlive } = options
  const regStat = lstatSync(registrationFile, { throwIfNoEntry: false })
  if (regStat === undefined) return { state: "not-running", reason: "No service is registered" }
  if (regStat.isSymbolicLink() || !regStat.isFile()) {
    return { state: "unreachable", reason: "Refusing to read service registration: path is a symlink or not a regular file" }
  }
  const parentStat = lstatSync(dirname(registrationFile), { throwIfNoEntry: false })
  if (parentStat?.isSymbolicLink() === true) {
    return { state: "unreachable", reason: "Refusing to read service registration through a symlinked directory" }
  }
  if (options.configDir !== undefined) {
    try {
      assertPathOutsideSecrets(registrationFile, options.configDir)
    } catch (error) {
      return { state: "unreachable", reason: messageOf(error) }
    }
  }
  let source: string
  try {
    source = readFileSync(registrationFile, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "not-running", reason: "No service is registered" }
    return { state: "unreachable", reason: `The service registration cannot be read (${(error as NodeJS.ErrnoException).code})` }
  }
  let registration: unknown
  // The parser's own message can quote the file, which holds the service password.
  try { registration = JSON.parse(source) } catch { return { state: "unreachable", reason: "The service registration is not valid JSON" } }
  if (!isObject(registration)) return { state: "unreachable", reason: "The service registration is not an object" }
  const { pid, version, url: address, password } = registration
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return { state: "unreachable", reason: "The service registration has no valid pid" }
  if (!checkPidAlive(pid)) return { state: "not-running", reason: `The registered service (pid ${pid}) has exited` }
  if (typeof version !== "string" || version === "") return { state: "unreachable", pid, reason: "The service registration has no version" }

  let server: ServerOptions
  try {
    server = serverOptions({ server: { url: address, auth: password === undefined ? { type: "none" } : { type: "basic", username: "opencode", password } } }, "oc-sync")
  } catch (error) {
    return { state: "unreachable", pid, reason: messageOf(error) }
  }
  const { url } = server
  const headers: Record<string, string> = { "x-opencode-directory": options.checkoutDir }
  if (server.auth.type === "basic") headers.authorization = `Basic ${Buffer.from(`${server.auth.username}:${server.auth.password}`).toString("base64")}`
  const get = async (path: string): Promise<unknown> => {
    const response = await fetchImpl(new URL(path, url), { method: "GET", headers, redirect: "error", signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) throw new Error(`GET ${path} answered HTTP ${response.status}`)
    return await response.json()
  }
  const listPlugins = async (): Promise<{ plugins: readonly unknown[] | null; pluginsError?: string }> => {
    if (options.includePlugins !== true) return { plugins: null }
    try {
      const body = await get("/api/plugin")
      const plugins = isObject(body) ? body.data : body
      return Array.isArray(plugins) ? { plugins } : { plugins: null, pluginsError: "GET /api/plugin returned no plugin list" }
    } catch (error) {
      return { plugins: null, pluginsError: messageOf(error) }
    }
  }
  const probeBusySessionModel = async (sessionID: string): Promise<BusySessionModel> => {
    const encodedID = encodeURIComponent(sessionID)
    try {
      const infoBody = await get(`/api/session/${encodedID}`)
      const info = isObject(infoBody) && isObject(infoBody.data) ? infoBody.data : null
      if (info === null) {
        return { sessionID, providerID: null, error: `GET /api/session/${encodedID} returned no session object` }
      }
      const direct = extractModelRef(info.model)
      if (direct !== null) {
        return { sessionID, ...direct }
      }
      // Sessions running on a default model without an explicit model selection may omit `Session.Info.model`;
      // fall back to active context messages, inspecting ONLY assistant replies after the latest user message
      // (current turn only — never fall back to an earlier turn's assistant model).
      const contextBody = await get(`/api/session/${encodedID}/context`)
      const messages = isObject(contextBody) && Array.isArray(contextBody.data) ? contextBody.data : null
      if (messages !== null) {
        let lastTurnBoundaryIdx = -1
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const entry = messages[i]
          if (
            isObject(entry) &&
            (entry.type === "user" || entry.type === "synthetic" || entry.type === "idle")
          ) {
            lastTurnBoundaryIdx = i
            break
          }
        }
        if (lastTurnBoundaryIdx >= 0) {
          for (let i = messages.length - 1; i > lastTurnBoundaryIdx; i -= 1) {
            const entry = messages[i]
            if (!isObject(entry) || entry.type !== "assistant") continue
            const ref = extractModelRef(entry.model)
            if (ref !== null) return { sessionID, ...ref }
          }
        }
      }
      return { sessionID, providerID: null, error: "Session has no active model providerID" }
    } catch (error) {
      return { sessionID, providerID: null, error: redactDiagnosticText(messageOf(error)) }
    }
  }
  try {
    const [body, plugins] = await Promise.all([get("/api/session/active"), listPlugins()])
    if (!isObject(body) || !isObject(body.data)) throw new Error("GET /api/session/active returned no session map")
    const busySessions = Object.entries(body.data)
      .filter(([id, value]) => parseActiveSessionEntry(id, value))
      .map(([id]) => id)
      .sort()
    if (options.includeBusySessionModels === true) {
      const busySessionModels = await Promise.all(busySessions.map(probeBusySessionModel))
      return { state: "running", url, pid, version, busySessions, busySessionModels, ...plugins }
    }
    return { state: "running", url, pid, version, busySessions, ...plugins }
  } catch (error) {
    return { state: "unreachable", url, pid, reason: messageOf(error) }
  }
}

// ---- The service log ----

export type LogTailResult = {
  readonly exists: boolean
  readonly path: string
  /** Null when the last start is older than the part that was read; every line read then follows it. */
  readonly bootLine: string | null
  /** The most recent problems since that start, oldest first. */
  readonly errorLines: readonly string[]
  readonly linesScanned: number
}

const REDACTED = "[REDACTED]"
const SECRET_NAME = "(?:api[_-]?key|token|password|secret|user[_-]?key|app[_-]?token)"
const REDACTIONS: readonly (readonly [RegExp, string])[] = [
  [/(\bauthorization["'\\]*\s*[:=]\s*["'\\]*(?:(?:Bearer|Basic|Token)\s+)?)[^\s"'\\,;]+/gi, `$1${REDACTED}`],
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, `$1${REDACTED}`],
  // The password in a URL's user:password@ part.
  [/(:\/\/[^\s/:@"']*:)[^\s/@"']+@/g, `$1${REDACTED}@`],
  [/(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{12,}|sk-(?:ant|or)-[A-Za-z0-9_-]{10,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sbp_[A-Za-z0-9]{20,}|lin_api_[A-Za-z0-9]{16,})/g, REDACTED],
  // A quoted value, up to the same quote that opened it: a log line can hold JSON whose own quotes are escaped.
  [new RegExp(`(${SECRET_NAME}(?:\\\\*["'])?\\s*[:=]\\s*(\\\\*["']))(?:(?!\\2)(?:\\\\.|[^\\\\]))+`, "gis"), `$1${REDACTED}`],
  [/((?:api[_-]?key|token|secret|password)=)[^&\s"']+/gi, `$1${REDACTED}`],
]

/** Removes credentials from text that will be shown to a person. */
export function redactDiagnosticText(text: string): string {
  return REDACTIONS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text)
}

const MAX_LINE = 600
const shorten = (line: string) => line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}...` : line
/** Redacted before it is shortened, since a credential cut in half would no longer be recognized. */
const printable = (line: string) => shorten(redactDiagnosticText(line))

/** The quoted `message` field, or the whole line when it has none. Other fields can quote a user's text or a URL. */
function logMessage(line: string): string {
  const match = /(?:^|\s)message=(?:"((?:[^"\\]|\\.)*)"|(\S+))/.exec(line)
  return match === null ? line : match[1] === undefined ? match[2] : match[1]
}

function isBoot(line: string): boolean {
  const message = logMessage(line)
  if (message === "cli starting") return /\sargs="?\[\\?"serve\\?"/.test(line)
  return /^(?:opencode )?server (?:listening|started)\b|^starting server\b/i.test(message)
    || (message === line && /\bservice=server\b.*\b(?:listening|starting|started)\b|\bopencode serve\b|\bopencode server listening\b/i.test(line))
}

function isProblem(line: string): boolean {
  return /(?:^|\s)level=(?:ERROR|FATAL)\b|^(?:\[?\S+\]?\s+)?(?:ERROR|FATAL)\b/.test(line) || /plugin.*fail|failed to load/i.test(logMessage(line))
}

export function readOpencodeLogTail(dataDir: string, options: { readonly maxBytes?: number; readonly maxErrors?: number; readonly configDir?: string } = {}): LogTailResult {
  const { maxBytes = 256 * 1024, maxErrors = 20, configDir } = options
  const logDir = join(dataDir, "log")
  const path = join(logDir, "opencode.log")
  const logDirStat = lstatSync(logDir, { throwIfNoEntry: false })
  if (logDirStat?.isSymbolicLink() === true) {
    throw new Error(`Refusing to read OpenCode log through symlinked directory ${logDir}`)
  }
  const pathStat = lstatSync(path, { throwIfNoEntry: false })
  if (pathStat === undefined) return { exists: false, path, bootLine: null, errorLines: [], linesScanned: 0 }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw new Error(`Refusing to read OpenCode log ${path}: path is a symlink or not a regular file`)
  }
  if (configDir !== undefined) {
    assertPathOutsideSecrets(path, configDir)
  }
  let file: number
  try {
    file = openSync(path, "r")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, path, bootLine: null, errorLines: [], linesScanned: 0 }
    throw error
  }
  let lines: string[]
  try {
    const { size } = fstatSync(file)
    const start = Math.max(0, size - maxBytes)
    const buffer = Buffer.alloc(size - start)
    let filled = 0
    while (filled < buffer.length) {
      const count = readSync(file, buffer, filled, buffer.length - filled, start + filled)
      if (count === 0) break
      filled += count
    }
    lines = buffer.toString("utf8", 0, filled).split(/\r?\n/)
    // The first line is usually cut off.
    if (start > 0) lines.shift()
  } finally {
    closeSync(file)
  }
  lines = lines.filter(line => line !== "")
  const boot = lines.findLastIndex(isBoot)
  const problems = lines.slice(boot + 1).filter(isProblem)
  return {
    exists: true, path, bootLine: boot === -1 ? null : printable(lines[boot]),
    errorLines: problems.slice(Math.max(0, problems.length - maxErrors)).map(printable), linesScanned: lines.length,
  }
}
