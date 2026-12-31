// Local process collector and verified signal-tree stop actions for agent
// process ownership (macOS and Linux). Environment text is inspected only in
// memory (or inside the macOS KERN_PROCARGS2 helper) to extract
// OPENCODE_SESSION_ID and is never stored, logged or returned.

import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { chmod, constants, lstat, mkdir, open, readFile, readlink, rename, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { resolveHelperCacheDir } from "@opencode-kit/core/runtime"
import {
  classifyProcess,
  descendants,
  parseElapsedSeconds,
  WITHHELD_NAME,
  type ProcessCategory,
} from "./machine-load-probes.ts"

const execFileAsync = promisify(execFile)

const MB = 1024 * 1024
const PS_MAX_BUFFER = 64 * MB
const PS_TIMEOUT_MS = 5_000
const BUILD_TIMEOUT_MS = 30_000
const PID_BATCH_SIZE = 200
const DEFAULT_GRACE_MS = 5_000
const DEFAULT_POLL_MS = 100
const DEFAULT_KILL_WAIT_MS = 1_000

const DARWIN_HELPER_SOURCE = fileURLToPath(new URL("./darwin-procargs.c", import.meta.url))
const DARWIN_HELPER_CACHE_DIR = resolveHelperCacheDir(
  "process-ownership",
  fileURLToPath(new URL("../../.local/process-ownership", import.meta.url)),
)

export const UNVERIFIED_MACOS_REASON =
  "macOS process-ownership helper is not built or failed verification (install Xcode Command Line Tools and run `npm run process-ownership:build`)."

const SESSION_ENV_KEY = "OPENCODE_SESSION_ID"
const SESSION_ENV_PREFIX = `${SESSION_ENV_KEY}=`
// Only a value shaped like an OpenCode session ID is accepted as a tag, so text
// from inside another variable's value can never become a stored owner.
const SESSION_ID = /^ses_[A-Za-z0-9]{1,64}$/
const INTERPRETER_NAME = /^(?:node|nodejs|bun|deno|tsx|ts-node|python[\d.]*|ruby|perl)$/i
const EXCLUDED_KERNEL_NAMES = new Set(["opencode-cli", "opencode-pty", "opencode-server", "opencode", "antigravity"])
const EXCLUDED_APP_BUNDLE = /^(?:\/[^\0\n]*\/)?(?:OpenCode(?:\s+V\d+)?|Antigravity)\.app\/Contents\//i

const MONTHS: Readonly<Record<string, number>> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
}

export type ProcessMachine = { id: "local" }
export type ProcessStop = { method: "signal-tree" }
export type ProcessOrigin = { callID: string; command: string }
export type ProcessDecision =
  | { state: "open" }
  | { state: "kept"; reason: string; by: string; at: number }

export type ScannedItem = {
  ref: string
  machine: ProcessMachine
  pid: number
  started: number
  owner: string
  kind: ProcessCategory
  executable: string
  cwd?: string
  stop: ProcessStop
  rssMB?: number
  processes?: number
}

export type ProcessItem = Omit<ScannedItem, "rssMB" | "processes"> & {
  origin?: ProcessOrigin
  firstSeen: number
  decision: ProcessDecision
}

export type ScanOptions = {
  since?: number
  sessions?: Iterable<string>
}

export type ScanResult = {
  supported: boolean
  verified?: boolean
  unverifiedReason?: string
  items: ScannedItem[]
}

export type StopOutcome = "stopped" | "already gone" | "identity changed" | "unverified" | "failed"
export type StopTarget = Pick<ProcessItem, "pid" | "started" | "owner"> & { stop?: { method: string } }

export type ExecResult = { stdout: string; stderr: string }
export type ExecFn = (
  file: string,
  args: readonly string[],
  options?: { env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number },
) => Promise<ExecResult>

export type KillFn = (pid: number, signal: NodeJS.Signals | 0) => void

export type Clock = {
  now(): number
  sleep(ms: number): Promise<void>
}

export type ProcFs = {
  readFile(path: string, encoding: "utf8"): Promise<string>
  readlink(path: string): Promise<string>
}

export type ScanDeps = {
  platform?: NodeJS.Platform
  exec?: ExecFn
  procFs?: ProcFs
  darwinHelper?: string | null | (() => Promise<string | undefined>)
  darwinHelperCacheDir?: string
  servicePid?: number
  uid?: number
  clock?: Pick<Clock, "now">
}

export type StopDeps = ScanDeps & {
  kill?: KillFn
  clock?: Clock
  graceMs?: number
  pollMs?: number
  killWaitMs?: number
}

export type PsRow = {
  pid: number
  ppid: number
  uid: number
  rssMB: number
  ageSeconds: number
  started: number
  kernelName: string
  verifiedName: string
}

const defaultExec: ExecFn = async (file, args, options) => {
  const result = await execFileAsync(file, [...args], {
    env: options?.env,
    maxBuffer: options?.maxBuffer ?? PS_MAX_BUFFER,
    timeout: options?.timeout ?? PS_TIMEOUT_MS,
    encoding: "utf8",
  })
  return { stdout: result.stdout, stderr: result.stderr }
}

const defaultProcFs: ProcFs = {
  readFile: (path, encoding) => readFile(path, encoding),
  readlink: path => readlink(path),
}

const defaultKill: KillFn = (pid, signal) => {
  process.kill(pid, signal)
}

const defaultClock: Clock = {
  now: () => Date.now(),
  sleep: ms => delay(ms),
}

function isSupportedPlatform(platform: NodeJS.Platform): platform is "darwin" | "linux" {
  return platform === "darwin" || platform === "linux"
}

function psEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", LANG: "C" }
}

function round(value: number, digits = 1): number {
  return Number(value.toFixed(digits))
}

function normalizedName(name: string): string {
  return name.trim().replace(/^-/, "").toLowerCase()
}

