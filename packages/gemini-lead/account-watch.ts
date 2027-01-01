// Watches Antigravity's unified auth signals and probes `agy login --status` on change so live `gemini-lead`
// processes never stay pinned to a previous Antigravity account after an account switch or sign-out.
import { execFile } from "node:child_process"
import { existsSync, lstatSync, readFileSync, watch, type FSWatcher } from "node:fs"
import { homedir } from "node:os"
import { agyLocations } from "@opencode-kit/core/agy-locations"
import { pathsOf } from "@opencode-kit/core/inventory"
import { agyEnvironment } from "./acp/process.ts"

export type AccountState =
  | { readonly kind: "signed-in"; readonly account: string }
  | { readonly kind: "signed-out" }
  | { readonly kind: "unknown" }

export type ConfirmedAccountState = Exclude<AccountState, { readonly kind: "unknown" }>

export interface AccountMonitor {
  current(): Promise<AccountState>
  subscribe(listener: (state: AccountState) => void): () => void
  close(): void
}

export interface AuthSignalPaths {
  readonly unifiedSession: string
  readonly oauthToken: string
  readonly unifiedOauthToken: string
  readonly credentialUserScope: string
}

export interface AntigravityAccountMonitorOptions {
  readonly home?: string
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
  readonly agyCommand?: string
  readonly debounceMs?: number
  readonly unknownRetryMs?: number
  readonly probeTimeoutMs?: number
  /** Injectable probe for deterministic unit tests. */
  readonly probe?: () => Promise<AccountState>
  /** Injectable clock for deterministic cooldown tests. */
  readonly now?: () => number
}

const DEFAULT_DEBOUNCE_MS = 250
const DEFAULT_UNKNOWN_RETRY_MS = 30_000
const DEFAULT_PROBE_TIMEOUT_MS = 5_000
const MAX_SCOPE_FILE_BYTES = 128

const SIGNED_IN_LINE = /(?:^|\r?\n)\s*Signed in as:?\s+([^\s()]+)/i

/** Parses the exit code and stdout of `agy login --status`. */
export function parseAgyLoginStatus(exitCode: number | null, stdout: string, _stderr?: string): AccountState {
  if (exitCode === 1) return { kind: "signed-out" }
  if (exitCode !== 0) return { kind: "unknown" }
  const match = SIGNED_IN_LINE.exec(stdout)
  if (match === null) return { kind: "unknown" }
  const account = match[1].trim().replace(/\.+$/, "").toLowerCase()
  if (account === "" || !account.includes("@") || account.startsWith("@") || account.endsWith("@")) {
    return { kind: "unknown" }
  }
  return { kind: "signed-in", account }
}

function envValue(env: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name]
  const target = name.toUpperCase()
  const key = Object.keys(env).find(entry => entry.toUpperCase() === target)
  return key === undefined ? undefined : env[key]
}

/** Returns the four Antigravity auth signal paths checked for account changes on the target platform. */
export function antigravityAuthSignalPaths(
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): AuthSignalPaths {
  const { join, isAbsolute } = pathsOf(platform)
  const unifiedSession = join(home, ".gemini", "antigravity-unified-session")
  const oauthToken = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token")
  const unifiedOauthToken = join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token-unified")

  let credentialUserScope: string
  if (platform === "darwin") {
    credentialUserScope = join(home, "Library", "Application Support", "Antigravity", "credential-user-scope")
  } else if (platform === "win32") {
    const appData = envValue(env, "APPDATA", platform)
    const base = appData !== undefined && appData !== "" && isAbsolute(appData)
      ? appData
      : join(home, "AppData", "Roaming")
    credentialUserScope = join(base, "Antigravity", "credential-user-scope")
  } else {
    const xdgConfig = envValue(env, "XDG_CONFIG_HOME", platform)
    const base = xdgConfig !== undefined && xdgConfig !== "" && isAbsolute(xdgConfig)
      ? xdgConfig
      : join(home, ".config")
    credentialUserScope = join(base, "Antigravity", "credential-user-scope")
  }

  return { unifiedSession, oauthToken, unifiedOauthToken, credentialUserScope }
}

