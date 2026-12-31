# Machine-load monitor

## Behavior

The OpenCode service shares one monitor and waiting queue across projects and separately loaded module copies. The registry key is versioned for incompatible monitor contracts: hot-reloaded tools cannot adopt an older detector, and old locations retain their own monitor until their last owner unloads. Every five seconds it measures memory, CPU and service responsiveness. Separate service processes have separate monitors. Disk is not measured.

The monitor distinguishes memory that is full from a computer that is short of memory or stalling:

- **Status only (0):** full but smooth. Measurements remain visible in `machine.status` and the log; no notices or holds.
- **Advise (1):** paging costs, allocation risk or sustained CPU contention. Agents receive the pressure notice and `machine.wait` holds deferred work.
- **Hold (2):** corroborated or severe stall/risk evidence. Agents receive the severe-pressure notice.

| Platform / resource | Status-only evidence | Advise | Hold |
| --- | --- | --- | --- |
| macOS memory | Kernel warning; `kern.memorystatus_level` below 10% | Kernel critical immediately; or swap-ins + swap-outs averaging at least 20 MB/s over 60 s, with at least three samples at 20 MB/s or more in that window | Kernel critical for 30 s; or paging averaging at least 50 MB/s over 60 s with repeated service lag |
| Windows memory | Commit at least 80%; available below 10%, without the evidence at right | Commit at least 90%; or available below 5% with Pages Input/sec averaging at least 1,000 over 60 s and three distinct elevated collector readings | Commit at least 95%; available below 1% **or** 500 MB; or page input averaging at least 50 MB/s over 60 s with three distinct elevated collector readings and repeated service lag |
| Linux memory | Modest PSI `some`; low available memory alone | PSI `full` avg10 at least 5% for 30 s | PSI `full` avg10 at least 20% **or** `some` at least 50% |
| CPU | Busy without a queue; Linux PSI contention without whole-machine saturation | At least 90% busy and 1.5 runnable tasks per core for 60 s; when Linux CPU PSI is available, also requires `some` at least 40% | The same sustained CPU pressure plus repeated service lag |
| Service timer | Lag by itself, even large spikes | Never on its own | Corroborates paging or CPU only |
| Agents' process memory | Steady memory use | More than 2,048 MB growth within five minutes while memory is full | Never on its own |

Repeated service lag means at least 1,000 ms in two of the last six samples. Memory is considered full for the growth rule at macOS kernel warning/critical or available below 10%; Windows commit at least 80% or available below 10%; Linux available below 10% or PSI `some` at least 5%.

These are local starting points for calibration, not vendor recommendations. The three-sample paging requirement prevents a single large swap burst from generating an advisory merely because its bytes raise the minute average. Windows persistence counts three distinct collector rows at or above 1,000 pages/s; rereading a retained row does not count again. The Windows hard-fault threshold is a local choice (1,000 pages/s, approximately 3.9 MB/s with 4 KB pages). Windows paging conversion assumes the 4 KB base pages used by supported Windows systems. It measures input, including file-backed hard faults, rather than claiming every page came from the pagefile. macOS measures both directions equally: swap-ins are essential evidence that evicted memory is needed again.