/** Parses POSIX `LC_ALL=C ps -o lstart=` (`Www Mmm dd hh:mm:ss yyyy`) into epoch ms. */
export function parseLocalStartMs(text: string): number | undefined {
  const match = /^[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(text.trim())
  if (match === null) return undefined
  const month = MONTHS[match[1]]
  if (month === undefined) return undefined
  const day = Number(match[2])
  const hour = Number(match[3])
  const minute = Number(match[4])
  const second = Number(match[5])
  const year = Number(match[6])
  if (day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined
  const date = new Date(year, month, day, hour, minute, second, 0)
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return undefined
  return date.getTime()
}

/** Parses `ps -A -o pid=,ppid=,uid=,rss=,etime=,lstart=,ucomm=` (macOS) or `comm=` (Linux). */
export function parsePsSnapshot(text: string, verifiedNames: boolean): PsRow[] {
  const result: PsRow[] = []
  const rowPattern =
    /^[ \t]*(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+(\d+)[ \t]+([\d:-]+)[ \t]+([A-Z][a-z]{2}[ \t]+[A-Z][a-z]{2}[ \t]+\d{1,2}[ \t]+\d{2}:\d{2}:\d{2}[ \t]+\d{4})(?:[ \t]+|$)/
  for (const line of text.split("\n")) {
    const match = rowPattern.exec(line)
    if (match === null) continue
    const ageSeconds = parseElapsedSeconds(match[5])
    const started = parseLocalStartMs(match[6])
    if (ageSeconds === undefined || started === undefined) continue
    const comm = line.slice(match[0].length).trim()
    const kept = verifiedNames ? comm : comm.split(/\s/)[0]
    const kernelName = kept === "" ? "" : basename(kept)
    result.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      uid: Number(match[3]),
      rssMB: Number(match[4]) / 1024,
      ageSeconds,
      started,
      kernelName,
      verifiedName: verifiedNames ? (kernelName === "" ? WITHHELD_NAME : kernelName) : WITHHELD_NAME,
    })
  }
  return result
}

function parsePidCommandLines(text: string): Map<number, string> {
  const result = new Map<number, string>()
  for (const line of text.split("\n")) {
    const match = /^[ \t]*(\d+)[ \t]+/.exec(line)
    if (match !== null) result.set(Number(match[1]), line.slice(match[0].length))
  }
  return result
}

/** Extracts ONLY OPENCODE_SESSION_ID from Linux `/proc/<pid>/environ` content. */
export function extractLinuxSessionTag(environText: string): string | undefined {
  const values = new Set<string>()
  for (const entry of environText.split("\0")) {
    if (!entry.startsWith(SESSION_ENV_PREFIX)) continue
    values.add(entry.slice(SESSION_ENV_PREFIX.length))
  }
  if (values.size !== 1) return undefined
  const [value] = values
  return SESSION_ID.test(value) ? value : undefined
}

type DescendantPolicy = (pid: number) => "include" | "skip-branch"

/** The item's process tree: the root plus same-user, non-excluded descendants,
 * stopping at any branch rejected by `check` (another owner's item, or — when
 * stopping — an uninspectable process or previously rejected PID). */
function ownedTree(
  rows: readonly PsRow[],
  rootPid: number,
  uid: number,
  excluded: ReadonlySet<number>,
  check: DescendantPolicy,
): Set<number> {
  const children = new Map<number, number[]>()
  for (const row of rows) {
    const siblings = children.get(row.ppid)
    if (siblings === undefined) children.set(row.ppid, [row.pid])
    else siblings.push(row.pid)
  }
  const byPid = new Map(rows.map(row => [row.pid, row]))
  const tree = new Set<number>([rootPid])
  const pending = [rootPid]
  while (pending.length > 0) {
    for (const pid of children.get(pending.pop() as number) ?? []) {
      if (tree.has(pid) || excluded.has(pid)) continue
      const row = byPid.get(pid)
      if (row === undefined || row.uid !== uid) continue
      if (check(pid) === "skip-branch") continue
      tree.add(pid)
      pending.push(pid)
    }
  }
  return tree
}

/** Collector errors can carry subprocess output, which may include other
 * processes' arguments or environments; only a generic message leaves here. */
export class ScanFailed extends Error {
  constructor() {
    super("The process scan failed.")
    this.name = "ScanFailed"
  }
}

/** Parses `lsof -a -d cwd -Fn -p ...` output into a map of pid -> cwd path. */
export function parseLsofCwds(text: string): Map<number, string> {
  const result = new Map<number, string>()
  let currentPid: number | undefined
  let inCwd = false
  for (const line of text.split("\n")) {
    if (line === "") continue
    const kind = line[0]
    const value = line.slice(1)
    if (kind === "p") {
      const parsed = Number(value)
      currentPid = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
      inCwd = false
    } else if (kind === "f") {
      inCwd = value === "cwd"
    } else if (kind === "n" && currentPid !== undefined && inCwd && value !== "") {
      result.set(currentPid, value)
      inCwd = false
    }
  }
  return result
}

function interpreterScriptFromTokens(program: string, tokens: readonly string[], rejectEnvTokens = false): string | undefined {
  const python = /^python/i.test(program)
  const evaluates = python ? new Set(["-c"]) : new Set(["-e", "--eval", "-p", "--print"])
  const takesValue = python
    ? new Set(["-W", "-X"])
    : new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--env-file", "--input-type", "--title"])
  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === "") continue
    if (evaluates.has(token) || [...evaluates].some(option => option.startsWith("--") && token.startsWith(`${option}=`))) return undefined
    if (takesValue.has(token)) {
      const value = tokens[i + 1]
      if (rejectEnvTokens && value !== undefined && value.includes("=")) return undefined
      i += 1
      continue
    }
    if (token === "--" || (python && token === "-m")) {
      const next = tokens[i + 1]
      if (next === undefined || next === "") return undefined
      if (rejectEnvTokens && next.includes("=")) return undefined
      return next
    }
    if ((program === "bun" || program === "deno") && token === "run") continue
    if (token.startsWith("-")) continue
    if (rejectEnvTokens && token.includes("=")) return undefined
    return token
  }
  return undefined
}

/** Builds `executable`: verified executable name plus script path for
 * interpreters, with all other arguments omitted. */
