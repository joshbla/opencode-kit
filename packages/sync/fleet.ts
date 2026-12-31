// Concurrent hardened SSH fleet deployer for oc-sync.
// Reuses the remote-machines.json registry, never interpolates unquoted strings,
// and aggregates structured per-host JSON results with exit-2 migration propagation.

import { spawn } from "node:child_process"
import { homedir } from "node:os"
import {
  defaultRegistryPath,
  isSafeAlias,
  loadRegistry,
  type RemoteMachineConfig,
} from "@opencode-kit/remote-run/registry"
import { buildSanitizedSshEnv, shellQuote } from "@opencode-kit/remote-run/ssh"
import { EXIT_ERROR, EXIT_MIGRATION_REQUIRED, EXIT_OK } from "./migrations.ts"
import { quotePowerShellLiteral } from "./state.ts"

export type FleetSshResult = {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type FleetDeployOptions = {
  readonly fleetFile?: string
  readonly homeDir?: string
  readonly to?: string
  readonly dryRun?: boolean
  readonly hotOnly?: boolean
  readonly restart?: boolean
  readonly concurrency?: number
  readonly runSsh?: (args: readonly string[]) => Promise<FleetSshResult>
}

export type FleetHostResult = {
  readonly alias: string
  readonly ok: boolean
  readonly exitCode: number
  readonly result: unknown | null
  readonly error?: string
  readonly stderr?: string
}

export type FleetDeployResult = {
  readonly ok: boolean
  readonly exitCode: 0 | 1 | 2
  readonly hosts: readonly FleetHostResult[]
}

const DEFAULT_CONCURRENCY = 4
const CONNECT_TIMEOUT_SEC = 15

export function assertSafeFleetAlias(alias: string): string {
  if (
    typeof alias !== "string" ||
    alias.length === 0 ||
    alias.startsWith("-") ||
    /[\s\0\r\n\u0000-\u001f\u007f]/.test(alias) ||
    !isSafeAlias(alias)
  ) {
    throw new Error(
      `Invalid SSH host alias ${JSON.stringify(alias)}: must start with an alphanumeric character and contain only letters, digits, ".", "_", or "-".`,
    )
  }
  return alias
}

export type FleetTargetShell = "posix" | "powershell" | "unsupported-windows"

export type FleetTargetMachine = Pick<RemoteMachineConfig, "path"> &
  Partial<Pick<RemoteMachineConfig, "alias" | "tags" | "workRoot">>

function looksLikeWindowsPath(value: string): boolean {
  return value.includes(";") || /(?:^|;)[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
}

function looksLikeWindowsWorkRoot(value: string | undefined): boolean {
  return typeof value === "string" && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\"))
}

export function detectFleetTargetShell(machine: FleetTargetMachine): FleetTargetShell {
  const tags = new Set((machine.tags ?? []).map((tag) => tag.trim().toLowerCase()))
  const hasPowerShellTag = tags.has("powershell") || tags.has("pwsh")
  const hasCmdTag = tags.has("cmd")
  const hasWindowsTag = tags.has("windows") || tags.has("win32")
  const hasPosixTag = tags.has("posix") || tags.has("wsl") || tags.has("git-bash")

  if (hasPowerShellTag && !hasCmdTag) {
    return "powershell"
  }
  if (hasCmdTag) {
    return "unsupported-windows"
  }
  const winPath = looksLikeWindowsPath(machine.path)
  const winRoot = looksLikeWindowsWorkRoot(machine.workRoot)
  if (hasWindowsTag) {
    if (hasPosixTag && !winPath && !winRoot) {
      return "posix"
    }
    return "unsupported-windows"
  }
  if (winPath || winRoot) {
    return "unsupported-windows"
  }
  return "posix"
}

export function buildFleetRemoteCommand(
  machine: FleetTargetMachine,
  options: Pick<FleetDeployOptions, "dryRun" | "hotOnly" | "restart"> = {},
): string {
  if (typeof machine.path !== "string" || machine.path.trim().length === 0 || /[\0\r\n]/.test(machine.path)) {
    throw new Error("Remote machine PATH must be a non-empty single-line string without NUL or newline characters.")
  }
  const args = ["oc-sync", "apply", "--non-interactive", "--json"]
  if (options.dryRun === true) args.push("--dry-run")
  if (options.hotOnly === true) args.push("--hot-only")
  if (options.restart === true) args.push("--restart")

  const targetShell = detectFleetTargetShell(machine)
  if (targetShell === "powershell") {
    const psArgs = ["oc-sync.cmd", ...args.slice(1)]
    return `$env:PATH = ${quotePowerShellLiteral(machine.path)} + ';' + $env:PATH; & ${psArgs.join(" ")}; exit $LASTEXITCODE`
  }
  if (targetShell === "unsupported-windows") {
    const label = machine.alias !== undefined ? ` ${JSON.stringify(machine.alias)}` : ""
    throw new Error(
      `Refusing to send POSIX \`env PATH=...\` command to Windows/non-POSIX SSH target${label}: target OpenSSH shell semantics are ambiguous (cmd.exe vs PowerShell). Add tag "powershell" to the host in remote-machines.json if its OpenSSH DefaultShell is PowerShell, or run \`oc-sync apply\` directly on that host.`,
    )
  }
  return `env ${shellQuote(`PATH=${machine.path}`)} ${args.join(" ")}`
}

export function buildFleetSshArgs(alias: string, remoteCmd: string): readonly string[] {
  const safeAlias = assertSafeFleetAlias(alias)
  return [
    "-o",
    "BatchMode=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    `ConnectTimeout=${CONNECT_TIMEOUT_SEC}`,
    "--",
    safeAlias,
    remoteCmd,
  ]
}

async function defaultRunSsh(args: readonly string[]): Promise<FleetSshResult> {
  return await new Promise<FleetSshResult>((resolvePromise) => {
    const child = spawn("ssh", [...args], {
      stdio: ["ignore", "pipe", "pipe"],
      env: buildSanitizedSshEnv(),
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk
    })
    child.on("error", (error) => {
      resolvePromise({
        exitCode: EXIT_ERROR,
        stdout,
        stderr: stderr.length > 0 ? `${stderr}\n${error.message}` : error.message,
      })
    })
    child.on("close", (code, signal) => {
      const exitCode = typeof code === "number" ? code : EXIT_ERROR
      const suffix = signal !== null ? `SSH terminated by signal ${signal}.` : ""
      const combinedStderr = suffix.length > 0 ? (stderr.length > 0 ? `${stderr}\n${suffix}` : suffix) : stderr
      resolvePromise({ exitCode, stdout, stderr: combinedStderr })
    })
  })
}

function tryParseJson(raw: string): { ok: true; value: unknown } | { ok: false; message: string } {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    return { ok: false, message: "Remote oc-sync produced empty stdout." }
  }
  try {
    return { ok: true, value: JSON.parse(trimmed) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `Remote oc-sync returned invalid JSON: ${detail}` }
  }
}

function validateRemotePayload(
  value: unknown,
):
  | {
      readonly ok: true
      readonly record: Record<string, unknown>
      readonly payloadOk: boolean
      readonly exitCode?: number
    }
  | { readonly ok: false; readonly message: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      ok: false,
      message: "Remote oc-sync returned a non-object JSON payload.",
    }
  }
  const record = value as Record<string, unknown>
  if (typeof record.ok !== "boolean") {
    return {
      ok: false,
      message: "Remote oc-sync JSON payload is missing a boolean `ok` field.",
    }
  }
  if (record.exitCode !== undefined && typeof record.exitCode !== "number") {
    return {
      ok: false,
      message: "Remote oc-sync JSON payload has a non-numeric `exitCode` field.",
    }
  }
  return {
    ok: true,
    record,
    payloadOk: record.ok,
    ...(typeof record.exitCode === "number" ? { exitCode: record.exitCode } : {}),
  }
}

