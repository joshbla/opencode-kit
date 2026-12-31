// Remote machine POSIX probe and automatic machine selection for remote-run.

import type { HeadroomLimits, RemoteMachineConfig } from "./remote-run-registry.ts"
import { filterAllowedMachines, type LocalRepoInfo } from "./remote-run-repo.ts"
import { runSshCommand, shellQuote, type SshTransportConfig } from "./remote-run-ssh.ts"
import { COUNT_ACTIVE_RUNS } from "./remote-run-supervisor.ts"

export type NormalizedOs = "macos" | "linux" | string
export type NormalizedArch = "arm64" | "x86_64" | string

export interface MachineProbeResult {
  alias: string
  reachable: boolean
  error?: string
  os?: NormalizedOs
  arch?: NormalizedArch
  cores?: number
  load1m?: number
  loadPerCore?: number
  memTotalMB?: number
  memAvailMB?: number
  freeDiskMB?: number
  activeRuns?: number
  gitAvailable?: boolean
  workRootIsHome?: boolean
}

export interface AutoSelectionResult {
  machine: RemoteMachineConfig
  probe: MachineProbeResult
  allProbes: MachineProbeResult[]
}

const LIVE_OS_TAGS = new Set(["macos", "linux"])
const LIVE_ARCH_TAGS = new Set(["arm64", "x86_64"])

export function isLiveDerivedTag(tag: string): boolean {
  const lower = tag.toLowerCase()
  return LIVE_OS_TAGS.has(lower) || LIVE_ARCH_TAGS.has(lower)
}

export function normalizeOs(raw: string): NormalizedOs {
  const lower = raw.trim().toLowerCase()
  if (lower === "darwin" || lower === "macos") return "macos"
  if (lower === "linux") return "linux"
  return lower
}

export function normalizeArch(raw: string): NormalizedArch {
  const lower = raw.trim().toLowerCase()
  if (lower === "arm64" || lower === "aarch64") return "arm64"
  if (lower === "x86_64" || lower === "amd64" || lower === "x64") return "x86_64"
  return lower
}

export function localPlatformTags(): { os: NormalizedOs; arch: NormalizedArch } {
  return {
    os: normalizeOs(process.platform),
    arch: normalizeArch(process.arch),
  }
}