References: [Apple memory pressure](https://support.apple.com/guide/activity-monitor/check-if-your-mac-needs-more-ram-actmntr34865/mac), [Windows performance counters](https://learn.microsoft.com/en-us/troubleshoot/windows-server/performance/troubleshoot-performance-problems-in-windows), [Linux PSI](https://docs.kernel.org/accounting/psi.html).

## Unknown readings and recovery

Every rule has a true, false or explicitly unknown result, separate from its sustained confirmation and latched advisory. Unknown inputs cannot raise a rule or count toward clearing it. Missing readings can still hold `machine.wait`; see [Stalled readings](#stalled-readings). A rule clears after 60 seconds of false evidence; the machine's level is the highest remaining active rule. Both tiers can clear together if both have lacked evidence for a minute. Full memory need not become empty to recover.

Windows paging persistence stays unknown when missing page-input values could conceal elevated collector rows; an incomplete window cannot become recovery evidence merely because known elevated rows have aged out. Three known elevated rows can still prove persistence. macOS evaluates paging persistence only with a known complete-window average.

A gap over 30 seconds, a backward clock or a duplicate timestamp restarts windows and confirmation/recovery timers, without erasing an active advisory. Rolling paging averages are time-weighted over a complete 60 seconds; missing intervals invalidate the window. The growth comparison uses the lowest known reading within five minutes, so a rapid rebound after a drop is visible. Two known endpoints can prove a rise despite missing intermediate attribution readings; only a negative five-minute result requires complete known history.

`machine.status` names unknown rule inputs and missing required readings. Memory, CPU and service responsiveness are required for a capacity decision; macOS and Windows also need the paging window. Linux without PSI retains available-memory status but cannot declare memory capacity known. Optional attribution and swap-usage diagnostics do not prevent capacity decisions unless an already-active rule depends on the missing input. Thus Windows' unavailable process ancestry does not make every wait unavailable. An inactive unknown rule never clears another rule; recovery is tracked independently for each rule.

### Stalled readings

A machine that is swapping hard can stop delivering readings at all. `machine.wait` treats missing readings as continued severe pressure, and keeps holding, when any of these is true:

- an advisory is still active;
- no sample has completed for more than 30 seconds;
- a collector timed out, or sampling had stopped for more than 30 seconds, within the last two minutes (`INTERRUPTION`). This covers the minute the paging window needs to refill.

Waits still end on their time limit and on cancellation, and the result names the stall. Waking from sleep looks the same as a stall, so a wait just after waking can hold for about a minute. Otherwise missing readings are reported as unavailable. A stall never raises the level or sends a notice by itself. `machine.status` explains it, and log lines record `timedOut` and `stall`.

Each macOS and Linux command or `/proc` read settles after four seconds even if it cannot be cancelled, so one stuck in swap cannot stop sampling. One still stuck from an earlier sample is not started again; it is reported as timed out.

## Notices and attribution

In notify mode, sessions are told at natural model/tool step boundaries. Idle chats are never woken and no extra model turn is started. One instruction entry per session (`machine-load`) updates the system context while preserving earlier messages and tool definitions. The non-awaited `context` hook cannot guarantee delivery in the already-assembled request; the awaited tool `execute.after` hook provides another boundary. A session is told once per level change, then once on recovery. A session never told about pressure receives no recovery notice.

Notices use a separate notice level, because a changed entry is a mid-conversation system update, and on Claude routes one that arrives during a tool loop could force a full uncached replay (between turns it caches normally). A rule counts toward the notice level only once its confirmed evidence has lasted `NOTICE_HOLD` (30 seconds) continuously, measured from when its evidence began; rules whose own hold is at least that long (kernel critical for 30 s, Linux PSI, CPU) are therefore unaffected. Once reached, the rule stays counted until it clears through the same 60-second recovery, so the notice level never stays above the detected level. Pressure that stops sooner produces neither a pressure nor a recovery notice. Each tier needs its own 30 seconds: an agent already told about Advise is told about Hold only after the severe evidence lasts, and a first notice at Hold likewise waits. Recovery is unchanged: it is sent when detected pressure has fully cleared and capacity is known. `machine.wait`, `machine.status` and the capacity decision use the detected level, so short pressure still holds waiting agents; `machine.status` says when detected pressure has not yet lasted long enough to be announced. The log records both levels and each rule's `noticed` state.

On macOS, process memory is each process's **physical footprint** (`ri_phys_footprint`), which still counts pages after they are compressed or swapped; RSS drops them, hiding the largest consumers exactly when memory runs out. Linux and Windows use RSS. macOS withholds the footprint of other users' processes, so those stay on RSS, and `machine.status` marks them. Footprints are read just after the `ps` list, so a listed process that is gone by then counts as zero. If the helper is not built or fails verification, everything uses RSS, and `machine.status` says so and why. If a verified helper fails or times out for one sample, that sample's attribution is unknown rather than RSS, and a timeout counts as a collector timeout. The agents' total is labelled `footprint`, `rss` or, when macOS withholds one of the agents' own processes (such as a `sudo` command), `mixed`. The growth rule compares only footprint with footprint or RSS with RSS, never a mixed total: while a withheld process runs, the rule is unknown and cannot be raised or cleared.

Notices report estimated process memory for the service plus its descendants versus other applications, and name the metric. They identify when most measured process memory belongs to other apps and ask agents not to add more load. This is attribution of measured process memory, not proof of which app caused a stall: RSS can count shared pages more than once, kernel memory is not assigned, and orphaned processes no longer descended from the service are not counted as agent-owned. Windows attribution is explicitly unknown because its process listing lacks parent IDs.

Agents are asked to deal with a heavy command they started recently that may be driving the pressure: at Advise, scale it down, or stop it if the pressure holds; at Hold, stop it and rerun it smaller later. Other running commands may finish only if quick or light. Agents are also asked to defer new heavy work, use focused tests if necessary and stop their own unneeded long-lived processes. Hold also asks them to avoid new commands beyond quick reads. Reading, searching, editing and reasoning can continue. Nothing is cancelled, interrupted or paused by the plugin.

## Tools

Both tools are available through Code Mode; they do not alter the provider-facing tool list.

- `machine.status` reports tiers, raw readings and their age, unknown inputs, paging average, attribution, waiting count and the largest processes by memory and CPU. It explicitly names no-sample, stale-sample and clock-discontinuity conditions using the same capacity-decision reasons as `machine.wait`.
- `machine.wait({ minutes })` waits for the machine to fall below Advise. Full-but-smooth memory returns immediately when required readings are known. Already-queued agents resume oldest first, at least 20 seconds apart. The default limit is **10 minutes**, maximum 60. Timeout, cancellation and disposal return a not-run result. [Stalled readings](#stalled-readings) keep it holding. Required readings that are missing for any other reason return a distinct **readings unavailable** result immediately, including for agents already queued; that result makes no capacity decision. Startup needs the first complete measurement windows. Observe mode always returns immediately.

## Configuration and log

Options require `mode` and an absolute log path. For example (replace placeholders):

```json
["file:///<checkout>/packages/machine-guard/machine-load", { "mode": "notify", "log": "<state-directory>/machine-load.jsonl" }]
```

All locations sharing the monitor must use matching options. Conflicting options fail setup. Failed setup releases its monitor reference; disposal settles pending waits and ignores in-flight sampling results.

- `observe` records measurements without notices or holds. It withdraws any previous notify-mode advisory at the session's next step without claiming recovery.
- `notify` adds advisory notices and waits. Calibration is not an activation prerequisite.

The JSON Lines log records each tier change and otherwise one line per minute, with raw memory values, swap-in/out rates, kernel pressure level, available-memory percentage, swap used/total, CPU, service lag, agents/other-app memory with the agents' metric (`agentsMetric`), per-tier rule outcomes, unavailable inputs, and a diagnostic process-memory `breakdown`. Rule outcomes include result, confirmation, active and noticed state, without internal timers; each line carries both the detected and the notice level. Undefined values are serialized as `null`. Each line also carries the preceding minute's sample peaks and arithmetic means for paging, swap-ins, swap-outs, lag, agent memory, CPU busy percentage, runnable queue per core and Linux CPU PSI, with sample and unknown counts; agent memory is summarized separately per metric (`byMetric`), so no peak or mean combines two. A partial window is visible in those counts. The detector's rolling paging average is separately time-weighted and requires complete coverage. Change lines do not reset the minute summaries.

The `breakdown` is diagnostic only. It comes from its own process scan, separate from the compact scan behind `raw.agentsMB`, `raw.otherMB`, the growth rule and `machine.status`, and is taken only for the minute lines, just after that line's other fields are frozen; its totals can therefore differ slightly from `raw.agentsMB`. Change lines are written at once with `breakdown: null`, so a scan in progress never delays or drops them; a minute line whose scan is still running can therefore land after a change line with a later `at`. If the scan fails (a `ps` option or column is unsupported, the output exceeds its 8 MiB buffer, or it times out), only `breakdown` is `null`. On macOS and Linux it splits process memory into two scopes:

- `agents`: the service process plus its live descendants (the same population as `raw.agentsMB`).
- `escapeCandidates`: likely agent-launched processes outside the service tree, unverified. A root is a process of the service's own user whose parent is PID 1 and whose executable or script path (never other arguments or prompt text) carries an agent-work marker: an agent worktree (`/.worktrees/`), a Playwright-managed browser (`ms-playwright/`) or the Playwright CLI daemon, or OpenCode's runtime directories and helpers; or whose direct child is a Playwright-managed browser, which catches a detached browser driver started by a relative script path. For interpreters the script is the first operand after options and their values; evaluated code (`node -e`, `python -c`) has no script. A path containing a space is cut at the space, so a marker after it is missed. Their descendants of the same user are included. A PID-1 parent shows only that the original parent is gone or the process daemonized itself, and the markers also match manual work in a worktree or a Playwright browser started by hand, so treat this as an upper estimate of agent leftovers. Desktop apps, independent `opencode-cli serve` services, and standalone `agy` or `claude` CLI runs are not roots. On Linux with a user-session subreaper (such as `systemd --user`), orphans are reparented there instead of PID 1 and are not counted. Candidates are a subset of `raw.otherMB` and do not alter any reading, rule, threshold or notice.

Each scope reports its `metric` (`footprint`, `rss` or `mixed`; `null` when empty), total `memoryMB` (`rssMB`, always RSS, in older log lines), process `count`, lingering age totals (`over10mMB`/`over10mCount` for processes running at least 10 minutes and `over60mMB`/`over60mCount` for at least 60 minutes; processes with unknown elapsed time are never counted as lingering), and a non-empty `categories` map with the same fields per category: `service`, `claude`, `agy`, `browser`, `buildTest`, `devServer`, `mcp`, `pkgInstall`, `shell` and `other`. Executable identity (the kernel process name, then the executable and, for interpreters, the script path) decides `service`, `shell`, `agy` and `claude` before free-form argument text is consulted, so a prompt naming another tool does not relabel its process. When `other` is non-empty, `otherTop` lists up to five names by memory. Logged names are verified executable names or withheld, never argument text: on macOS `ucomm`, the executable's file name truncated to 16 characters, which a process cannot rewrite (macOS `comm` follows argv[0] and process titles, so it can carry arguments). Elsewhere `comm` is writable by the process (on Linux, up to 15 bytes of any text, such as a job ID or token), so every name is logged as `(name withheld)`; its first word is used in memory only to classify. `machine.status` displays process names under the same rule, so its names can be truncated on macOS and are withheld elsewhere; every row is still counted. Argument text is read only in memory for classification. On Windows (where `tasklist` lacks parent IDs and command lines) `breakdown` is `null`.

The log rotates to `.1` after exceeding 5 MB. Its directory is created as needed. Logging runs separately from detection, with at most one write in flight; a stuck write can lose observations but cannot stop sampling or release. Entries are frozen before asynchronous I/O. A write failure emits one service warning.

## Collectors and limits

- macOS: independent `sysctl` reads for kernel memory pressure, available-memory level and swap usage, so an optional key's failure cannot hide a successful kernel reading; `vm_stat` cumulative swap-ins/outs; Node CPU counters and load average; `ps` ancestry and RSS; and the prebuilt footprint helper. When a minute log line is written, another helper run and two more `ps` scans (ancestry, user, RSS, elapsed time and kernel name; and arguments, used only in memory for categorization) feed the breakdown. Commands have four-second timeouts.
- Linux: memory and CPU PSI, `/proc/meminfo`, Node CPU counters when CPU PSI is unavailable, and `ps` ancestry/RSS, plus the same breakdown scans. No disk PSI is read.
- Windows: one long-running `typeperf` collector with English counter paths. When counters are localized, missing or stale, `os.freemem()` supplies available physical memory. The reading records its source; missing commit, paging and processor counters stay unknown.
- Unsupported platforms retain service-lag status but cannot make a capacity decision.

The plugin covers agents using this service, not other software or separate OpenCode services. It cannot prevent work already running from exhausting resources. Agents that were not queued may resume together on a recovery notice. Remote resources are outside its scope. A long wait can outlast a provider's prompt cache; this plugin does not keep blocked sessions warm.

Instruction entries persist. Removing the plugin does not remove earlier advisories: withdraw them with observe mode first, or remove the instruction entry through the API. Hot reload deliberately preserves entries.

## macOS footprint helper

`../darwin-footprint.c` prints only process IDs and footprint bytes, or a mark for a withheld one. Build it with `buildFootprintHelper()` exported by `@opencode-kit/machine-guard/footprint` (requires Xcode Command Line Tools; no-op elsewhere) when first enabling the plugin or `machine-status` on macOS and whenever that source changes. Managed installations can also build and verify it through `oc-sync apply`. It is compiled into `.local/machine-load/` with an integrity manifest. The plugin never compiles at runtime, and checks ownership, permissions, and source and binary hashes before each use. It is separate from the [process-ownership](../process-ownership/README.md) helper so that changing one never disables the other.

## Files and verification

- `./machine-load.ts`: temporal rules, recovery, notices, waits, status and logging.
- `../machine-load-probes.ts`: raw platform measurements and process attribution.
- `../darwin-footprint.ts` and `../darwin-footprint.c`: macOS footprint helper, integrity verification and exported builder.
- `npm test` and `npm run typecheck`: public repository tests and TypeScript checks for the package.
