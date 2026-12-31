// CLI argument parsing, single-owner orchestration, reporting, and machines/clean commands.

import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { Writable } from "node:stream"
import { listTrackedPaths, normalizeAndValidateFetchPath, openFetchArchive } from "./remote-run-fetch.ts"
import { createSecretTarBase64Lines, selectSnapshotFiles } from "./remote-run-files.ts"
import {
  formatMachinesReport,
  formatProbeReading,
  headroomProblems,
  localPlatformTags,
  machineSatisfiesStaticTags,
  normalizeArch,
  normalizeOs,
  probeMachine,
  probeMachines,
  probeSatisfiesLiveTags,
  selectMachineAuto,
  uncheckedMetrics,
  type MachineProbeResult,
  type NormalizedArch,
  type NormalizedOs,
} from "./remote-run-probe.ts"
import { defaultRegistryPath, loadRegistry, type RemoteMachineConfig } from "./remote-run-registry.ts"
import { assertProjectAllowedOnMachine, resolveLocalRepository } from "./remote-run-repo.ts"
import { startSupervisedSession } from "./remote-run-session.ts"
import {
  buildAndPushSnapshot,
  computeCopyKey,
  defaultStateDir,
  getOrCreateClientId,
  pruneLocalSnapshotCache,
  type SnapshotBuildAndPushResult,
} from "./remote-run-snapshot.ts"
import { isSafeCopyKey, runSshCommand, type SshExecResult, type SshTransportConfig } from "./remote-run-ssh.ts"
import {
  buildCleanScript,
  buildListCopiesScript,
  buildSupervisorScript,
  cleanRunId,
  type CleanAction,
} from "./remote-run-supervisor.ts"

export type ParsedCommand =
  | { kind: "help" }
  | { kind: "machines" }
  | { kind: "clean"; machine: string; mode: "orphans" | "all" | "older-than"; olderThanDays?: number }
  | {
      kind: "run"
      onMachine?: string
      requireTags: string[]
      fetchPaths: string[]
      /** Set by --secrets or --no-secrets; undefined leaves it to the machine's sendSecretsByDefault. */
      secrets: boolean | undefined
      timeoutSec: number
      command: string[]
    }

export interface RemoteRunDeps {
  cwd?: string
  registryPath?: string
  stateDir?: string
  sshConfig?: SshTransportConfig & { probeTimeoutMs?: number }
  localPlatform?: { os: NormalizedOs; arch: NormalizedArch }
  heartbeatIntervalMs?: number
  heartbeatTimeoutSec?: number
  gracePeriodSec?: number
  pollIntervalSec?: string
  stdout?: Writable
  stderr?: Writable
  nowMs?: () => number
}

export const HELP_TEXT = `remote-run — run commands in a synced repository copy on another machine over SSH

Usage:
  remote-run -- sh -c 'npm ci && npm test'
  remote-run [--on <machine>] [--require <tag>]... [--fetch <path>]... [--secrets | --no-secrets] [--timeout <s>] -- <command> [args...]
  remote-run machines
  remote-run clean <machine> [--orphans | --older-than <days> | --all]

Notes:
  - The command after "--" is executed as an argument vector, never re-joined into a shell string.
    Use "-- sh -c '...'" for pipelines, && chains, redirects, or shell variables.
  - Long runs need a long shell timeout or a background shell in the caller.
  - Machines are configured in ~/.config/opencode/remote-machines.json (see remote-machines.example.json).
  - Each machine's allowedProjects lists the repositories that may be sent there, or is "all", and its
    sendSecretsByDefault decides whether secret files go along. Agents never edit either.
  - A machine past one of its limits (maxActiveRuns, maxLoadPerCore, minAvailableMemMB, minFreeDiskMB) is
    overloaded and refuses runs, also with --on; there is no override, and agents never edit the limits. Run
    the work elsewhere or defer it. Without --on, the machine furthest from its limits is chosen.
  - "remote-run machines" shows each machine's live load, active runs, and whether it is available or overloaded.
  - Exit codes: remote command exit code passes through; 124 = timeout; 125 = remote-run failure
    (not started, including overloaded; connection lost, unconfirmed secret removal, or --fetch failed after exit 0).

Options (run):
  --on <machine>       Run on a specific configured SSH alias instead of auto-selecting. Still refused when overloaded.
  --require <tag>      Require a machine tag or live OS/arch tag (macos, linux, arm64, x86_64). Repeatable.
  --fetch <path>       Copy a relative output file/directory back after the run (never overwrites tracked,
                       .git, or .env* files). Repeatable.
  --secrets            Send secret files (.env*, secrets/, keys; including gitignored ones) for this run. Only needed
                       where sendSecretsByDefault is false. They never enter Git and are deleted when the run ends.
  --no-secrets         Withhold secret files for this run.
  --timeout <s>        Kill the remote command after <s> seconds (exits 124).
  -h, --help           Show this help text.

Options (clean):
  --orphans            Remove unlocked copies whose local worktree no longer exists.
  --older-than <days>  Remove unlocked copies not used for at least <days> days.
  --all                Remove all unlocked copies created by this client on <machine>.
`