export function buildProbeScript(machine: RemoteMachineConfig): string {
  const workRootQ = shellQuote(machine.workRoot)
  const pathQ = shellQuote(machine.path)
  // Pure POSIX sh probe: no Python or Node required on the target.
  const body = `
set -u
work_root=${workRootQ}
req_path=${pathQ}
os_raw=$(uname -s 2>/dev/null || echo unknown)
arch_raw=$(uname -m 2>/dev/null || echo unknown)
cores=""
load1m=""
mem_total_mb=""
mem_avail_mb=""

if [ "$os_raw" = "Darwin" ]; then
  cores=$(sysctl -n hw.ncpu 2>/dev/null || echo "")
  load1m=$(sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || echo "")
  mem_bytes=$(sysctl -n hw.memsize 2>/dev/null || echo "")
  if [ -n "$mem_bytes" ]; then
    mem_total_mb=$(awk -v b="$mem_bytes" 'BEGIN { printf "%d", b / 1048576 }')
  fi
  page_size=$(pagesize 2>/dev/null || echo 4096)
  vm_out=$(vm_stat 2>/dev/null || echo "")
  if [ -n "$vm_out" ]; then
    mem_avail_mb=$(printf "%s\\n" "$vm_out" | awk -v ps="$page_size" '
      /Pages free:/ { gsub(/\\./, "", $NF); free = $NF + 0 }
      /Pages inactive:/ { gsub(/\\./, "", $NF); inact = $NF + 0 }
      /Pages speculative:/ { gsub(/\\./, "", $NF); spec = $NF + 0 }
      END { if (free + inact + spec > 0) printf "%d", ((free + inact + spec) * ps) / 1048576 }
    ')
  fi
elif [ "$os_raw" = "Linux" ]; then
  cores=$(nproc 2>/dev/null || grep -c '^processor' /proc/cpuinfo 2>/dev/null || echo "")
  if [ -r /proc/loadavg ]; then
    load1m=$(awk '{print $1}' /proc/loadavg 2>/dev/null || echo "")
  fi
  if [ -r /proc/meminfo ]; then
    mem_total_mb=$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' /proc/meminfo 2>/dev/null || echo "")
    mem_avail_mb=$(awk '/^MemAvailable:/ { printf "%d", $2 / 1024 }' /proc/meminfo 2>/dev/null || echo "")
  fi
fi

# Walk up from work_root to nearest existing directory for df -Pk.
probe_dir="$work_root"
while [ ! -d "$probe_dir" ] && [ "$probe_dir" != "/" ]; do
  probe_dir=$(dirname "$probe_dir")
done
free_disk_mb=$(df -Pk "$probe_dir" 2>/dev/null | awk 'NR==2 { printf "%d", $4 / 1024 }' || echo "")

# Verify workRoot does not resolve to target HOME.
home_real=""
if [ -n "\${HOME:-}" ] && [ -d "$HOME" ]; then
  home_real=$(cd "$HOME" 2>/dev/null && pwd -P || echo "")
fi
work_real=""
if [ -d "$work_root" ]; then
  work_real=$(cd "$work_root" 2>/dev/null && pwd -P || echo "")
else
  work_real="$work_root"
fi
work_is_home=0
if [ -n "$home_real" ] && [ "$work_real" = "$home_real" ]; then
  work_is_home=1
fi

${COUNT_ACTIVE_RUNS}
git_ok=0
if PATH="$req_path" command -v git >/dev/null 2>&1; then
  git_ok=1
fi

printf "os=%s\\n" "$os_raw"
printf "arch=%s\\n" "$arch_raw"
printf "cores=%s\\n" "$cores"
printf "load1m=%s\\n" "$load1m"
printf "mem_total_mb=%s\\n" "$mem_total_mb"
printf "mem_avail_mb=%s\\n" "$mem_avail_mb"
printf "free_disk_mb=%s\\n" "$free_disk_mb"
printf "active_runs=%s\\n" "$active_runs"
printf "git_ok=%s\\n" "$git_ok"
printf "work_is_home=%s\\n" "$work_is_home"
`
  return `sh -c ${shellQuote(body)}`
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) return undefined
  const num = Number(raw.trim())
  return Number.isFinite(num) ? num : undefined
}

export function parseProbeOutput(alias: string, stdout: string): MachineProbeResult {
  const fields: Record<string, string> = {}
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=")
    if (idx <= 0) continue
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim()
  }
  const osRaw = fields.os
  const archRaw = fields.arch
  if (osRaw === undefined || osRaw.length === 0 || archRaw === undefined || archRaw.length === 0) {
    return {
      alias,
      reachable: false,
      error: "probe returned incomplete OS/arch metadata",
    }
  }
  const activeRuns = parseFiniteNumber(fields.active_runs)
  if (activeRuns === undefined || !Number.isSafeInteger(activeRuns) || activeRuns < 0) {
    return { alias, reachable: false, error: "probe could not count active runs; check that workRoot and the copies in it are readable" }
  }
  const cores = parseFiniteNumber(fields.cores)
  const load1m = parseFiniteNumber(fields.load1m)
  const loadPerCore =
    cores !== undefined && cores > 0 && load1m !== undefined
      ? load1m / cores
      : undefined
  return {
    alias,
    reachable: true,
    os: normalizeOs(osRaw),
    arch: normalizeArch(archRaw),
    cores,
    load1m,
    loadPerCore,
    memTotalMB: parseFiniteNumber(fields.mem_total_mb),
    memAvailMB: parseFiniteNumber(fields.mem_avail_mb),
    freeDiskMB: parseFiniteNumber(fields.free_disk_mb),
    activeRuns,
    gitAvailable: fields.git_ok === "1",
    workRootIsHome: fields.work_is_home === "1",
  }
}

