// Host-module-pure shared runtime primitives for OpenCode V2 plugins and tools.
// Imports only Node built-ins, relative modules, and erased `import type` references.
import { randomBytes } from "node:crypto"
import { lstatSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs"
import { homedir } from "node:os"
import { posix, win32 } from "node:path"
import type { SessionMessage } from "@opencode/schema/session-message"

export * from "./service-http.ts"
export * from "./ffmpeg.ts"

// ---- Host-independent MessageID ----

/** Branded OpenCode session message ID (`msg_...`), erased at runtime for host-module purity. */
export type MessageID = SessionMessage.ID

const ID_BODY_LENGTH = 26
const ID_TIME_HEX_LENGTH = 12
const ID_RANDOM_LENGTH = ID_BODY_LENGTH - ID_TIME_HEX_LENGTH
const ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

type MessageIDState = {
  lastTimestamp: number
  counter: number
}

/** Shared across separately imported copies so minted IDs stay strictly ascending process-wide. */
const MESSAGE_ID_STATE_KEY = Symbol.for("opencode-kit.message-id.v1")
const messageIDHost = globalThis as unknown as Record<symbol, MessageIDState | undefined>

function messageIDState(): MessageIDState {
  let state = messageIDHost[MESSAGE_ID_STATE_KEY]
  if (state === undefined) {
    state = { lastTimestamp: 0, counter: 0 }
    messageIDHost[MESSAGE_ID_STATE_KEY] = state
  }
  return state
}

/**
 * Mints a strictly ascending `msg_...` identifier matching OpenCode's exact `@opencode/schema/identifier` format:
 * `msg_` + 12 hex chars encoding 48-bit `(ms * 0x1000 + counter)` + 14 base62 random chars.
 * State lives on a process-global `Symbol.for` registry and clamps backward clock adjustments so IDs stay
 * strictly monotonically ascending across separately imported copies and clock steps.
 */
export function createMessageID(): MessageID {
  const state = messageIDState()
  const now = Date.now()
  if (now > state.lastTimestamp) {
    state.lastTimestamp = now
    state.counter = 1
  } else {
    state.counter += 1
    if (state.counter > 0xfff) {
      state.lastTimestamp += 1
      state.counter = 1
    }
  }
  const current = BigInt(state.lastTimestamp) * 0x1000n + BigInt(state.counter)
  const time = Array.from({ length: 6 }, (_, index) =>
    Number((current >> BigInt(40 - 8 * index)) & 0xffn)
      .toString(16)
      .padStart(2, "0"),
  ).join("")
  const bytes = randomBytes(ID_RANDOM_LENGTH)
  const suffix = Array.from(bytes, byte => ID_CHARS[byte % 62]).join("")
  return `msg_${time}${suffix}` as MessageID
}

/** Validates a session message ID (`msg_` plus non-empty suffix) and returns it branded as `MessageID`. */
export function parseMessageID(value: unknown): MessageID {
  if (typeof value !== "string" || !value.startsWith("msg_") || value.length <= 4) {
    throw new Error("Invalid session message ID: expected a string starting with \"msg_\" and a non-empty suffix")
  }
  return value as MessageID
}

// ---- Token accounting ----

export type TokenHistoryEntry = {
  readonly type: string
  readonly status?: string
  readonly time?: { readonly created?: unknown; readonly completed?: unknown }
  readonly error?: unknown
  readonly finish?: string
  readonly tokens?: unknown
}

/**
 * Sums normalized prompt-context tokens (`input + cache.read + cache.write`).
 * Returns `undefined` unless all three are safe non-negative integers whose sum is a positive safe integer.
 */
export function contextTokens(value: unknown): number | undefined {
  if (value === null || typeof value !== "object") return undefined
  const item = value as { input?: unknown; cache?: { read?: unknown; write?: unknown } | null }
  const values = [item.input, item.cache?.read, item.cache?.write]
  if (!values.every((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0)) return undefined
  const total = values.reduce((sum, v) => sum + v, 0)
  return total > 0 && Number.isSafeInteger(total) ? total : undefined
}

/** A finished step that made no model request (for example follow-on tool calls) records all-zero usage. */
function isRequestlessAssistant(entry: TokenHistoryEntry): boolean {
  if (entry.type !== "assistant" || entry.time?.completed === undefined || entry.error !== undefined) return false
  if (entry.tokens === null || typeof entry.tokens !== "object") return false
  const tokens = entry.tokens as {
    input?: unknown
    output?: unknown
    reasoning?: unknown
    cache?: { read?: unknown; write?: unknown } | null
  }
  return [tokens.input, tokens.output, tokens.reasoning, tokens.cache?.read, tokens.cache?.write].every(value => value === 0)
}

function isSuccessfulAssistant(entry: TokenHistoryEntry): boolean {
  return (
    entry.type === "assistant" &&
    entry.time?.completed !== undefined &&
    entry.error === undefined &&
    entry.finish !== "error" &&
    entry.finish !== "unknown" &&
    entry.finish !== "content-filter" &&
    contextTokens(entry.tokens) !== undefined
  )
}

/**
 * Returns context tokens from the latest non-requestless assistant step after the last completed compaction.
 * Returns `undefined` if no such step exists or if that latest step failed, is incomplete, or lacks valid usage.
 */
export function latestTokens(messages: readonly TokenHistoryEntry[]): number | undefined {
  const compacted = messages.findLastIndex(message => message.type === "compaction" && message.status === "completed")
  const previous = messages.slice(compacted + 1).findLast(message => message.type === "assistant" && !isRequestlessAssistant(message))
  return previous !== undefined && isSuccessfulAssistant(previous) ? contextTokens(previous.tokens) : undefined
}

// ---- Duration formatting ----

export type DurationStyle = "compact-hm" | "decimal-minutes" | "seconds-or-minutes"

function pluralUnit(value: number, name: string): string {
  return `${value} ${name}${value === 1 ? "" : "s"}`
}

/**
 * Formats a duration in milliseconds using an explicit display style:
 * - `"compact-hm"`: whole minutes / hours + minutes / days + hours (elapsed-time, cache-miss)
 * - `"decimal-minutes"`: one-decimal minutes clamped at zero, e.g. `"1.5 minutes"` (cache-expiry-alarm)
 * - `"seconds-or-minutes"`: rounded seconds below 120 s, otherwise rounded minutes (machine-load)
 */
export function formatDuration(ms: number, style: DurationStyle): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new RangeError(`Invalid duration in milliseconds: ${String(ms)}`)
  }
  const clamped = Math.max(0, ms)
  switch (style) {
    case "compact-hm": {
      const minutes = Math.floor(clamped / 60000)
      if (minutes < 60) return pluralUnit(minutes, "minute")
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return minutes % 60 === 0 ? pluralUnit(hours, "hour") : `${pluralUnit(hours, "hour")} ${pluralUnit(minutes % 60, "minute")}`
      const days = Math.floor(hours / 24)
      return hours % 24 === 0 ? pluralUnit(days, "day") : `${pluralUnit(days, "day")} ${pluralUnit(hours % 24, "hour")}`
    }
    case "decimal-minutes":
      return `${(clamped / 60000).toFixed(1)} minutes`
    case "seconds-or-minutes": {
      const seconds = Math.round(clamped / 1000)
      if (seconds < 120) return `${seconds} seconds`
      return `${Math.round(seconds / 60)} minutes`
    }
    default:
      throw new Error(`Unknown duration style: ${String(style)}`)
  }
}