function writeLine(stream: Writable, line: string): void {
  stream.write(`${line}\n`)
}

function sshFailureDetail(res: SshExecResult): string {
  if (res.timedOut) return "ssh timed out"
  const trimmed = res.stderr.trim()
  return trimmed.length > 0 ? trimmed : `ssh exited ${String(res.exitCode)}`
}

export function parseRemoteRunArgs(argv: string[]): ParsedCommand {
  if (argv.length === 0) throw new Error("missing command (run `remote-run --help` for usage)")
  const first = argv[0]
  if (first === "-h" || first === "--help") return { kind: "help" }
  if (first === "machines") {
    if (argv.length > 1) {
      if (argv[1] === "-h" || argv[1] === "--help") return { kind: "help" }
      throw new Error(`unexpected argument to "machines": ${argv[1]}`)
    }
    return { kind: "machines" }
  }
  if (first === "clean") {
    if (argv[1] === "-h" || argv[1] === "--help") return { kind: "help" }
    if (argv.length < 2) {
      throw new Error("clean requires <machine> and one of --orphans, --older-than <days>, or --all")
    }
    const machine = argv[1]
    if (machine.startsWith("-")) throw new Error(`expected machine alias after "clean", got "${machine}"`)
    let mode: "orphans" | "all" | "older-than" | undefined
    let olderThanDays: number | undefined
    for (let i = 2; i < argv.length; i++) {
      const arg = argv[i]
      if (arg === "--orphans" || arg === "--all") {
        if (mode !== undefined) throw new Error("specify only one clean mode (--orphans, --older-than, or --all)")
        mode = arg === "--all" ? "all" : "orphans"
      } else if (arg === "--older-than") {
        if (mode !== undefined) throw new Error("specify only one clean mode (--orphans, --older-than, or --all)")
        const rawDays = argv[++i]
        if (rawDays === undefined) throw new Error("--older-than requires a number of days")
        const days = Number(rawDays)
        if (!Number.isFinite(days) || days < 0) {
          throw new Error(`--older-than must be a non-negative number of days (got "${rawDays}")`)
        }
        mode = "older-than"
        olderThanDays = days
      } else {
        throw new Error(`unknown option to "clean": ${arg}`)
      }
    }
    if (mode === undefined) throw new Error("clean requires one of --orphans, --older-than <days>, or --all")
    return { kind: "clean", machine, mode, olderThanDays }
  }

  let onMachine: string | undefined
  const requireTags: string[] = []
  const fetchPaths: string[] = []
  let secrets: boolean | undefined
  let timeoutSec = 0
  let separatorIndex = -1

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--") {
      separatorIndex = i
      break
    }
    if (arg === "-h" || arg === "--help") return { kind: "help" }
    if (arg === "--secrets" || arg === "--no-secrets") {
      const value = arg === "--secrets"
      if (secrets === !value) throw new Error("specify only one of --secrets and --no-secrets")
      secrets = value
      continue
    }
    if (arg === "--on" || arg === "--require" || arg === "--fetch" || arg === "--timeout") {
      const value = argv[++i]
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        const desc =
          arg === "--on"
            ? "a machine alias"
            : arg === "--require"
              ? "a tag"
              : arg === "--fetch"
                ? "a relative path"
                : "a positive number of seconds"
        throw new Error(`${arg} requires ${desc}`)
      }
      if (arg === "--on") {
        if (onMachine !== undefined) throw new Error("--on may only be specified once")
        onMachine = value
      } else if (arg === "--require") {
        requireTags.push(value)
      } else if (arg === "--fetch") {
        fetchPaths.push(value)
      } else {
        const parsed = Number(value)
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error(`--timeout must be a positive number of seconds (got "${value}")`)
        }
        timeoutSec = Math.ceil(parsed)
      }
      continue
    }
    throw new Error(`unknown option or missing "--" before command: ${arg}`)
  }

  if (separatorIndex === -1) throw new Error('missing "--" before remote command (see `remote-run --help`)')
  const command = argv.slice(separatorIndex + 1)
  if (command.length === 0) throw new Error('missing command after "--"')
  return { kind: "run", onMachine, requireTags, fetchPaths, secrets, timeoutSec, command }
}