export async function probeMachine(
  machine: RemoteMachineConfig,
  sshConfig: SshTransportConfig & { probeTimeoutMs?: number } = {},
): Promise<MachineProbeResult> {
  try {
    const res = await runSshCommand(machine.alias, buildProbeScript(machine), {
      ...sshConfig,
      timeoutMs: sshConfig.probeTimeoutMs ?? 8_000,
    })
    if (res.timedOut) {
      return { alias: machine.alias, reachable: false, error: "probe timed out" }
    }
    if (res.exitCode !== 0) {
      const detail = res.stderr.trim().split(/\r?\n/)[0]
      return {
        alias: machine.alias,
        reachable: false,
        error: detail !== undefined && detail.length > 0 ? detail : `ssh exited ${String(res.exitCode)}`,
      }
    }
    return parseProbeOutput(machine.alias, res.stdout)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { alias: machine.alias, reachable: false, error: message }
  }
}

export async function probeMachines(
  machines: RemoteMachineConfig[],
  sshConfig: SshTransportConfig & { probeTimeoutMs?: number } = {},
): Promise<MachineProbeResult[]> {
  return await Promise.all(machines.map(machine => probeMachine(machine, sshConfig)))
}

export function machineSatisfiesStaticTags(
  machine: RemoteMachineConfig,
  requiredTags: string[],
): boolean {
  const staticTags = new Set(machine.tags.map(tag => tag.toLowerCase()))
  for (const req of requiredTags) {
    if (isLiveDerivedTag(req)) continue
    if (!staticTags.has(req.toLowerCase())) return false
  }
  return true
}

export function probeSatisfiesLiveTags(
  probe: MachineProbeResult,
  requiredTags: string[],
): boolean {
  if (!probe.reachable || probe.os === undefined || probe.arch === undefined) return false
  const liveTags = new Set([probe.os.toLowerCase(), probe.arch.toLowerCase()])
  for (const req of requiredTags) {
    if (!isLiveDerivedTag(req)) continue
    if (!liveTags.has(req.toLowerCase())) return false
  }
  return true
}

/** Every limit the live readings are past; empty means the machine has headroom. A metric the target did not report trips nothing. */
export function headroomProblems(machine: HeadroomLimits, probe: MachineProbeResult): string[] {
  const { activeRuns, loadPerCore, memAvailMB, freeDiskMB } = probe
  const problems: string[] = []
  if (activeRuns !== undefined && activeRuns >= machine.maxActiveRuns) {
    problems.push(`${activeRuns} active run(s) reach maxActiveRuns ${machine.maxActiveRuns}`)
  }
  if (loadPerCore !== undefined && loadPerCore > machine.maxLoadPerCore) {
    problems.push(`load ${loadPerCore.toFixed(2)}/core exceeds maxLoadPerCore ${machine.maxLoadPerCore}`)
  }
  if (memAvailMB !== undefined && memAvailMB < machine.minAvailableMemMB) {
    problems.push(`available memory ${memAvailMB} MB is below minAvailableMemMB ${machine.minAvailableMemMB}`)
  }
  if (freeDiskMB !== undefined && freeDiskMB < machine.minFreeDiskMB) {
    problems.push(`free disk ${freeDiskMB} MB is below minFreeDiskMB ${machine.minFreeDiskMB}`)
  }
  return problems
}

/** Metrics the target could not report, whose limits therefore went unchecked. */
export function uncheckedMetrics(probe: MachineProbeResult): string[] {
  return [
    ...(probe.loadPerCore === undefined ? ["load per core"] : []),
    ...(probe.memAvailMB === undefined ? ["available memory"] : []),
    ...(probe.freeDiskMB === undefined ? ["free disk"] : []),
  ]
}