export function formatExecutable(verifiedName: string, args: string | undefined, argv?: readonly string[]): string {
  const base = verifiedName.trim() === "" ? WITHHELD_NAME : verifiedName.trim()
  if (base === WITHHELD_NAME || !INTERPRETER_NAME.test(base)) return base
  let script: string | undefined
  if (argv !== undefined && argv.length > 1) {
    script = interpreterScriptFromTokens(base.toLowerCase(), argv)
  } else if (args !== undefined && args.trim() !== "") {
    const tokens = args.trim().split(/\s+/)
    const program = basename(tokens[0])
    if (INTERPRETER_NAME.test(program)) {
      // On macOS, `ps -ww` shares KERN_PROCARGS2's NUL-skipping ambiguity when
      // argv[0] is empty and can shift env[0] into the command line; reject any
      // `KEY=VALUE` token (or option value carrying `=`) so env text never leaks.
      script = interpreterScriptFromTokens(program.toLowerCase(), tokens, true)
    }
  }
  return script === undefined ? base : `${base} ${script}`
}

function isExcludedHostProcess(row: PsRow, servicePid: number, args?: string, exePath?: string): boolean {
  if (row.pid === servicePid) return true
  if (EXCLUDED_KERNEL_NAMES.has(normalizedName(row.kernelName))) return true
  if (exePath !== undefined && EXCLUDED_APP_BUNDLE.test(exePath)) return true
  if (args !== undefined) {
    if (EXCLUDED_APP_BUNDLE.test(args)) return true
    if (classifyProcess({ pid: row.pid, kernelName: row.kernelName, args }, servicePid) === "service") return true
  }
  return false
}

function buildExcludedSet(rows: readonly PsRow[], servicePid: number, extraExcludedRoots: Iterable<number> = []): Set<number> {
  const excluded = new Set<number>()
  const addTree = (root: number) => {
    if (excluded.has(root)) return
    excluded.add(root)
    for (const pid of descendants(rows, root)) excluded.add(pid)
  }
  addTree(servicePid)
  for (const row of rows) {
    if (EXCLUDED_KERNEL_NAMES.has(normalizedName(row.kernelName))) addTree(row.pid)
  }
  for (const pid of extraExcludedRoots) addTree(pid)
  return excluded
}

function isPsEmptyExit(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false
  const err = error as { code?: unknown; stdout?: unknown }
  return err.code === 1 && (typeof err.stdout !== "string" || err.stdout.trim() === "")
}

async function execPsSnapshot(platform: "darwin" | "linux", exec: ExecFn): Promise<PsRow[]> {
  const commCol = platform === "darwin" ? "ucomm" : "comm"
  const { stdout } = await exec("ps", ["-A", "-o", `pid=,ppid=,uid=,rss=,etime=,lstart=,${commCol}=`], {
    env: psEnv(),
    maxBuffer: PS_MAX_BUFFER,
    timeout: PS_TIMEOUT_MS,
  })
  return parsePsSnapshot(stdout, platform === "darwin")
}

type InspectedProcess = {
  owner: string | undefined
  envVerified: boolean
  args: string | undefined
  argv?: readonly string[]
  exePath?: string
  verifiedName?: string
}

type DarwinHelperManifest = {
  version: 1
  arch: string
  sourceSha256: string
  binarySha256: string
}

export type DarwinHelperOptions = {
  cacheDir?: string
  sourcePath?: string
  arch?: string
  uid?: number
}

export type VerifyDarwinHelperResult =
  | { ok: true; path: string }
  | { ok: false; reason: string }

export type BuildDarwinHelperResult =
  | { path: string; built: boolean }
  | { path: undefined; reason: string }

const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_MANIFEST_BYTES = 16_384
const MAX_BINARY_BYTES = 16 * MB

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex")
}

async function darwinHelperArtifacts(options: DarwinHelperOptions = {}) {
  const sourcePath = options.sourcePath ?? DARWIN_HELPER_SOURCE
  const cacheDir = options.cacheDir ?? DARWIN_HELPER_CACHE_DIR
  const arch = options.arch ?? process.arch
  const source = await readFile(sourcePath)
  const sourceSha256 = sha256Hex(source)
  const binaryPath = join(cacheDir, `darwin-procargs-${arch}-${sourceSha256.slice(0, 12)}`)
  const manifestPath = `${binaryPath}.manifest.json`
  return { sourcePath, cacheDir, arch, sourceSha256, binaryPath, manifestPath }
}

/** Verifies the prebuilt macOS KERN_PROCARGS2 helper and its manifest before
 * use: rejects missing artifacts, symlinks (via `lstat` and `O_NOFOLLOW`),
 * unexpected ownership or group/world write permissions, source hash mismatch,
 * and binary hash mismatch. Never compiles at runtime. */