// ---- Cross-platform XDG paths ----

export type XdgPaths = {
  readonly config: string
  readonly data: string
  readonly state: string
  readonly cache: string
  readonly database: string
}

function pathModuleFor(platform: NodeJS.Platform): typeof posix | typeof win32 {
  return platform === "win32" ? win32 : posix
}

function envAbsoluteDir(
  env: Readonly<NodeJS.ProcessEnv>,
  key: string,
  pathOps: typeof posix | typeof win32,
): string | undefined {
  const value = env[key]
  if (value === undefined) return undefined
  if (!pathOps.isAbsolute(value)) {
    throw new Error(`${key} must be an absolute path`)
  }
  return value
}

/**
 * Resolves OpenCode's default config, data, state, cache, and database paths across POSIX and Windows.
 * On all platforms (`darwin`, `linux`, `win32`, etc.), honors explicit `XDG_*_HOME` overrides and otherwise
 * defaults to `<home>/.config`, `<home>/.local/share`, `<home>/.local/state`, and `<home>/.cache`
 * (using native Windows separators on `win32`, matching `opencode debug paths`).
 * Appends `opencode` to each directory and fails closed on non-absolute `home` or environment overrides.
 */
export function resolveXdgPaths(
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): XdgPaths {
  const pathOps = pathModuleFor(platform)
  if (typeof home !== "string" || !pathOps.isAbsolute(home)) {
    throw new Error("resolveXdgPaths requires an absolute home directory")
  }

  const configBase = envAbsoluteDir(env, "XDG_CONFIG_HOME", pathOps)
  const dataBase = envAbsoluteDir(env, "XDG_DATA_HOME", pathOps)
  const stateBase = envAbsoluteDir(env, "XDG_STATE_HOME", pathOps)
  const cacheBase = envAbsoluteDir(env, "XDG_CACHE_HOME", pathOps)

  const config = pathOps.join(configBase === undefined ? pathOps.join(home, ".config") : configBase, "opencode")
  const data = pathOps.join(dataBase === undefined ? pathOps.join(home, ".local", "share") : dataBase, "opencode")
  const state = pathOps.join(stateBase === undefined ? pathOps.join(home, ".local", "state") : stateBase, "opencode")
  const cache = pathOps.join(cacheBase === undefined ? pathOps.join(home, ".cache") : cacheBase, "opencode")
  return { config, data, state, cache, database: pathOps.join(data, "opencode.db") }
}