function formatSnapshotTrace(snapshot: SnapshotBuildAndPushResult, sentSecretsCount: number): string {
  const parts: string[] =
    snapshot.localHeadShort !== undefined
      ? [
          `HEAD ${snapshot.localHeadShort}`,
          snapshot.hasUncommittedChanges ? "+uncommitted" : "clean",
          ...(snapshot.committedSecretsExcluded && sentSecretsCount === 0 ? ["committed secrets excluded"] : []),
        ]
      : ["unborn HEAD", "+uncommitted"]
  if (sentSecretsCount > 0) {
    parts.push(`+${sentSecretsCount} ${sentSecretsCount === 1 ? "secret" : "secrets"}`)
  }
  return `(${parts.join(", ")})`
}

async function handleMachinesCommand(
  deps: Required<Pick<RemoteRunDeps, "registryPath" | "stdout" | "stderr">> & RemoteRunDeps,
): Promise<number> {
  const reg = loadRegistry(deps.registryPath)
  const list = reg.status === "ok" ? Object.values(reg.machines) : []
  if (list.length === 0) {
    writeLine(deps.stdout, "No remote machines configured")
    return 0
  }
  const probes = await probeMachines(list, deps.sshConfig)
  writeLine(deps.stdout, formatMachinesReport(list, probes))
  return 0
}

async function handleCleanCommand(
  parsed: Extract<ParsedCommand, { kind: "clean" }>,
  deps: Required<Pick<RemoteRunDeps, "registryPath" | "stateDir" | "stdout" | "stderr">> & RemoteRunDeps,
): Promise<number> {
  const reg = loadRegistry(deps.registryPath)
  if (reg.status === "missing") {
    writeLine(deps.stderr, "remote-run: not started: No remote machines configured")
    return 125
  }
  const machine = reg.machines[parsed.machine]
  if (machine === undefined) {
    writeLine(deps.stderr, `remote-run: not started: unknown machine "${parsed.machine}"`)
    return 125
  }

  const clientId = getOrCreateClientId(deps.stateDir)
  const listed = await runSshCommand(machine.alias, buildListCopiesScript(machine.workRoot, clientId), {
    ...deps.sshConfig,
    timeoutMs: 15_000,
  })
  if (listed.exitCode !== 0) {
    writeLine(deps.stderr, `remote-run: failed to list copies on ${machine.alias}: ${sshFailureDetail(listed)}`)
    return 125
  }

  const nowSec = Math.floor((deps.nowMs ? deps.nowMs() : Date.now()) / 1000)
  const actions: CleanAction[] = []
  const messages: string[] = []
  for (const line of listed.stdout.split("\n")) {
    const [tag, key, localWorktree, lastUsedAt, locked, hasSecrets] = line.split("\t")
    if (tag !== "COPY" || !isSafeCopyKey(key)) continue
    const remove =
      parsed.mode === "all" ||
      (parsed.mode === "orphans" && !existsSync(localWorktree)) ||
      (parsed.olderThanDays !== undefined && nowSec - Number(lastUsedAt) >= parsed.olderThanDays * 86_400)
    if (!remove && hasSecrets !== "1") continue
    if (locked === "1") {
      if (remove) messages.push(`skipped ${key} on ${machine.alias} (locked)`)
    } else {
      actions.push({ action: remove ? "remove" : "sweep", key, lastUsedAt })
    }
  }

  const failed: string[] = []
  if (actions.length > 0) {
    const script = buildCleanScript(machine.workRoot, clientId, cleanRunId(randomBytes(8).toString("hex")), actions)
    const cleaned = await runSshCommand(machine.alias, script, deps.sshConfig)
    if (cleaned.exitCode !== 0) {
      writeLine(deps.stderr, `remote-run: clean failed on ${machine.alias}: ${sshFailureDetail(cleaned)}`)
      return 125
    }
    const results = cleaned.stdout.split("\n").map(line => line.split("\t"))
    for (const { key } of actions) {
      const [status, , secretsRemoved] = results.find(fields => fields[1] === key) ?? ["GONE"]
      if (status === "REMOVED") messages.push(`removed ${key} on ${machine.alias}`)
      else if (status === "SWEPT") messages.push(`cleaned ${secretsRemoved} leftover secret(s) in ${key} on ${machine.alias}`)
      else if (status === "LOCKED") messages.push(`skipped ${key} on ${machine.alias} (locked)`)
      else if (status === "USED") messages.push(`skipped ${key} on ${machine.alias} (used since it was listed)`)
      else if (status === "FAILED") failed.push(key)
    }
  }
  pruneLocalSnapshotCache(deps.stateDir, new Set(Object.keys(reg.machines)))

  for (const message of messages) writeLine(deps.stdout, message)
  if (failed.length > 0) {
    writeLine(deps.stderr, `remote-run: failed to clean ${failed.join(", ")} on ${machine.alias}`)
    return 125
  }
  if (messages.length === 0) writeLine(deps.stdout, `No matching copies to remove on ${machine.alias}.`)
  return 0
}