export async function verifyDarwinHelper(options: DarwinHelperOptions = {}): Promise<VerifyDarwinHelperResult> {
  const expectedUid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined)
  let artifacts: Awaited<ReturnType<typeof darwinHelperArtifacts>>
  try {
    artifacts = await darwinHelperArtifacts(options)
  } catch {
    return { ok: false, reason: "macOS helper source file darwin-procargs.c could not be read." }
  }

  try {
    const dirStat = await lstat(artifacts.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, reason: "macOS process-ownership helper directory is a symlink or not a directory (run `npm run process-ownership:build`)." }
    }
    if ((expectedUid !== undefined && dirStat.uid !== expectedUid) || (dirStat.mode & 0o022) !== 0) {
      return { ok: false, reason: "macOS process-ownership helper directory has unsafe ownership or permissions (run `npm run process-ownership:build`)." }
    }
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    return { ok: false, reason: "macOS process-ownership helper directory could not be inspected (run `npm run process-ownership:build`)." }
  }

  let manifest: DarwinHelperManifest
  try {
    const handle = await open(artifacts.manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
        return { ok: false, reason: "macOS process-ownership helper manifest is invalid (run `npm run process-ownership:build`)." }
      }
      if ((expectedUid !== undefined && stat.uid !== expectedUid) || (stat.mode & 0o022) !== 0) {
        return { ok: false, reason: "macOS process-ownership helper manifest has unsafe ownership or permissions (run `npm run process-ownership:build`)." }
      }
      const parsed = JSON.parse(await handle.readFile({ encoding: "utf8" })) as Partial<DarwinHelperManifest> | null
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        parsed.version !== 1 ||
        parsed.arch !== artifacts.arch ||
        parsed.sourceSha256 !== artifacts.sourceSha256 ||
        typeof parsed.binarySha256 !== "string" ||
        !SHA256_HEX.test(parsed.binarySha256)
      ) {
        return { ok: false, reason: "macOS process-ownership helper manifest does not match the current source (run `npm run process-ownership:build`)." }
      }
      manifest = parsed as DarwinHelperManifest
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    if (code === "ELOOP") {
      return { ok: false, reason: "macOS process-ownership helper manifest is a symlink; refusing to use it (run `npm run process-ownership:build`)." }
    }
    return { ok: false, reason: "macOS process-ownership helper manifest could not be verified (run `npm run process-ownership:build`)." }
  }

  try {
    const handle = await open(artifacts.binaryPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > MAX_BINARY_BYTES) {
        return { ok: false, reason: "macOS process-ownership helper is not a valid regular file (run `npm run process-ownership:build`)." }
      }
      if ((expectedUid !== undefined && stat.uid !== expectedUid) || (stat.mode & 0o022) !== 0 || (stat.mode & 0o100) === 0) {
        return { ok: false, reason: "macOS process-ownership helper has unsafe ownership or permissions (run `npm run process-ownership:build`)." }
      }
      const actualBinarySha256 = sha256Hex(await handle.readFile())
      if (actualBinarySha256 !== manifest.binarySha256) {
        return { ok: false, reason: "macOS process-ownership helper failed integrity verification (run `npm run process-ownership:build`)." }
      }
    } finally {
      await handle.close()
    }
  } catch (error) {
    const code = errorCode(error)
    if (code === "ENOENT") return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    if (code === "ELOOP") {
      return { ok: false, reason: "macOS process-ownership helper binary is a symlink; refusing to execute it (run `npm run process-ownership:build`)." }
    }
    return { ok: false, reason: "macOS process-ownership helper binary could not be verified (run `npm run process-ownership:build`)." }
  }

  return { ok: true, path: artifacts.binaryPath }
}

/** Compiles the macOS KERN_PROCARGS2 helper and writes its integrity manifest
 * into `.local/process-ownership/` when Xcode Command Line Tools are installed.
 * Checks `xcode-select -p` first so macOS never shows the interactive CLT
 * installation dialog when absent. */
export async function buildDarwinHelper(options: DarwinHelperOptions & { force?: boolean } = {}): Promise<BuildDarwinHelperResult> {
  if (process.platform !== "darwin") {
    return { path: undefined, reason: `macOS helper is not used on ${process.platform}.` }
  }
  const expectedUid = options.uid ?? (typeof process.getuid === "function" ? process.getuid() : undefined)
  let artifacts: Awaited<ReturnType<typeof darwinHelperArtifacts>>
  try {
    artifacts = await darwinHelperArtifacts(options)
  } catch {
    return { path: undefined, reason: "Helper source file darwin-procargs.c could not be read." }
  }
  if (!options.force) {
    const verified = await verifyDarwinHelper(options)
    if (verified.ok) return { path: verified.path, built: false }
  }
  try {
    await execFileAsync("/usr/bin/xcode-select", ["-p"], { timeout: PS_TIMEOUT_MS, encoding: "utf8" })
  } catch {
    return { path: undefined, reason: "Xcode Command Line Tools are not installed (xcode-select -p failed)." }
  }
  await mkdir(artifacts.cacheDir, { recursive: true, mode: 0o700 })
  try {
    const dirStat = await lstat(artifacts.cacheDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { path: undefined, reason: `Helper cache path ${artifacts.cacheDir} is not a regular directory.` }
    }
    if (expectedUid !== undefined && dirStat.uid !== expectedUid) {
      return { path: undefined, reason: `Helper cache directory ${artifacts.cacheDir} is not owned by the current user.` }
    }
    if ((dirStat.mode & 0o022) !== 0) await chmod(artifacts.cacheDir, 0o700)
  } catch {
    return { path: undefined, reason: `Helper cache directory ${artifacts.cacheDir} could not be prepared.` }
  }

  const suffix = `${process.pid}.${randomBytes(4).toString("hex")}`
  const tmpBinary = `${artifacts.binaryPath}.tmp.${suffix}`
  const tmpManifest = `${artifacts.manifestPath}.tmp.${suffix}`
  try {
    await execFileAsync(
      "/usr/bin/cc",
      ["-O2", "-Wall", "-Wextra", "-Werror", "-o", tmpBinary, artifacts.sourcePath],
      { timeout: BUILD_TIMEOUT_MS, encoding: "utf8" },
    )
    await chmod(tmpBinary, 0o700)
    const binarySha256 = sha256Hex(await readFile(tmpBinary))
    const manifest: DarwinHelperManifest = {
      version: 1,
      arch: artifacts.arch,
      sourceSha256: artifacts.sourceSha256,
      binarySha256,
    }
    await writeFile(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 })
    await chmod(tmpManifest, 0o600)
    await rename(tmpBinary, artifacts.binaryPath)
    await rename(tmpManifest, artifacts.manifestPath)
    return { path: artifacts.binaryPath, built: true }
  } catch {
    await rm(tmpBinary, { force: true }).catch(() => {})
    await rm(tmpManifest, { force: true }).catch(() => {})
    return { path: undefined, reason: "Compiling darwin-procargs.c with /usr/bin/cc failed." }
  }
}