function resolveDefaultSubpath(
  base: string,
  relative: string,
  platform: NodeJS.Platform,
  helperName: string,
): string {
  const pathOps = pathModuleFor(platform)
  if (typeof relative !== "string" || relative.trim() === "") {
    throw new Error(`${helperName} requires a non-empty relative path`)
  }
  if (pathOps.isAbsolute(relative) || posix.isAbsolute(relative) || win32.isAbsolute(relative)) {
    throw new Error(`${helperName} requires a relative path, got absolute path: ${relative}`)
  }
  const target = pathOps.resolve(base, pathOps.normalize(relative))
  const rel = pathOps.relative(base, target)
  if (rel === "" || rel === ".." || rel.startsWith(`..${pathOps.sep}`) || pathOps.isAbsolute(rel)) {
    throw new Error(`${helperName} path escapes its base directory: ${relative}`)
  }
  return target
}

/** Derives a default path under OpenCode's state directory (`resolveXdgPaths(...).state`). */
export function defaultStatePath(
  relative: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  return resolveDefaultSubpath(resolveXdgPaths(env, platform, home).state, relative, platform, "defaultStatePath")
}

/** Derives a default path under OpenCode's data directory (`resolveXdgPaths(...).data`). */
export function defaultDataPath(
  relative: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  return resolveDefaultSubpath(resolveXdgPaths(env, platform, home).data, relative, platform, "defaultDataPath")
}

// ---- Cross-platform path comparison and filesystem operations ----

function canonicalHostPath(value: string, platform: NodeJS.Platform): string {
  let resolved: string
  try {
    resolved = realpathSync.native(value)
  } catch {
    resolved = pathModuleFor(platform).resolve(value)
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved
}

/** True when both paths name the same location after resolving links; ignores case on Windows. Missing paths compare lexically. */
export function sameHostPath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return canonicalHostPath(a, platform) === canonicalHostPath(b, platform)
}

/** True when `child` is `parent` or lies below it. Purely lexical: resolve links first when they matter. */
export function isInsideDirectory(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathOps = pathModuleFor(platform)
  const rel = platform === "win32"
    ? pathOps.relative(parent.toLowerCase(), child.toLowerCase())
    : pathOps.relative(parent, child)
  return rel !== ".." && !rel.startsWith(`..${pathOps.sep}`) && !pathOps.isAbsolute(rel)
}

