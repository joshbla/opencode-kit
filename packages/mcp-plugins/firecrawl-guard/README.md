# Firecrawl credit guard

A connected Firecrawl MCP server can still have zero remaining credits and answer every call with HTTP 402. During parallel research, sibling sub-agents otherwise repeat failing calls independently while the lead stays unaware until every worker finishes. This plugin coordinates a shared circuit breaker across agents using hooks only, adding zero tools to model context.

## Behavior

- **Call detection:** Intercepts actual Firecrawl tool calls directly via `tool.execute.before` and `tool.execute.after` (`firecrawl_*`, `mcp_*firecrawl*`, or tools in the `firecrawl` / `firecrawl.*` namespace). Because OpenCode fires both hooks individually for each inner Code Mode MCP call with its own call ID, outer `execute` scripts are not scanned or blocked — mixed scripts, untaken branches, and non-Firecrawl tools pass through untouched.
- **Exhaustion detection:** Triggers on Firecrawl error outcomes (`status: "error"`, including OpenCode's JSON-serialized structured MCP errors such as `{"status":402,...}`, or `metadata.isError === true`) and structured error payloads where `success !== true` and a status or error field indicates HTTP 402 or exhausted credits. Successful Firecrawl results (`status: "completed"` plain text or `success: true` structured responses) never trip the breaker even if scraped content mentions HTTP 402 or insufficient credits.
- **No untrusted error text stored or forwarded:** Only a fixed exhaustion category (`http-402` or `insufficient-credits`) and fixed message text are persisted to `stateFile` or included in blocked-call errors and synthetic lead notices. Raw upstream response or error text is never persisted or interpolated across sessions.
- **Shared circuit breaker:** Once any agent hits a 402 exhaustion error, subsequent Firecrawl calls across the session tree (the triggering session, sibling sub-agents, and the lead) are refused in `execute.before` for `cooldownSeconds` (default `180`) with an error naming the exhaustion and pointing to non-Firecrawl alternatives such as `webfetch`.
- **One-time lead notice:** When a sub-agent opens a new exhaustion episode, the plugin walks session ancestry with `session.get` and sends one `resume: false` synthetic notice (`Firecrawl credits exhausted`) to the lead (parent and root if nested) so it arrives on the lead's next step without waking an idle chat. Additional failing siblings and failed recovery probes within the same episode do not repeat the notice; if delivery fails transiently, the lead's next `context` or `execute.after` step retries it.
- **Half-open recovery after replenishment:** Once `cooldownSeconds` elapses, the plugin admits at most one actual Firecrawl request (tracked by its call ID) while blocking concurrent Firecrawl calls — including sibling sessions and parallel `Promise.all` inner calls inside a single `execute` script — until that probe settles. A clean probe completion closes the breaker for all agents; another 402 re-arms the cooldown for the same episode; a non-402 error, session idle with no running Code Mode job, or `probeTimeoutSeconds` (default `60`) releases the probe slot without leaving it stuck.
- **In-memory caching and persistence boundary:** Breaker state is cached in memory and shared across plugin instances in the same process. `stateFile` is written atomically with `0600` permissions and touched only on initial load, actual Firecrawl tool calls, or when an active exhaustion/pending notice exists, so unrelated tools and turns incur zero filesystem I/O. If writing `stateFile` fails, the updated in-memory breaker state remains active instead of being overwritten by stale disk state. Serialization and immediate cross-instance coordination are single-process; `stateFile` provides persistence across restarts/reloads and best-effort sharing across separate processes without cross-process advisory file locks.

## Configuration

All options are optional:

```json
["file:///<checkout>/packages/mcp-plugins/firecrawl-guard", {
  "cooldownSeconds": 180,
  "probeTimeoutSeconds": 60,
  "stateFile": "<state-directory>/firecrawl-guard.json"
}]
```

- `cooldownSeconds` (optional, positive number, default `180`): Seconds to block Firecrawl calls before admitting one recovery probe.
- `probeTimeoutSeconds` (optional, positive number, default `60`): Maximum seconds an unsettled probe holds the half-open slot before expiring.
- `stateFile` (optional, absolute path): JSON file (mode `0600`) for persisting breaker state across restarts, reloads, or plugin instances. When omitted, instances in the same service share state in memory.

## Files and verification

- `./firecrawl-guard.ts`: Direct and inner Code Mode tool detection, structured/JSON error exhaustion detection, circuit-breaker state machine, cached atomic `stateFile` persistence, and lead notice delivery.
- `index.ts`: Default plugin export.
- `npm test`: public repository test suite.
- `npm run typecheck`: strict TypeScript check against `@opencode/plugin` types.