async function resolveDarwinHelper(deps: ScanDeps): Promise<VerifyDarwinHelperResult> {
  if (deps.darwinHelper !== undefined) {
    if (deps.darwinHelper === null) return { ok: false, reason: UNVERIFIED_MACOS_REASON }
    if (typeof deps.darwinHelper === "string") return { ok: true, path: deps.darwinHelper }
    const resolved = await deps.darwinHelper()
    return resolved === undefined ? { ok: false, reason: UNVERIFIED_MACOS_REASON } : { ok: true, path: resolved }
  }
  return verifyDarwinHelper({ cacheDir: deps.darwinHelperCacheDir, uid: deps.uid })
}

/** Checks whether verified process ownership tracking is available on this
 * machine (without running a process scan or compiling at runtime). */
export async function checkOwnershipVerification(
  deps: ScanDeps = {},
): Promise<{ supported: boolean; verified: boolean; reason?: string }> {
  const platform = deps.platform ?? process.platform
  if (!isSupportedPlatform(platform)) return { supported: false, verified: false }
  if (platform === "linux") return { supported: true, verified: true }
  const helper = await resolveDarwinHelper(deps)
  return helper.ok
    ? { supported: true, verified: true }
    : { supported: true, verified: false, reason: helper.reason }
}

/** Parses NUL-delimited records emitted by `darwin-procargs`:
 * `<pid>\0<env_readable:0|1>\0<tag_or_empty>\0<exec_path>\0`. */
export function parseDarwinHelperOutput(stdout: string): Map<number, InspectedProcess> {
  const result = new Map<number, InspectedProcess>()
  if (stdout.length === 0) return result
  const fields = stdout.split("\0")
  const limit = fields.at(-1) === "" ? fields.length - 1 : fields.length
  let i = 0
  while (i + 4 <= limit) {
    const pid = Number(fields[i++])
    const envVerified = fields[i++] === "1"
    const rawTag = fields[i++]
    const rawExecPath = fields[i++]
    if (!Number.isInteger(pid) || pid <= 0) break
    const owner = envVerified && rawTag !== "" && SESSION_ID.test(rawTag) ? rawTag : undefined
    const exePath = rawExecPath !== "" ? rawExecPath : undefined
    const verifiedName = exePath === undefined ? undefined : basename(exePath)
    result.set(pid, {
      owner,
      envVerified,
      args: undefined,
      exePath,
      verifiedName,
    })
  }
  return result
}

async function inspectDarwinWithHelper(
  pids: readonly number[],
  helperPath: string,
  exec: ExecFn,
): Promise<Map<number, InspectedProcess>> {
  const result = new Map<number, InspectedProcess>()
  if (pids.length === 0) return result

  const batches: number[][] = []
  for (let i = 0; i < pids.length; i += PID_BATCH_SIZE) batches.push(pids.slice(i, i + PID_BATCH_SIZE))

  await Promise.all(batches.map(async batch => {
    const { stdout } = await exec(helperPath, batch.map(String), {
      env: psEnv(),
      maxBuffer: PS_MAX_BUFFER,
      timeout: PS_TIMEOUT_MS,
    })
    for (const [pid, info] of parseDarwinHelperOutput(stdout)) {
      result.set(pid, info)
    }
  }))

  return result
}

async function execPsBatch(exec: ExecFn, args: readonly string[]): Promise<string> {
  try {
    const { stdout } = await exec("ps", args, {
      env: psEnv(),
      maxBuffer: PS_MAX_BUFFER,
      timeout: PS_TIMEOUT_MS,
    })
    return stdout
  } catch (error) {
    if (isPsEmptyExit(error)) return ""
    throw error
  }
}

/** Best-effort command-line lookup via `ps -ww` (without environment) ONLY for
 * already-verified owned macOS roots, used solely for category classification
 * and interpreter script labels. */
async function readDarwinRootArgs(pids: readonly number[], exec: ExecFn): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (pids.length === 0) return result

  const batches: number[][] = []
  for (let i = 0; i < pids.length; i += PID_BATCH_SIZE) batches.push(pids.slice(i, i + PID_BATCH_SIZE))

  await Promise.all(batches.map(async batch => {
    try {
      const stdout = await execPsBatch(exec, ["-ww", "-o", "pid=,command=", "-p", batch.join(",")])
      for (const [pid, cmd] of parsePidCommandLines(stdout)) {
        const trimmed = cmd.trim()
        if (trimmed !== "") result.set(pid, trimmed)
      }
    } catch {
      // Best-effort metadata lookup; fall back to kernel/verified executable name.
    }
  }))

  return result
}

async function inspectLinuxProcesses(pids: readonly number[], procFs: ProcFs): Promise<Map<number, InspectedProcess>> {
  const result = new Map<number, InspectedProcess>()
  if (pids.length === 0) return result

  await Promise.all(pids.map(async pid => {
    let owner: string | undefined
    try {
      const environText = await procFs.readFile(`/proc/${pid}/environ`, "utf8")
      owner = extractLinuxSessionTag(environText)
    } catch {
      return
    }
    if (owner === undefined) {
      result.set(pid, { owner: undefined, envVerified: true, args: undefined })
      return
    }
    const [cmdlineRes, exeRes] = await Promise.allSettled([
      procFs.readFile(`/proc/${pid}/cmdline`, "utf8"),
      procFs.readlink(`/proc/${pid}/exe`),
    ])
    let argv: string[] | undefined
    let args: string | undefined
    if (cmdlineRes.status === "fulfilled" && cmdlineRes.value.length > 0) {
      const parts = cmdlineRes.value.split("\0")
      while (parts.length > 0 && parts.at(-1) === "") parts.pop()
      if (parts.length > 0) {
        argv = parts
        args = parts.join(" ")
      }
    }
    const exePath = exeRes.status === "fulfilled" && exeRes.value.trim() !== "" ? exeRes.value.trim() : undefined
    const verifiedName = exePath === undefined ? WITHHELD_NAME : basename(exePath)
    result.set(pid, { owner, envVerified: true, args, argv, exePath, verifiedName })
  }))

  return result
}

