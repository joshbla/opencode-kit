// Launching the unmodified official `agy acp` server and accounting for every process it leaves behind.
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { isAbsolute } from "node:path"
import { supervisor, windowsProcesses } from "./windows-job.ts"

export type ProcessRow = { pid: number; parent: number; start: string; command: string }

/** Everything `agy acp` receives from this environment. An allowlist, so API keys, ADC settings and the variables
 * of the agent running this script never reach it; agy then has only its own cached sign-in to use. */
export const INHERITED = ["HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "SHELL", "LANG"] as const
const WINDOWS = new Set([...INHERITED, "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "USERNAME",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"])
export function agyEnvironment(source: NodeJS.ProcessEnv, platform = process.platform): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { AGY_CLI_DISABLE_AUTO_UPDATE: "1" }
  if (platform === "win32") {
    for (const key of Object.keys(source)) {
      const name = key.toUpperCase()
      if (WINDOWS.has(name) && source[key] !== undefined) env[name] = source[key]
    }
    return env
  }
  for (const name of INHERITED) if (source[name] !== undefined) env[name] = source[name]
  return env
}

export function processes(): ProcessRow[] {
  if (process.platform === "win32") return windowsProcesses()
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,lstart=,comm="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 ** 2, env: { ...process.env, LC_ALL: "C" } })
  if (result.status !== 0) throw new Error(`Cannot list processes: ${result.stderr}`)
  return result.stdout.trim().split("\n").map(line => {
    const words = line.trim().split(/\s+/)
    return { pid: Number(words[0]), parent: Number(words[1]), start: words.slice(2, 7).join(" "), command: words.slice(7).join(" ") }
  })
}

export function tree(root: number, rows: readonly ProcessRow[]): ProcessRow[] {
  const members = new Set([root])
  for (let size = 0; size !== members.size;) {
    size = members.size
    for (const row of rows) if (members.has(row.parent)) members.add(row.pid)
  }
  return rows.filter(row => members.has(row.pid))
}

/** Which of `known` still run, matched by start time so a reused PID never counts. */
export function survivors(known: readonly ProcessRow[], rows: readonly ProcessRow[]) {
  const starts = new Map(rows.map(row => [row.pid, row.start]))
  return known.filter(row => starts.get(row.pid) === row.start)
}

export type Shutdown = { exited: boolean; code: number | null; signal: NodeJS.Signals | null; forced: boolean; leftovers: ProcessRow[]; remaining: ProcessRow[]
  /** Why the check for leftover descendants is incomplete; empty when it is complete. */
  problems: string[] }

export class AgyProcess {
  readonly child: ChildProcessWithoutNullStreams
  readonly exited: Promise<void>
  stderr = ""
  private readonly known = new Map<string, ProcessRow>()
  private readonly graceMs: number
  private readonly list: () => ProcessRow[]
  private ending: Promise<Shutdown> | undefined

  constructor(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, { graceMs = 5000, list = processes }: { graceMs?: number; list?: () => ProcessRow[] } = {}) {
    this.graceMs = graceMs
    this.list = list
    const windows = process.platform === "win32"
    if (windows && !isAbsolute(command)) throw new Error("Windows ACP requires an absolute executable path")
    this.child = windows
      ? spawn(supervisor(), [String(process.pid), command, ...args], { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
      : spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true })
    const onParentExit = () => {
      if (this.running) {
        try { process.kill(-this.child.pid!, "SIGKILL") } catch {}
      }
    }
    if (!windows) process.once("exit", onParentExit)
    this.child.stderr.on("data", chunk => { this.stderr = (this.stderr + chunk).slice(-100_000) })
    this.exited = new Promise(resolve => {
      this.child.once("close", () => { process.removeListener("exit", onParentExit); resolve() })
      this.child.once("error", error => {
        this.stderr += String(error)
        if (this.child.pid === undefined) { process.removeListener("exit", onParentExit); resolve() }
      })
    })
  }

  /** Adds the current descendants to the set checked at shutdown; those that detach later are still recognized. */
  observe() {
    const { pid } = this.child
    if (pid !== undefined && this.running) for (const row of tree(pid, this.list())) this.known.set(`${row.pid} ${row.start}`, row)
    return [...this.known.values()]
  }

  /** Closes stdin, allows a clean exit, then kills whatever is left of the observed process tree. Never rejects:
   * agy is stopped even when processes cannot be listed, and `problems` says what could not be checked. */
  shutdown(): Promise<Shutdown> {
    if (this.ending === undefined) this.ending = this.end()
    return this.ending
  }

  private get running() { return this.child.pid !== undefined && this.child.exitCode === null && this.child.signalCode === null }

  private async end(): Promise<Shutdown> {
    const problems: string[] = []
    const attempt = <T>(what: string, action: () => T): T | undefined => {
      try { return action() } catch (error) { problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`); return undefined }
    }
    const signal = (pid: number, name: NodeJS.Signals) => attempt(`Could not send ${name} to ${pid}`, () => {
      try { process.kill(pid, name) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error }
    })
    const windows = process.platform === "win32"
    if (!windows) attempt("Descendants were not listed before shutdown", () => this.observe())
    attempt("Could not close agy's input", () => this.child.stdin.end())
    if (windows) {
      // The supervisor's exit closes the job, including when ACP exits before its own commands.
      // Never send a signal to a PID from a snapshot on Windows.
      const forced = !await this.within(this.graceMs)
      if (forced && this.running) attempt("Could not stop the ACP job", () => this.child.kill("SIGKILL"))
      const exited = await this.within(this.graceMs)
      return { exited, code: this.child.exitCode, signal: this.child.signalCode, forced, leftovers: [], remaining: [], problems }
    }
    let forced = false
    if (!await this.within(this.graceMs)) {
      forced = true
      attempt("Descendants were not listed before SIGTERM", () => this.observe())
      if (this.running) signal(this.child.pid!, "SIGTERM")
      // agy leads its own process group, so this reaches its direct commands even when nothing could be listed.
      if (!await this.within(this.graceMs) && this.running) signal(-this.child.pid!, "SIGKILL")
    }
    if (this.child.pid !== undefined && this.known.size === 0) problems.push("agy's descendants were never listed, so leftovers cannot be ruled out")
    const known = [...this.known.values()]
    const alive = () => attempt("Leftover processes could not be checked", () => survivors(known, this.list()))
    const found = alive()
    const leftovers = found === undefined ? [] : found
    for (const row of leftovers) { forced = true; signal(row.pid, "SIGKILL") }
    let remaining = leftovers
    for (let check = 0; remaining.length > 0 && check < 10; check++) {
      await new Promise(resolve => setTimeout(resolve, 50))
      const now = alive()
      if (now === undefined) break
      remaining = now.filter(row => leftovers.some(item => item.pid === row.pid))
    }
    const exited = await this.within(this.graceMs)
    return { exited, code: this.child.exitCode, signal: this.child.signalCode, forced, leftovers, remaining, problems }
  }

  private async within(ms: number) {
    let timer: NodeJS.Timeout | undefined
    const done = await Promise.race([this.exited.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms) })])
    clearTimeout(timer)
    return done
  }
}