/** Like `isAbsolute`, but on Windows requires a drive or UNC root, so `/opt/x` and `\x` do not depend on the current drive. */
export function isStrictAbsolutePath(value: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return posix.isAbsolute(value)
  return win32.isAbsolute(value) && (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]+\\[^\\]+/.test(value))
}

const RENAME_ATTEMPTS = 10
const RENAME_MAX_DELAY_MS = 200

function hasErrorCode(error: unknown, codes: readonly string[]): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code !== undefined && codes.includes(code)
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export type RenameOperations = {
  readonly rename: (src: string, dest: string) => void
  readonly sleep: (ms: number) => void
}

/** Renames a file, retrying for about a second on Windows, where scanners and open handles cause short-lived failures. */
export function renameWithRetrySync(
  src: string,
  dest: string,
  platform: NodeJS.Platform = process.platform,
  { rename, sleep }: RenameOperations = { rename: renameSync, sleep: sleepSync },
): void {
  const attempts = platform === "win32" ? RENAME_ATTEMPTS : 1
  for (let attempt = 1; ; attempt += 1) {
    try {
      rename(src, dest)
      return
    } catch (error) {
      if (attempt >= attempts || !hasErrorCode(error, ["EPERM", "EBUSY", "EACCES"])) throw error
      sleep(Math.min(10 * 2 ** (attempt - 1), RENAME_MAX_DELAY_MS))
    }
  }
}

export type UnlinkOperations = {
  readonly unlink: (path: string) => void
  readonly rmdir: (path: string) => void
}

/** Removes a symbolic link or Windows junction without touching its target. Refuses anything that is not a link. */
export function removeLinkOrJunctionSync(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
  { unlink, rmdir }: UnlinkOperations = { unlink: unlinkSync, rmdir: rmdirSync },
): void {
  if (!lstatSync(targetPath).isSymbolicLink()) {
    throw new Error(`Refusing to remove ${targetPath}: it is not a symbolic link or junction`)
  }
  try {
    unlink(targetPath)
  } catch (error) {
    if (platform !== "win32" || !hasErrorCode(error, ["EPERM", "EISDIR", "EACCES"])) throw error
    // A directory link is removed as a directory; rmdir never recurses into the target.
    rmdir(targetPath)
  }
}

const NODE_MODULES_SEGMENT = /(?:^|[\\/])node_modules(?:[\\/]|$)/

/** Returns true when `filePath` contains a `node_modules` path segment (POSIX or Windows). */
export function isInsideNodeModules(filePath: string): boolean {
  return NODE_MODULES_SEGMENT.test(filePath)
}

/**
 * Resolves the writable cache directory for a prebuilt native helper.
 * - In a local git checkout (`repoLocalDir` is not inside `node_modules`), returns `repoLocalDir` unchanged so
 *   existing `<repo>/.local/<subdir>` helpers stay in place.
 * - In an installed npm package (`repoLocalDir` is inside `node_modules`), redirects to
 *   `<xdgCache>/opencode-kit/<subdir>` so compiled binaries are never written inside `node_modules`.
 */
export function resolveHelperCacheDir(
  subdir: string,
  repoLocalDir: string,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const pathOps = pathModuleFor(platform)
  if (typeof repoLocalDir !== "string" || repoLocalDir.trim() === "") {
    throw new Error("resolveHelperCacheDir requires a non-empty repoLocalDir")
  }
  if (!isInsideNodeModules(repoLocalDir)) {
    resolveDefaultSubpath(
      pathOps.join(platform === "win32" ? "C:\\" : "/", "opencode-kit"),
      subdir,
      platform,
      "resolveHelperCacheDir",
    )
    return repoLocalDir
  }
  const cacheRoot = pathOps.join(resolveXdgPaths(env, platform, home).cache, "opencode-kit")
  return resolveDefaultSubpath(cacheRoot, subdir, platform, "resolveHelperCacheDir")
}