async function readCwds(platform: "darwin" | "linux", pids: readonly number[], exec: ExecFn, procFs: ProcFs): Promise<Map<number, string>> {
  const result = new Map<number, string>()
  if (pids.length === 0) return result
  if (platform === "linux") {
    await Promise.all(pids.map(async pid => {
      try {
        const target = await procFs.readlink(`/proc/${pid}/cwd`)
        if (target !== "") result.set(pid, target)
      } catch {
        // Best-effort cwd lookup; process may have exited or denied access.
      }
    }))
    return result
  }
  try {
    const { stdout } = await exec("lsof", ["-a", "-d", "cwd", "-Fn", "-p", pids.join(",")], {
      env: psEnv(),
      maxBuffer: 8 * MB,
      timeout: PS_TIMEOUT_MS,
    })
    return parseLsofCwds(stdout)
  } catch (error) {
    if (error !== null && typeof error === "object" && typeof (error as { stdout?: unknown }).stdout === "string") {
      return parseLsofCwds((error as { stdout: string }).stdout)
    }
    return result
  }
}

function getUid(deps?: ScanDeps): number {
  if (deps?.uid !== undefined) return deps.uid
  if (typeof process.getuid !== "function") throw new Error("process.getuid is unavailable on this platform")
  return process.getuid()
}

function startsAtOrAfter(startedMs: number, sinceMs: number): boolean {
  // Process start times from `ps -o lstart=` have 1-second resolution (floored).
  const sinceFloorMs = Math.floor(sinceMs / 1000) * 1000
  return startedMs >= sinceFloorMs
}

/** Scans for detached/orphaned same-user process trees outside the OpenCode
 * service tree that carry OPENCODE_SESSION_ID in their environment. */
export async function scanOwned(options: ScanOptions = {}, deps: ScanDeps = {}): Promise<ScanResult> {
  try { return await scan(options, deps) }
  catch { throw new ScanFailed() }
}

async function scan(options: ScanOptions, deps: ScanDeps): Promise<ScanResult> {
  const platform = deps.platform ?? process.platform
  if (!isSupportedPlatform(platform)) return { supported: false, items: [] }

  const sessionFilter = options.sessions === undefined ? undefined : new Set(options.sessions)
  if (sessionFilter !== undefined && sessionFilter.size === 0) return { supported: true, items: [] }

  const exec = deps.exec ?? defaultExec
  const procFs = deps.procFs ?? defaultProcFs
  const servicePid = deps.servicePid ?? process.pid
  const uid = getUid(deps)
  const darwinHelper = platform === "darwin" ? await resolveDarwinHelper(deps) : undefined
  if (darwinHelper !== undefined && !darwinHelper.ok) {
    return { supported: true, verified: false, unverifiedReason: darwinHelper.reason, items: [] }
  }

  const rows = await execPsSnapshot(platform, exec)
  const byPid = new Map(rows.map(row => [row.pid, row]))
  const excluded = buildExcludedSet(rows, servicePid)

  const candidates = rows.filter(row => {
    if (row.uid !== uid) return false
    if (excluded.has(row.pid)) return false
    if (options.since !== undefined && !startsAtOrAfter(row.started, options.since)) return false
    return true
  })

  if (candidates.length === 0) return { supported: true, verified: true, items: [] }

  const inspect = (pids: readonly number[]) =>
    platform === "linux"
      ? inspectLinuxProcesses(pids, procFs)
      : inspectDarwinWithHelper(pids, (darwinHelper as { ok: true; path: string }).path, exec)

  const inspected = await inspect(candidates.map(row => row.pid))

  // Check for excluded host/harness apps discovered via full command/exe path
  // and gather any unchecked same-user ancestors of tagged candidates so a
  // newly-spawned child (e.g. a new browser renderer tab) is not misreported
  // as a separate root when its older parent already owns the tree.
  const extraExcludedRoots: number[] = []
  const uncheckedAncestors = new Set<number>()
  for (const row of candidates) {
    const info = inspected.get(row.pid)
    if (info === undefined) continue
    if (isExcludedHostProcess(row, servicePid, info.args, info.exePath)) {
      extraExcludedRoots.push(row.pid)
      continue
    }
    if (info.owner === undefined) continue
    let ancestorPid = row.ppid
    const visited = new Set<number>([row.pid])
    while (ancestorPid > 1 && !visited.has(ancestorPid)) {
      visited.add(ancestorPid)
      if (excluded.has(ancestorPid)) break
      const ancestor = byPid.get(ancestorPid)
      if (ancestor === undefined || ancestor.uid !== uid) break
      if (!inspected.has(ancestorPid)) uncheckedAncestors.add(ancestorPid)
      ancestorPid = ancestor.ppid
    }
  }

  if (uncheckedAncestors.size > 0) {
    const ancestorInfo = await inspect([...uncheckedAncestors])
    for (const [pid, info] of ancestorInfo) {
      inspected.set(pid, info)
      const row = byPid.get(pid)
      if (row !== undefined && isExcludedHostProcess(row, servicePid, info.args, info.exePath)) {
        extraExcludedRoots.push(pid)
      }
    }
  }

  for (const rootPid of extraExcludedRoots) {
    excluded.add(rootPid)
    for (const pid of descendants(rows, rootPid)) excluded.add(pid)
  }

  // Determine the topmost tagged process for each tagged candidate.
  const taggedOwnerByPid = new Map<number, string>()
  for (const [pid, info] of inspected) {
    if (info.owner !== undefined && !excluded.has(pid)) taggedOwnerByPid.set(pid, info.owner)
  }

  const rootPids: number[] = []
  for (const row of candidates) {
    const owner = taggedOwnerByPid.get(row.pid)
    if (owner === undefined) continue
    if (sessionFilter !== undefined && !sessionFilter.has(owner)) continue

    let hasExcludedAncestor = false
    let hasTaggedAncestor = false
    let ancestorPid = row.ppid
    const visited = new Set<number>([row.pid])
    while (ancestorPid > 1 && !visited.has(ancestorPid)) {
      visited.add(ancestorPid)
      if (excluded.has(ancestorPid)) { hasExcludedAncestor = true; break }
      const ancestorOwner = taggedOwnerByPid.get(ancestorPid)
      if (ancestorOwner === owner) { hasTaggedAncestor = true; break }
      const ancestor = byPid.get(ancestorPid)
      if (ancestor === undefined || ancestor.uid !== uid) break
      ancestorPid = ancestor.ppid
    }
    if (hasExcludedAncestor || hasTaggedAncestor) continue
    rootPids.push(row.pid)
  }

  if (rootPids.length === 0) return { supported: true, verified: true, items: [] }

  const [cwds, darwinArgs] = await Promise.all([
    readCwds(platform, rootPids, exec, procFs),
    platform === "darwin" ? readDarwinRootArgs(rootPids, exec) : Promise.resolve(new Map<number, string>()),
  ])

  const items: ScannedItem[] = []
  for (const rootPid of rootPids) {
    const row = byPid.get(rootPid)
    const info = inspected.get(rootPid)
    const owner = taggedOwnerByPid.get(rootPid)
    if (row === undefined || info === undefined || owner === undefined) continue

    const treePids = ownedTree(rows, rootPid, uid, excluded, pid => {
      const tag = taggedOwnerByPid.get(pid)
      return tag !== undefined && tag !== owner ? "skip-branch" : "include"
    })

    let rssSum = 0
    for (const pid of treePids) {
      const member = byPid.get(pid)
      if (member !== undefined) rssSum += member.rssMB
    }

    const startEpochSeconds = Math.floor(row.started / 1000)
    const verifiedName = platform === "linux" ? (info.verifiedName ?? WITHHELD_NAME) : (info.verifiedName ?? row.verifiedName)
    const args = platform === "darwin" ? darwinArgs.get(rootPid) : info.args
    const kind = classifyProcess({ pid: row.pid, kernelName: row.kernelName, args }, servicePid)
    const executable = formatExecutable(verifiedName, args, info.argv)
    const cwd = cwds.get(rootPid)

    items.push({
      ref: `local:${row.pid}:${startEpochSeconds}`,
      machine: { id: "local" },
      pid: row.pid,
      started: row.started,
      owner,
      kind,
      executable,
      ...(cwd === undefined ? {} : { cwd }),
      stop: { method: "signal-tree" },
      rssMB: round(rssSum, 1),
      processes: treePids.size,
    })
  }

  items.sort((a, b) => a.started - b.started || a.pid - b.pid)
  return { supported: true, verified: true, items }
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function isProcessAlive(pid: number, kill: KillFn): boolean {
  try {
    kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) !== "ESRCH"
  }
}

