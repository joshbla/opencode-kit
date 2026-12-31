# Cache-expiry alarm

## Behavior

The plugin refuses recognizable clock-only shell waits before execution and
alerts an agent whose native shell command is still running near its configured
prompt-cache deadline. Main conversations are told to tell the user, paging them
if they may be away; sub-agents
are told to report to their lead. Both are told to record a later check and end
their turn if they are waiting on the clock, a person, or something outside their
control. Necessary work may continue after a one-line explanation.

The refusal recognizes leading `sleep` durations over 60 seconds, including
multiple numeric arguments, `s`/`m`/`h`/`d` units, common absolute paths, and
`exec`/`command` prefixes. It also recognizes single clock-related arithmetic
expansions containing single `date` invocations with flags and quoted or plain
arguments, and simple numeric or `date +%s` assignments preceding them, plus
PowerShell `Start-Sleep -Seconds` / `-Milliseconds` literals. Numeric arithmetic
constants are checked against the same threshold. Input is never evaluated.

Leading long sleeps remain refused when followed by `;`, `&&`, `||` or a newline:
waiting an hour and then doing work is still a self-timer. Short leading sleeps
remain allowed. Date substitutions containing nested substitutions, pipes,
command separators or other executable shell constructs are not recognized.

This is deliberately not a shell-language security boundary. Scripts, arbitrary
substitutions, unfamiliar arithmetic, quoted wrappers and condition-polling loops
pass through. Builds, tests, deploys and real condition polling are not refused
unless preceded by a recognized long sleep. A long-running shell still receives the alarm even if
the recognizer did not understand its contents.

## Timing and delivery

OpenCode exposes `shell` as a direct tool unless experimental full Code Mode is
enabled. The native probe verifies its before/after hooks through pure-wait
refusal, foreground timeout capping, background alarms and completed-command
retirement. Experimental full Code Mode is not covered by this verification.

The primary context hook records the selected provider/model and the time of
the latest request. The shell before/after hooks track the owner, start time and
native background shell ID. Native exit/delete events, terminal history notices
and own-session idle snapshots retire jobs. A call that another plugin's
before-hook refuses never reaches the after hook, so any job without a native
background shell ID is retired at the session's next model request or idle
snapshot; it can no longer be running then. Descendants are not counted as their
parent's commands. Completed and short commands do not wake the agent.

Every configured tick, a still-running job with no recent request is checked
against `lifetime - margin`. One appended synthetic update wakes its owning
session with `resume: true`. Multiple jobs are coalesced into one note about the
oldest command. Further requests reset the cache-age estimate; a still-running
job can receive another alarm after another warning interval. Earlier messages,
tool definitions and system instructions are not rewritten.

Providers whose registered capabilities set `cache.alarmMode` to `none`, such as
harnesses that run a whole task as one step, get no deadline alarm or foreground
cap, even if an option names them. Clock-only waits are still refused there.

A [Gemini lead](../gemini-lead/README.md) is covered for commands it runs through
OpenCode's `shell`, whose hooks fire as for any model. Commands it runs with
Antigravity's own `run_command` are invisible here. One of its steps can hold many
model requests, so its estimate restarts at each shell call as well as at each
step. A step that ends quietly without contacting Antigravity also restarts it,
which can delay an alarm.

Models with a five-minute cache get no alarm or foreground cap, only the refusal
of clock-only waits: on a metered route, waking the agent every few minutes would
cost more than the cache it saves.

Before executing a foreground shell, its timeout is capped two ticks before the
warning deadline. A call without a timeout is left alone, keeping the native
two-minute wait, unless the deadline is sooner. Native timeout behavior moves
the process into the background, rather than killing it. The after hook appends
the note for the imminent model step when this boundary is reached. Explicit
background timeouts are left intact because native uses those as process kill
limits, not foreground waiting limits.

The deadlines are estimates, not guarantees of provider cache retention or
measured cache hits. The clock starts before model generation, conservatively.
This is an intervention in the conversation, not a separate cache warmer. It
does not automatically kill a command or send a page: the agent must decide and
carry out the requested action.

## Configuration

Register the package with its required options (seconds):

```json
{
  "tick": 15,
  "pureWaitSeconds": 60
}
```

Default lifetimes and margins come from `@opencode-kit/core/model-policy`. Optional
`providers` (`{ "<provider>": { "lifetime": 600, "margin": 60 } }`) and `models`
(the same, by provider and then exact model ID) override them; a model entry wins
over a provider entry. Models without a policy still get the pure-wait refusal,
but no invented cache deadline or timeout cap. Every policy, built in or
configured, requires `lifetime > 2 * margin` and `margin > 2 * tick`. The built-in
margins are 300 seconds and are checked even where an option overrides them, so
`tick` must stay below 150 seconds.

## Boundaries

Tracking starts with commands launched while this plugin instance is loaded.
It is in memory: reload/unload clears tracking, and pre-existing background
commands are not reconstructed from potentially stale history. Native service
restart can leave old history entries that do not represent running processes;
the plugin deliberately does not wake those sessions based on history alone.

Only the native `shell` tool is covered. A blocked Code Mode promise, custom
tool, model request, or external process not launched through that tool is not
forcibly released. The supported shell timeout gives this plugin its release
mechanism; arbitrary tools do not expose an equivalent per-call backgrounding
control.

## Verification

Run the public repository checks from its root:

```sh
npm test
npm run typecheck
```

These checks validate the package and its TypeScript types. They do not establish
actual provider cache reuse or a real agent's compliance with the note.