/**
 * Ranks machines that have headroom; lower is better. Each term is 0 when idle and 1 at the machine's own limit,
 * which makes machines of different sizes comparable. Squaring makes being close to one limit count for more than
 * being moderately used on several. An unreported metric counts as being at the limit.
 */
export function pressureScore(machine: HeadroomLimits, probe: MachineProbeResult): number {
  const { activeRuns, loadPerCore, memAvailMB } = probe
  const slots = activeRuns === undefined ? 1 : activeRuns / machine.maxActiveRuns
  const load = loadPerCore === undefined ? 1 : loadPerCore / machine.maxLoadPerCore
  const memory = memAvailMB === undefined ? 1 : machine.minAvailableMemMB / memAvailMB
  return slots ** 2 + load ** 2 + memory ** 2
}

export function formatProbeReading(machine: HeadroomLimits, probe: MachineProbeResult): string {
  if (!probe.reachable) {
    return `unreachable (${probe.error ?? "unknown error"})`
  }
  const osArch = `${probe.os ?? "?"}/${probe.arch ?? "?"}`
  const cores = probe.cores !== undefined ? `${probe.cores}c` : "?c"
  const load =
    probe.load1m !== undefined && probe.loadPerCore !== undefined
      ? `load ${probe.load1m.toFixed(2)} (${probe.loadPerCore.toFixed(2)}/core)`
      : probe.load1m !== undefined
        ? `load ${probe.load1m.toFixed(2)}`
        : "load ?"
  const mem =
    probe.memAvailMB !== undefined && probe.memTotalMB !== undefined
      ? `mem ${probe.memAvailMB}/${probe.memTotalMB} MB`
      : probe.memTotalMB !== undefined
        ? `mem ?/${probe.memTotalMB} MB`
        : "mem ?"
  const disk = probe.freeDiskMB !== undefined ? `disk ${probe.freeDiskMB} MB free` : "disk ?"
  const active = `active ${probe.activeRuns ?? "?"}/${machine.maxActiveRuns}`
  return `${osArch}, ${cores}, ${load}, ${mem}, ${disk}, ${active}`
}

export function formatMachinesReport(
  machines: RemoteMachineConfig[],
  probes: MachineProbeResult[],
): string {
  if (machines.length === 0) {
    return "No remote machines configured"
  }
  const probeByAlias = new Map(probes.map(probe => [probe.alias, probe]))
  const lines: string[] = []
  for (const machine of machines) {
    const probe = probeByAlias.get(machine.alias)
    const tagsPart = machine.tags.length > 0 ? ` [${machine.tags.join(", ")}]` : ""
    const localHostPart = machine.sharesLocalHost ? " (sharesLocalHost)" : ""
    const statusLine = probe !== undefined ? formatProbeReading(machine, probe) : "not probed"
    lines.push(`${machine.alias}${tagsPart}${localHostPart} — ${machine.description}`)
    lines.push(`  status: ${statusLine}`)
    if (probe !== undefined && probe.reachable) {
      const problems = headroomProblems(machine, probe)
      const unchecked = uncheckedMetrics(probe)
      const uncheckedPart = unchecked.length > 0 ? ` (not reported, so not checked: ${unchecked.join(", ")})` : ""
      lines.push(`  headroom: ${problems.length > 0 ? `overloaded: ${problems.join("; ")}` : "available"}${uncheckedPart}`)
      if (probe.gitAvailable === false) {
        lines.push(`  warning: git not found in configured PATH (${machine.path})`)
      }
      if (probe.workRootIsHome === true) {
        lines.push(`  warning: workRoot (${machine.workRoot}) resolves to target HOME`)
      }
    }
  }
  return lines.join("\n")
}