function sendSignal(pid: number, signal: NodeJS.Signals, kill: KillFn): "sent" | "gone" | "denied" {
  try {
    kill(pid, signal)
    return "sent"
  } catch (error) {
    const code = errorCode(error)
    if (code === "ESRCH") return "gone"
    if (code === "EPERM") return "denied"
    return "denied"
  }
}

function sameStartSecond(aMs: number, bMs: number): boolean {
  return Math.floor(aMs / 1000) === Math.floor(bMs / 1000)
}

function stopDescendantCheck(inspected: ReadonlyMap<number, InspectedProcess>, owner: string): DescendantPolicy {
  return pid => {
    const info = inspected.get(pid)
    // Signal only descendants positively tagged for this owner. An untagged
    // reading is not proof of no owner: the macOS helper can miss the first
    // environment entry when argv[0] is empty.
    if (info === undefined || !info.envVerified) return "skip-branch"
    if (info.owner !== owner) return "skip-branch"
    return "include"
  }
}

function addHostExcluded(
  rows: readonly PsRow[],
  byPid: ReadonlyMap<number, PsRow>,
  inspected: ReadonlyMap<number, InspectedProcess>,
  servicePid: number,
  excluded: Set<number>,
): void {
  for (const [pid, info] of inspected) {
    const row = byPid.get(pid)
    if (row !== undefined && isExcludedHostProcess(row, servicePid, info.args, info.exePath)) {
      excluded.add(pid)
      for (const child of descendants(rows, pid)) excluded.add(child)
    }
  }
}

/** Re-verifies pid, start time and OPENCODE_SESSION_ID ownership before
 * sending SIGTERM to the item's tree, waiting up to five seconds, then
 * escalating to SIGKILL for any verified survivors. */