function extractResultError(parsed: unknown): string | undefined {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
  const record = parsed as Record<string, unknown>
  if (Array.isArray(record.errors)) {
    const messages = record.errors.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    if (messages.length > 0) return messages.join("; ")
  }
  if (typeof record.error === "string" && record.error.trim().length > 0) {
    return record.error.trim()
  }
  return undefined
}

async function deploySingleHost(
  machine: RemoteMachineConfig,
  options: FleetDeployOptions,
  runSsh: (args: readonly string[]) => Promise<FleetSshResult>,
): Promise<FleetHostResult> {
  const safeAlias = assertSafeFleetAlias(machine.alias)
  let remoteCmd: string
  try {
    remoteCmd = buildFleetRemoteCommand(machine, options)
  } catch (error) {
    return {
      alias: safeAlias,
      ok: false,
      exitCode: EXIT_ERROR,
      result: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  const sshArgs = buildFleetSshArgs(safeAlias, remoteCmd)

  let sshResult: FleetSshResult
  try {
    sshResult = await runSsh(sshArgs)
  } catch (error) {
    return {
      alias: safeAlias,
      ok: false,
      exitCode: EXIT_ERROR,
      result: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }

  const parsed = tryParseJson(sshResult.stdout)
  const stderr = sshResult.stderr.trim()

  if (sshResult.exitCode === EXIT_OK) {
    if (!parsed.ok) {
      return {
        alias: safeAlias,
        ok: false,
        exitCode: EXIT_ERROR,
        result: null,
        error: parsed.message,
        ...(stderr.length > 0 ? { stderr } : {}),
      }
    }
    const validated = validateRemotePayload(parsed.value)
    if (!validated.ok) {
      return {
        alias: safeAlias,
        ok: false,
        exitCode: EXIT_ERROR,
        result: parsed.value,
        error: validated.message,
        ...(stderr.length > 0 ? { stderr } : {}),
      }
    }
    if (!validated.payloadOk) {
      const payloadCode = validated.exitCode ?? EXIT_ERROR
      return {
        alias: safeAlias,
        ok: false,
        exitCode: payloadCode === EXIT_MIGRATION_REQUIRED ? EXIT_MIGRATION_REQUIRED : EXIT_ERROR,
        result: parsed.value,
        error: extractResultError(parsed.value) ?? `Remote oc-sync reported failure on ${safeAlias}.`,
        ...(stderr.length > 0 ? { stderr } : {}),
      }
    }
    if (validated.exitCode !== undefined && validated.exitCode !== EXIT_OK) {
      return {
        alias: safeAlias,
        ok: false,
        exitCode: validated.exitCode === EXIT_MIGRATION_REQUIRED ? EXIT_MIGRATION_REQUIRED : EXIT_ERROR,
        result: parsed.value,
        error: `Remote oc-sync returned ok=true with non-zero exitCode ${validated.exitCode} on ${safeAlias}.`,
        ...(stderr.length > 0 ? { stderr } : {}),
      }
    }
    return {
      alias: safeAlias,
      ok: true,
      exitCode: EXIT_OK,
      result: parsed.value,
      ...(stderr.length > 0 ? { stderr } : {}),
    }
  }

  if (sshResult.exitCode === EXIT_MIGRATION_REQUIRED) {
    const parsedValue = parsed.ok ? parsed.value : null
    const detail = extractResultError(parsedValue) ?? (stderr.length > 0 ? stderr : `Migration required on ${safeAlias}.`)
    return {
      alias: safeAlias,
      ok: false,
      exitCode: EXIT_MIGRATION_REQUIRED,
      result: parsedValue,
      error: detail,
      ...(stderr.length > 0 ? { stderr } : {}),
    }
  }

  const parsedValue = parsed.ok ? parsed.value : null
  const detail =
    extractResultError(parsedValue) ??
    (stderr.length > 0 ? stderr : `SSH command failed on ${safeAlias} with exit code ${sshResult.exitCode}.`)
  return {
    alias: safeAlias,
    ok: false,
    exitCode: sshResult.exitCode,
    result: parsedValue,
    error: detail,
    ...(stderr.length > 0 ? { stderr } : {}),
  }
}

export async function deployFleet(options: FleetDeployOptions = {}): Promise<FleetDeployResult> {
  const concurrency = options.concurrency === undefined ? DEFAULT_CONCURRENCY : options.concurrency
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`Fleet concurrency must be a positive integer, got ${String(options.concurrency)}.`)
  }

  const registryPath =
    options.fleetFile !== undefined
      ? options.fleetFile
      : defaultRegistryPath(options.homeDir !== undefined ? options.homeDir : homedir())

  const loaded = loadRegistry(registryPath)
  if (loaded.status === "missing") {
    throw new Error(`Fleet registry not found at ${loaded.path}. Configure remote-machines.json before deploying.`)
  }

  const allAliases = Object.keys(loaded.machines).sort()
  if (allAliases.length === 0) {
    throw new Error(`Fleet registry at ${loaded.path} defines no machines.`)
  }

  let selectedAliases: string[]
  if (options.to !== undefined) {
    const target = assertSafeFleetAlias(options.to)
    if (!Object.hasOwn(loaded.machines, target)) {
      throw new Error(`Unknown fleet host ${JSON.stringify(target)} in ${loaded.path}. Known hosts: ${allAliases.join(", ")}.`)
    }
    selectedAliases = [target]
  } else {
    selectedAliases = allAliases.map(assertSafeFleetAlias)
  }

  const runSsh = options.runSsh === undefined ? defaultRunSsh : options.runSsh
  const results: FleetHostResult[] = new Array(selectedAliases.length)
  let nextIndex = 0

  const worker = async (): Promise<void> => {
    while (true) {
      const current = nextIndex
      nextIndex += 1
      if (current >= selectedAliases.length) return
      const alias = selectedAliases[current]!
      const machine = loaded.machines[alias]!
      results[current] = await deploySingleHost(machine, options, runSsh)
    }
  }

  const workerCount = Math.min(concurrency, selectedAliases.length)
  const settled = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()))
  for (const outcome of settled) {
    if (outcome.status === "rejected") {
      throw outcome.reason
    }
  }

  const hasHardFailure = results.some((host) => !host.ok && host.exitCode !== EXIT_MIGRATION_REQUIRED)
  const hasMigrationRequired = results.some((host) => !host.ok && host.exitCode === EXIT_MIGRATION_REQUIRED)

  if (hasHardFailure) {
    return { ok: false, exitCode: EXIT_ERROR, hosts: results }
  }
  if (hasMigrationRequired) {
    return { ok: false, exitCode: EXIT_MIGRATION_REQUIRED, hosts: results }
  }
  return { ok: true, exitCode: EXIT_OK, hosts: results }
}
