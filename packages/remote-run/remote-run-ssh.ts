// Hardened SSH option builder, sanitized Git/SSH subprocess helpers, and shared key validation.

import {
  execFileSync,
  spawn,
  spawnSync,
  type ChildProcess,
  type ChildProcessByStdio,
} from "node:child_process"
import type { Readable, Writable } from "node:stream"

export interface SshTransportConfig {
  sshBin?: string
  connectTimeoutSec?: number
  serverAliveIntervalSec?: number
  serverAliveCountMax?: number
}

export interface SshExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024

const SAFE_KEY_PATTERN = /^[A-Za-z0-9._-]+$/

export function isSafeCopyKey(key: string): boolean {
  return SAFE_KEY_PATTERN.test(key) && key !== "." && key !== ".."
}

export function assertSafeCopyKey(key: string): void {
  if (!isSafeCopyKey(key)) {
    throw new Error(`Unsafe remote copy key "${key}".`)
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function buildSshArgs(
  alias: string,
  options: {
    connectTimeoutSec?: number
    serverAliveIntervalSec?: number
    serverAliveCountMax?: number
    includeKeepalive?: boolean
  } = {},
): string[] {
  const connectTimeout = options.connectTimeoutSec ?? 5
  const args = [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${connectTimeout}`,
    "-o",
    "ForwardAgent=no",
    "-o",
    "ForwardX11=no",
    "-o",
    "ForwardX11Trusted=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "RequestTTY=no",
    "-o",
    "SendEnv=-*",
  ]
  if (options.includeKeepalive === true) {
    const aliveInterval = options.serverAliveIntervalSec ?? 15
    const aliveCount = options.serverAliveCountMax ?? 3
    args.push(
      "-o",
      `ServerAliveInterval=${aliveInterval}`,
      "-o",
      `ServerAliveCountMax=${aliveCount}`,
    )
  }
  args.push(alias)
  return args
}

export function buildGitSshCommand(config: SshTransportConfig = {}): string {
  const sshBin = config.sshBin ?? "ssh"
  // Same hardened flags as buildSshArgs (without the alias, which Git supplies), with keepalives so a dropped push fails promptly.
  const flags = buildSshArgs("placeholder", {
    connectTimeoutSec: config.connectTimeoutSec,
    serverAliveIntervalSec: config.serverAliveIntervalSec,
    serverAliveCountMax: config.serverAliveCountMax,
    includeKeepalive: true,
  }).slice(0, -1)
  return [sshBin, ...flags].map(shellQuote).join(" ")
}

export function buildReceivePackCommand(remotePath: string): string {
  return `env ${shellQuote(`PATH=${remotePath}`)} git-receive-pack`
}

export function buildSanitizedSshEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  // Keep only local SSH execution prerequisites; omit LANG, LC_*, GIT_*, and project variables so SendEnv has nothing to leak.
  const keepKeys = ["PATH", "HOME", "USER", "LOGNAME", "SSH_AUTH_SOCK", "TMPDIR"]
  for (const key of keepKeys) {
    const val = baseEnv[key]
    if (val !== undefined) env[key] = val
  }
  return env
}

export function buildSanitizedGitEnv(
  overrides: NodeJS.ProcessEnv = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  // Strip all caller GIT_* overrides (GIT_DIR, GIT_WORK_TREE, GIT_OBJECT_DIRECTORY, GIT_CONFIG_*, etc.).
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined || key.startsWith("GIT_")) continue
    env[key] = val
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (val !== undefined) env[key] = val
  }
  return env
}

export function runGit(
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    baseEnv?: NodeJS.ProcessEnv
    input?: string
    noOptionalLocks?: boolean
  } = {},
): string {
  const fullArgs = options.noOptionalLocks === true ? ["--no-optional-locks", ...args] : args
  return execFileSync("git", fullArgs, {
    cwd: options.cwd,
    env: buildSanitizedGitEnv(options.env, options.baseEnv),
    encoding: "utf8",
    input: options.input,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ["pipe", "pipe", "pipe"],
  })
}

export function runGitStatus(
  args: string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    baseEnv?: NodeJS.ProcessEnv
    input?: string
    noOptionalLocks?: boolean
  } = {},
): { status: number | null; stdout: string; stderr: string } {
  const fullArgs = options.noOptionalLocks === true ? ["--no-optional-locks", ...args] : args
  const res = spawnSync("git", fullArgs, {
    cwd: options.cwd,
    env: buildSanitizedGitEnv(options.env, options.baseEnv),
    encoding: "utf8",
    input: options.input,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ["pipe", "pipe", "pipe"],
  })
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  }
}

async function collectOutput(child: ChildProcess): Promise<SshExecResult & { signal: NodeJS.Signals | null }> {
  const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] }
  child.stdout?.on("data", (chunk: Buffer) => output.stdout.push(chunk))
  child.stderr?.on("data", (chunk: Buffer) => output.stderr.push(chunk))
  return await new Promise((resolvePromise, rejectPromise) => {
    child.on("error", rejectPromise)
    child.on("close", (exitCode, signal) => {
      resolvePromise({
        exitCode,
        signal,
        stdout: Buffer.concat(output.stdout).toString("utf8"),
        stderr: Buffer.concat(output.stderr).toString("utf8"),
        timedOut: false,
      })
    })
  })
}

/** For Git calls that can take long while a session is open: heartbeats continue, and abort stops them. */
export async function runGitAsync(
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; baseEnv?: NodeJS.ProcessEnv; input?: string; signal: AbortSignal },
): Promise<string> {
  const child = spawn("git", args, {
    cwd: options.cwd,
    env: buildSanitizedGitEnv(options.env, options.baseEnv),
    stdio: ["pipe", "pipe", "pipe"],
    signal: options.signal,
  })
  // Git exiting before it has read its input is reported through its exit code.
  child.stdin.on("error", () => {})
  child.stdin.end(options.input ?? "")
  const result = await collectOutput(child)
  if (result.exitCode !== 0) {
    throw new Error(result.stderr.split(/\r?\n/).filter(line => line.trim().length > 0).slice(0, 3).join(" | "))
  }
  return result.stdout
}

/** Runs one remote command. Without timeoutMs it is bounded only by SSH keepalives. */
export async function runSshCommand(
  alias: string,
  remoteCommand: string,
  options: SshTransportConfig & { timeoutMs?: number } = {},
): Promise<SshExecResult> {
  const args = [...buildSshArgs(alias, { ...options, includeKeepalive: true }), remoteCommand]
  const result = await collectOutput(spawn(options.sshBin ?? "ssh", args, {
    env: buildSanitizedSshEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: options.timeoutMs,
    killSignal: "SIGKILL",
  }))
  return { ...result, timedOut: options.timeoutMs !== undefined && result.signal === "SIGKILL" }
}

export function spawnSshSession(
  alias: string,
  remoteCommand: string,
  options: SshTransportConfig = {},
): ChildProcessByStdio<Writable, Readable, Readable> {
  const args = [...buildSshArgs(alias, { ...options, includeKeepalive: true }), remoteCommand]
  return spawn(options.sshBin ?? "ssh", args, {
    env: buildSanitizedSshEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  })
}