export async function stopItem(item: StopTarget, deps: StopDeps = {}): Promise<StopOutcome> {
  const platform = deps.platform ?? process.platform
  if (!isSupportedPlatform(platform)) return "failed"
  if (!Number.isInteger(item.pid) || item.pid <= 1) return "failed"
  if (item.stop !== undefined && item.stop.method !== "signal-tree") return "failed"

  const exec = deps.exec ?? defaultExec
  const procFs = deps.procFs ?? defaultProcFs
  const kill = deps.kill ?? defaultKill
  const clock = deps.clock ?? defaultClock
  const servicePid = deps.servicePid ?? process.pid
  const uid = getUid(deps)
  const graceMs = deps.graceMs ?? DEFAULT_GRACE_MS
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS
  const killWaitMs = deps.killWaitMs ?? DEFAULT_KILL_WAIT_MS

  if (item.pid === servicePid) return "identity changed"

  // macOS requires the verified KERN_PROCARGS2 helper before sending any signal.
  const darwinHelper = platform === "darwin" ? await resolveDarwinHelper(deps) : undefined
  if (darwinHelper !== undefined && !darwinHelper.ok) return "unverified"

  let rows: PsRow[]
  try {
    rows = await execPsSnapshot(platform, exec)
  } catch {
    return "failed"
  }

  const byPid = new Map(rows.map(row => [row.pid, row]))
  const targetRow = byPid.get(item.pid)
  if (targetRow === undefined) return "already gone"

  const excluded = buildExcludedSet(rows, servicePid)
  if (targetRow.uid !== uid || excluded.has(targetRow.pid)) return "identity changed"
  if (!sameStartSecond(targetRow.started, item.started)) return "identity changed"

  const inspect = (pids: readonly number[]) =>
    platform === "darwin"
      ? inspectDarwinWithHelper(pids, (darwinHelper as { ok: true; path: string }).path, exec)
      : inspectLinuxProcesses(pids, procFs)
  const sameUserDescendants = (list: readonly PsRow[], lookup: ReadonlyMap<number, PsRow>, skip: ReadonlySet<number>) =>
    [...descendants(list, item.pid)].filter(pid => lookup.get(pid)?.uid === uid && !skip.has(pid))

  let inspectedMap: Map<number, InspectedProcess>
  try {
    inspectedMap = await inspect([item.pid, ...sameUserDescendants(rows, byPid, excluded)])
  } catch {
    return "failed"
  }

  addHostExcluded(rows, byPid, inspectedMap, servicePid, excluded)
  if (excluded.has(item.pid)) return "identity changed"

  const inspected = inspectedMap.get(item.pid)
  if (inspected === undefined || !inspected.envVerified) {
    return isProcessAlive(item.pid, kill) ? "identity changed" : "already gone"
  }
  if (inspected.owner !== item.owner) {
    return isProcessAlive(item.pid, kill) ? "identity changed" : "already gone"
  }

  // Record only verified branches of the item's tree with each member's start
  // time and tag; uninspectable descendants and their subtrees are skipped.
  const tree = ownedTree(rows, item.pid, uid, excluded, stopDescendantCheck(inspectedMap, item.owner))
  const recorded = new Map<number, { started: number; tag: string | undefined }>()
  for (const pid of tree) {
    const info = inspectedMap.get(pid)
    if (info === undefined || !info.envVerified) continue
    recorded.set(pid, { started: (byPid.get(pid) as PsRow).started, tag: info.owner })
  }

  let anySignaled = false
  let rootDenied = false
  for (const pid of recorded.keys()) {
    const status = sendSignal(pid, "SIGTERM", kill)
    if (status === "sent") anySignaled = true
    else if (status === "denied" && pid === item.pid) rootDenied = true
  }

  if (rootDenied) return "failed"
  if (!anySignaled) return "already gone"

  const deadline = clock.now() + graceMs
  const remaining = () => [...recorded.keys()].filter(pid => isProcessAlive(pid, kill))

  let alive = remaining()
  while (alive.length > 0 && clock.now() < deadline) {
    await clock.sleep(Math.min(pollMs, Math.max(1, deadline - clock.now())))
    alive = remaining()
  }

  if (alive.length === 0) return "stopped"

  // Escalate to SIGKILL only for survivors re-verified now: same user, not
  // excluded, same start second, inspectable env, and same tag as at SIGTERM;
  // plus newly spawned verified members under the still-verified root. Any PID
  // that failed verification (and its subtree) is never re-added.
  const verifiedSurvivors = new Set<number>()
  const rejectedPids = new Set<number>()
  try {
    const latestRows = await execPsSnapshot(platform, exec)
    const latestByPid = new Map(latestRows.map(row => [row.pid, row]))
    const latestExcluded = buildExcludedSet(latestRows, servicePid)
    const aliveRecorded = [...recorded.keys()].filter(pid => {
      const current = latestByPid.get(pid)
      return current !== undefined && current.uid === uid && !latestExcluded.has(pid)
    })
    const latestRoot = latestByPid.get(item.pid)
    const rootCandidate =
      latestRoot !== undefined &&
      latestRoot.uid === uid &&
      !latestExcluded.has(item.pid) &&
      sameStartSecond(latestRoot.started, item.started)
    const queriedPids = [
      ...new Set([...aliveRecorded, ...(rootCandidate ? sameUserDescendants(latestRows, latestByPid, latestExcluded) : [])]),
    ]
    const latestInspected = await inspect(queriedPids)
    addHostExcluded(latestRows, latestByPid, latestInspected, servicePid, latestExcluded)

    const rejectedLivePids = new Set<number>()
    for (const [pid, entry] of recorded) {
      const current = latestByPid.get(pid)
      const info = latestInspected.get(pid)
      const valid =
        current !== undefined &&
        current.uid === uid &&
        !latestExcluded.has(pid) &&
        sameStartSecond(current.started, entry.started) &&
        info !== undefined &&
        info.envVerified &&
        info.owner === entry.tag
      if (valid) verifiedSurvivors.add(pid)
      else {
        rejectedPids.add(pid)
        if (current !== undefined) rejectedLivePids.add(pid)
      }
    }

    const descendantCheck = stopDescendantCheck(latestInspected, item.owner)
    for (const pid of queriedPids) {
      if (latestByPid.has(pid) && descendantCheck(pid) === "skip-branch") {
        rejectedLivePids.add(pid)
      }
    }

    // Remove current descendants of rejected live processes from the final
    // signal set, while keeping separately verified orphans whose rejected
    // ancestor already exited or is no longer above them.
    for (const rejectedPid of rejectedLivePids) {
      verifiedSurvivors.delete(rejectedPid)
      for (const childPid of descendants(latestRows, rejectedPid)) {
        verifiedSurvivors.delete(childPid)
      }
    }

    if (verifiedSurvivors.has(item.pid)) {
      const blocked = new Set<number>([...latestExcluded, ...rejectedPids, ...rejectedLivePids])
      for (const pid of ownedTree(latestRows, item.pid, uid, blocked, descendantCheck)) {
        if (!rejectedPids.has(pid)) verifiedSurvivors.add(pid)
      }
    }
  } catch {
    return "failed"
  }

  if (verifiedSurvivors.size === 0) return "stopped"

  let killDenied = false
  for (const pid of verifiedSurvivors) {
    const status = sendSignal(pid, "SIGKILL", kill)
    if (status === "denied") killDenied = true
  }
  if (killDenied && isProcessAlive(item.pid, kill)) return "failed"

  const killDeadline = clock.now() + killWaitMs
  const survivorList = [...verifiedSurvivors]
  let afterKill = survivorList.filter(pid => isProcessAlive(pid, kill))
  while (afterKill.length > 0 && clock.now() < killDeadline) {
    await clock.sleep(Math.min(pollMs, Math.max(1, killDeadline - clock.now())))
    afterKill = survivorList.filter(pid => isProcessAlive(pid, kill))
  }

  return afterKill.length === 0 ? "stopped" : "failed"
}