export async function selectMachineAuto(
  machines: RemoteMachineConfig[],
  repo: LocalRepoInfo,
  requiredTags: string[],
  options: {
    localPlatform?: { os: NormalizedOs; arch: NormalizedArch }
    sshConfig?: SshTransportConfig & { probeTimeoutMs?: number }
  } = {},
): Promise<AutoSelectionResult> {
  // 1. Filter by allowance BEFORE any probe.
  const allowed = filterAllowedMachines(repo, machines)
  if (allowed.length === 0) {
    throw new Error(
      `project ${repo.originalCheckout} is not allowed on any configured machine. Project allowances must be granted by the machine administrator in remote-machines.json and must not be edited by agents.`,
    )
  }

  // 2. Filter by static --require tags.
  const tagMatched = allowed.filter(machine => machineSatisfiesStaticTags(machine, requiredTags))
  if (tagMatched.length === 0) {
    throw new Error(
      `no allowed machine matches --require ${requiredTags.join(", ")}.`,
    )
  }

  // 3. Without --require, exclude sharesLocalHost machines (they do not relieve local load).
  const hasRequire = requiredTags.length > 0
  const candidates = hasRequire
    ? tagMatched
    : tagMatched.filter(machine => !machine.sharesLocalHost)
  if (candidates.length === 0) {
    throw new Error(
      "no eligible remote machine (all allowed machines set sharesLocalHost; pass --on <machine> or --require <tag> to target one).",
    )
  }

  // 4. Probe remaining candidates in parallel.
  const probes = await probeMachines(candidates, options.sshConfig)
  const probeByAlias = new Map(probes.map(probe => [probe.alias, probe]))
  const localPlatform = options.localPlatform ?? localPlatformTags()

  const eligible: Array<{ machine: RemoteMachineConfig; probe: MachineProbeResult }> = []
  const rejectedReasons: string[] = []
  let overloadedCount = 0

  for (const machine of candidates) {
    const probe = probeByAlias.get(machine.alias)
    if (probe === undefined || !probe.reachable) {
      rejectedReasons.push(`${machine.alias}: ${probe?.error ?? "unreachable"}`)
      continue
    }
    if (probe.workRootIsHome === true) {
      rejectedReasons.push(`${machine.alias}: workRoot resolves to remote HOME`)
      continue
    }
    if (probe.gitAvailable === false) {
      rejectedReasons.push(`${machine.alias}: git not found in configured PATH`)
      continue
    }
    if (hasRequire) {
      if (!probeSatisfiesLiveTags(probe, requiredTags)) {
        rejectedReasons.push(
          `${machine.alias}: ${probe.os}/${probe.arch} does not match --require ${requiredTags.join(", ")}`,
        )
        continue
      }
    } else {
      if (probe.os !== localPlatform.os || probe.arch !== localPlatform.arch) {
        rejectedReasons.push(
          `${machine.alias}: ${probe.os}/${probe.arch} differs from local ${localPlatform.os}/${localPlatform.arch}`,
        )
        continue
      }
    }
    const problems = headroomProblems(machine, probe)
    if (problems.length > 0) {
      overloadedCount++
      rejectedReasons.push(`${machine.alias}: overloaded: ${problems.join(", ")} [${formatProbeReading(machine, probe)}]`)
      continue
    }
    eligible.push({ machine, probe })
  }

  if (eligible.length === 0) {
    throw new Error(
      overloadedCount > 0
        ? `no eligible machine has headroom (${rejectedReasons.join("; ")}). Run this elsewhere or defer it.`
        : `no eligible machine available (${rejectedReasons.join("; ")})`,
    )
  }

  // 5. Pick the machine furthest from its limits, then by alias so ties are deterministic.
  eligible.sort((a, b) =>
    pressureScore(a.machine, a.probe) - pressureScore(b.machine, b.probe) ||
    a.machine.alias.localeCompare(b.machine.alias))

  return {
    machine: eligible[0].machine,
    probe: eligible[0].probe,
    allProbes: probes,
  }
}