async function handleRunCommand(
  parsed: Extract<ParsedCommand, { kind: "run" }>,
  deps: Required<Pick<RemoteRunDeps, "cwd" | "registryPath" | "stateDir" | "stdout" | "stderr">> & RemoteRunDeps,
): Promise<number> {
  const reg = loadRegistry(deps.registryPath)
  const allMachines = reg.status === "ok" ? Object.values(reg.machines) : []
  if (allMachines.length === 0) {
    writeLine(deps.stderr, "remote-run: not started: No remote machines configured")
    return 125
  }
  if (parsed.onMachine !== undefined && reg.status === "ok" && reg.machines[parsed.onMachine] === undefined) {
    writeLine(deps.stderr, `remote-run: not started: unknown machine "${parsed.onMachine}"`)
    return 125
  }

  const repo = resolveLocalRepository(deps.cwd)
  const trackedPaths = parsed.fetchPaths.length > 0 ? listTrackedPaths(repo.worktreeRoot) : new Set<string>()
  const fetchPaths = parsed.fetchPaths.map(raw =>
    normalizeAndValidateFetchPath(raw, repo.relativeSubdir, trackedPaths),
  )

  let machine: RemoteMachineConfig
  let probe: MachineProbeResult
  if (parsed.onMachine !== undefined && reg.status === "ok") {
    const target = reg.machines[parsed.onMachine]
    assertProjectAllowedOnMachine(repo, target)
    if (parsed.requireTags.length > 0) {
      if (!machineSatisfiesStaticTags(target, parsed.requireTags)) {
        writeLine(deps.stderr, `remote-run: not started: machine "${target.alias}" does not satisfy --require ${parsed.requireTags.join(", ")}`)
        return 125
      }
    }
    probe = await probeMachine(target, deps.sshConfig)
    if (!probe.reachable) {
      writeLine(deps.stderr, `remote-run: not started: machine "${target.alias}" unreachable (${probe.error ?? "ssh failed"})`)
      return 125
    }
    if (parsed.requireTags.length > 0 && !probeSatisfiesLiveTags(probe, parsed.requireTags)) {
      writeLine(deps.stderr, `remote-run: not started: machine "${target.alias}" (${probe.os}/${probe.arch}) does not satisfy --require ${parsed.requireTags.join(", ")}`)
      return 125
    }
    const problems = headroomProblems(target, probe)
    if (problems.length > 0) {
      writeLine(deps.stderr, `remote-run: not started: machine "${target.alias}" is overloaded: ${problems.join("; ")} [${formatProbeReading(target, probe)}]. Run this elsewhere or defer it.`)
      return 125
    }
    machine = target
  } else {
    const selected = await selectMachineAuto(allMachines, repo, parsed.requireTags, {
      localPlatform: deps.localPlatform ?? localPlatformTags(),
      sshConfig: deps.sshConfig,
    })
    machine = selected.machine
    probe = selected.probe
  }

  const clientId = getOrCreateClientId(deps.stateDir)
  const copyKey = computeCopyKey(clientId, repo.worktreeRoot)
  const runId = randomBytes(8).toString("hex")
  const notStarted = (reason: string): number => {
    writeLine(deps.stderr, `remote-run: not started: ${reason}`)
    return 125
  }

  const sendSecrets = parsed.secrets === undefined ? machine.sendSecretsByDefault : parsed.secrets
  const selection = selectSnapshotFiles(repo.worktreeRoot, { includeSecrets: sendSecrets })
  const secretPaths = selection.secrets.map(item => item.path)
  const secretLines =
    secretPaths.length === 0
      ? []
      : [
          ...secretPaths.map(path => `SECRET:${path}`),
          "SECRETS_BEGIN",
          ...createSecretTarBase64Lines(repo.worktreeRoot, secretPaths),
          "SECRETS_END",
        ]

  const archive = fetchPaths.length > 0 ? openFetchArchive() : undefined
  // This one session owns the lock, secrets, command, cleanup, and --fetch; closing its stdin ends all of them.
  const session = startSupervisedSession({
    alias: machine.alias,
    script: buildSupervisorScript({
      workRoot: machine.workRoot,
      copyKey,
      remotePath: machine.path,
      env: machine.env,
      relativeSubdir: repo.relativeSubdir,
      runId,
      clientId,
      localWorktree: repo.worktreeRoot,
      timeoutSec: parsed.timeoutSec,
      heartbeatTimeoutSec: deps.heartbeatTimeoutSec ?? 25,
      gracePeriodSec: deps.gracePeriodSec ?? 2,
      pollIntervalSec: deps.pollIntervalSec ?? "0.5",
      maxActiveRuns: machine.maxActiveRuns,
      fetchPaths,
      command: parsed.command,
    }),
    stdout: deps.stdout,
    stderr: deps.stderr,
    onArchive: bytes => archive?.write(bytes),
    heartbeatIntervalMs: deps.heartbeatIntervalMs ?? 5_000,
    sshConfig: deps.sshConfig,
  })
  const sessionEnded = new AbortController()
  void session.closed.then(() => sessionEnded.abort())
  let interrupted = false
  const onSignal = () => {
    interrupted = true
    sessionEnded.abort()
    void session.end()
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  try {
    const ready = await session.ready
    if (ready === undefined) return notStarted(interrupted ? "interrupted" : session.failure())

    const pushed = await buildAndPushSnapshot({
      repoRoot: repo.worktreeRoot,
      machineAlias: machine.alias,
      remoteWorkRoot: machine.workRoot,
      remotePath: machine.path,
      copyKey,
      remoteTip: ready.remoteTip,
      stateDir: deps.stateDir,
      runId,
      selection,
      sshConfig: deps.sshConfig,
      signal: sessionEnded.signal,
    }).catch((error: unknown) => {
      // Losing the session is what stopped it, so that is the reason to report.
      if (interrupted) return "interrupted"
      if (sessionEnded.signal.aborted) return session.failure()
      throw error
    })
    if (typeof pushed === "string") return notStarted(pushed)
    const snapshot = pushed
    pruneLocalSnapshotCache(deps.stateDir, new Set(allMachines.map(item => item.alias)))

    const platform = `${normalizeOs(ready.os)}/${normalizeArch(ready.arch)}`
    writeLine(deps.stderr, `remote-run: ${machine.alias} (${platform}) snapshot ${snapshot.shortCommit} ${formatSnapshotTrace(snapshot, secretPaths.length)}`)
    if (parsed.onMachine === undefined) writeLine(deps.stderr, `remote-run: selected ${machine.alias} (${formatProbeReading(machine, probe)})`)
    const unchecked = uncheckedMetrics(probe)
    if (unchecked.length > 0) writeLine(deps.stderr, `remote-run: ${machine.alias} did not report ${unchecked.join(", ")}, so overload was only partly checked`)
    if (ready.leftoverSecretsRemoved > 0) {
      writeLine(deps.stderr, `remote-run: removed ${ready.leftoverSecretsRemoved} leftover secret(s) from previous run on ${machine.alias}`)
    }
    if (sendSecrets) {
      for (const path of selection.skippedSecretSymlinks) writeLine(deps.stderr, `remote-run: skipping secret symlink ${path}`)
      for (const item of selection.secrets) writeLine(deps.stderr, `remote-run: sending secret ${item.path} (${item.reason})`)
      if (parsed.secrets === true && secretPaths.length === 0) writeLine(deps.stderr, "remote-run: --secrets requested, no matching secret files found")
    } else {
      for (const item of selection.excluded) writeLine(deps.stderr, `remote-run: excluded ${item.path} (${item.reason})`)
    }

    const orphans = ready.otherCopies.filter(copy => isSafeCopyKey(copy.key) && !existsSync(copy.localWorktree))
    session.send([...orphans.map(copy => `ORPHAN:${copy.key}`), `SYNC:${snapshot.commit}`, ...secretLines, "RUN"])

    const started = await session.running
    const done = await session.done
    const secretsRemoved = done?.secretsOk === true
    const suffix =
      secretPaths.length === 0 ? "" : secretsRemoved ? "; secrets removed" : "; secret removal could not be confirmed"

    if (interrupted) {
      writeLine(deps.stderr, `remote-run: interrupted; result unknown${suffix}`)
      return 125
    }
    if ((started && done === undefined) || ["stdin_closed", "heartbeat_lost", "signal"].includes(done?.reason ?? "")) {
      writeLine(deps.stderr, `remote-run: connection lost; result unknown${suffix}`)
      return 125
    }
    if (done === undefined || done.reason === "setup_failed") {
      return notStarted(`${session.failure()}${suffix}`)
    }
    if (done.reason === "not_isolated") {
      return notStarted(`could not isolate the remote process group on ${machine.alias}${suffix}`)
    }

    const exitCode = done.reason === "timeout" ? 124 : done.childRc
    const problems: string[] = []
    // Everything remote is already finished; at most the rest of the archive still has to arrive.
    if (archive !== undefined && secretsRemoved) await session.archived
    await session.end(5_000)
    if (!secretsRemoved) {
      const problem = `${secretPaths.length > 0 ? "secret removal" : "cleanup"} could not be confirmed`
      if (archive !== undefined) writeLine(deps.stderr, `remote-run: fetch skipped because ${problem}`)
      problems.push(problem)
    } else if (archive !== undefined) {
      if (interrupted) {
        writeLine(deps.stderr, `remote-run: interrupted before --fetch finished; command exited ${done.childRc} on ${machine.alias}${suffix}`)
        return 125
      }
      const fetchProblems = archive.apply({
        alias: machine.alias,
        repoRoot: repo.worktreeRoot,
        relPaths: fetchPaths,
        report: session.fetchReport(),
      })
      for (const problem of fetchProblems) writeLine(deps.stderr, `remote-run: ${problem}`)
      if (fetchProblems.length > 0) problems.push("fetch failed")
    }

    if (exitCode === 0 && problems.length > 0) {
      writeLine(deps.stderr, `remote-run: ${problems.join("; ")} after command exited 0 on ${machine.alias}`)
      return 125
    }
    const timeoutNote = done.reason === "timeout" ? `timed out after ${parsed.timeoutSec}s; ` : ""
    writeLine(deps.stderr, `remote-run: ${timeoutNote}command exited ${exitCode} on ${machine.alias}${suffix}`)
    return exitCode
  } finally {
    await session.end()
    archive?.discard()
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

export async function runRemoteRun(argv: string[], deps: RemoteRunDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? process.stdout
  const stderr = deps.stderr ?? process.stderr
  const cwd = deps.cwd ?? process.cwd()
  const registryPath = deps.registryPath ?? defaultRegistryPath()
  const stateDir = deps.stateDir ?? defaultStateDir()

  let parsed: ParsedCommand
  try {
    parsed = parseRemoteRunArgs(argv)
  } catch (error) {
    writeLine(stderr, `remote-run: not started: ${error instanceof Error ? error.message : String(error)}`)
    return 125
  }
  if (parsed.kind === "help") {
    stdout.write(HELP_TEXT)
    return 0
  }
  try {
    if (parsed.kind === "machines") return await handleMachinesCommand({ ...deps, registryPath, stdout, stderr })
    if (parsed.kind === "clean") return await handleCleanCommand(parsed, { ...deps, registryPath, stateDir, stdout, stderr })
    return await handleRunCommand(parsed, { ...deps, cwd, registryPath, stateDir, stdout, stderr })
  } catch (error) {
    writeLine(stderr, `remote-run: not started: ${error instanceof Error ? error.message : String(error)}`)
    return 125
  }
}