interface StatFingerprint {
  readonly kind: "present" | "missing" | "error"
  readonly code?: string
  readonly file?: boolean
  readonly symlink?: boolean
  readonly mtimeMs?: number
  readonly ctimeMs?: number
  readonly size?: number
  readonly scope?: string
}

function statSignal(filePath: string, readScopeText: boolean): StatFingerprint {
  try {
    const stat = lstatSync(filePath)
    const entry: StatFingerprint = {
      kind: "present",
      file: stat.isFile(),
      symlink: stat.isSymbolicLink(),
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
      size: stat.size,
    }
    if (!readScopeText || !stat.isFile() || stat.size > MAX_SCOPE_FILE_BYTES) return entry
    try {
      const scope = readFileSync(filePath, "utf8").trim()
      return { ...entry, scope }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      return { ...entry, ...(code === undefined ? {} : { code }) }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" }
    return { kind: "error", ...(code === undefined ? {} : { code }) }
  }
}

/** Fast synchronous snapshot of Antigravity auth signals. Never reads OAuth token file contents. */
export function readAuthSignalFingerprint(paths: AuthSignalPaths): string {
  return JSON.stringify({
    unifiedSession: statSignal(paths.unifiedSession, false),
    oauthToken: statSignal(paths.oauthToken, false),
    unifiedOauthToken: statSignal(paths.unifiedOauthToken, false),
    credentialUserScope: statSignal(paths.credentialUserScope, true),
  })
}

function sameConfirmedState(left: ConfirmedAccountState, right: ConfirmedAccountState): boolean {
  if (left.kind !== right.kind) return false
  return left.kind === "signed-out" || (right.kind === "signed-in" && left.account === right.account)
}

function probeAgyStatus(
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  agyCommand: string | undefined,
  probeTimeoutMs: number,
): Promise<AccountState> {
  let command: string
  if (agyCommand !== undefined) {
    command = agyCommand
  } else {
    try {
      command = agyLocations(home, platform, env).agy
    } catch {
      return Promise.resolve({ kind: "unknown" })
    }
  }
  return new Promise(resolve => {
    execFile(
      command,
      ["login", "--status"],
      { env: agyEnvironment(env, platform), timeout: probeTimeoutMs, windowsHide: true, encoding: "utf8" },
      (error, stdout, stderr) => {
        const exitCode = error === null
          ? 0
          : (typeof error.code === "number" && error.signal === null && error.killed !== true ? error.code : null)
        resolve(parseAgyLoginStatus(exitCode, typeof stdout === "string" ? stdout : "", typeof stderr === "string" ? stderr : ""))
      },
    )
  })
}

/** Monitors Antigravity's active unified login with cached, singleflight `agy login --status` probes and `fs.watch`. */
export function createAntigravityAccountMonitor(options: AntigravityAccountMonitorOptions = {}): AccountMonitor {
  const home = options.home === undefined ? homedir() : options.home
  const platform = options.platform === undefined ? process.platform : options.platform
  const env = options.env === undefined ? process.env : options.env
  const debounceMs = options.debounceMs === undefined ? DEFAULT_DEBOUNCE_MS : options.debounceMs
  const unknownRetryMs = options.unknownRetryMs === undefined ? DEFAULT_UNKNOWN_RETRY_MS : options.unknownRetryMs
  const probeTimeoutMs = options.probeTimeoutMs === undefined ? DEFAULT_PROBE_TIMEOUT_MS : options.probeTimeoutMs
  const now = options.now === undefined ? Date.now : options.now
  const runProbe = options.probe === undefined
    ? () => probeAgyStatus(home, platform, env, options.agyCommand, probeTimeoutMs)
    : options.probe

  const signalPaths = antigravityAuthSignalPaths(home, platform, env)
  const { basename, dirname } = pathsOf(platform)
  const caseInsensitive = platform === "win32" || platform === "darwin"
  const normalizeName = (name: string) => caseInsensitive ? name.toLowerCase() : name

  const listeners = new Set<(state: AccountState) => void>()
  const watchers: FSWatcher[] = []
  let closed = false
  let debounceTimer: NodeJS.Timeout | undefined
  let inFlight: Promise<AccountState> | undefined
  let reprobeAfterFlight = false
  let cached: { readonly fingerprint: string; readonly state: AccountState; readonly probedAt: number } | undefined
  let lastConfirmed: ConfirmedAccountState | undefined

  function shouldProbe(fingerprint: string): boolean {
    if (cached === undefined) return true
    if (cached.fingerprint !== fingerprint) return true
    if (cached.state.kind === "unknown" && now() - cached.probedAt >= unknownRetryMs) return true
    return false
  }

  function applyState(fingerprint: string, state: AccountState): void {
    cached = { fingerprint, state, probedAt: now() }
    if (closed || state.kind === "unknown") return
    const previous = lastConfirmed
    lastConfirmed = state
    if (previous === undefined || sameConfirmedState(previous, state)) return
    for (const listener of [...listeners]) {
      try {
        listener(state)
      } catch (error) {
        console.warn(`Gemini lead: account monitor listener error (${String(error)})`)
      }
    }
  }

  function startProbe(fingerprint: string): Promise<AccountState> {
    if (inFlight !== undefined) return inFlight
    const work = (async () => {
      let state: AccountState
      try {
        state = await runProbe()
      } catch {
        state = { kind: "unknown" }
      }
      applyState(fingerprint, state)
      return state
    })().finally(() => {
      if (inFlight === work) inFlight = undefined
      if (!closed && reprobeAfterFlight) {
        reprobeAfterFlight = false
        const latestFingerprint = readAuthSignalFingerprint(signalPaths)
        if (shouldProbe(latestFingerprint)) void startProbe(latestFingerprint)
      }
    })
    inFlight = work
    return work
  }

  function scheduleCheck(): void {
    if (closed) return
    if (debounceTimer !== undefined) clearTimeout(debounceTimer)
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined
      if (closed) return
      if (inFlight !== undefined) {
        reprobeAfterFlight = true
        return
      }
      const fingerprint = readAuthSignalFingerprint(signalPaths)
      if (shouldProbe(fingerprint)) void startProbe(fingerprint)
    }, debounceMs)
    debounceTimer.unref()
  }

  // Watch each unique existing parent directory of the four signal paths, filtering by basename.
  const watchedDirs = new Map<string, Set<string>>()
  for (const filePath of [
    signalPaths.unifiedSession,
    signalPaths.oauthToken,
    signalPaths.unifiedOauthToken,
    signalPaths.credentialUserScope,
  ]) {
    const dir = dirname(filePath)
    let names = watchedDirs.get(dir)
    if (names === undefined) {
      names = new Set<string>()
      watchedDirs.set(dir, names)
    }
    names.add(normalizeName(basename(filePath)))
  }

  for (const [dir, names] of watchedDirs) {
    if (!existsSync(dir)) continue
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (closed) return
        if (filename !== null && filename !== undefined) {
          const leaf = normalizeName(basename(String(filename)))
          if (!names.has(leaf)) return
        }
        scheduleCheck()
      })
      watcher.on("error", () => {})
      watchers.push(watcher)
    } catch {
      // Directory missing or inaccessible; pre-step `current()` still detects fingerprint changes.
    }
  }

  return {
    async current(): Promise<AccountState> {
      if (closed) return cached === undefined ? { kind: "unknown" } : cached.state
      if (inFlight !== undefined) {
        const result = await inFlight
        if (closed) return result
      }
      const fingerprint = readAuthSignalFingerprint(signalPaths)
      if (!shouldProbe(fingerprint) && cached !== undefined) return cached.state
      return startProbe(fingerprint)
    },
    subscribe(listener: (state: AccountState) => void): () => void {
      if (closed) return () => {}
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    close(): void {
      if (closed) return
      closed = true
      reprobeAfterFlight = false
      if (debounceTimer !== undefined) {
        clearTimeout(debounceTimer)
        debounceTimer = undefined
      }
      for (const watcher of watchers.splice(0)) {
        try {
          watcher.close()
        } catch {
          // Already closed.
        }
      }
      listeners.clear()
    },
  }
}
