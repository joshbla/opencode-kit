import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { alarmPolicy, listedCachePolicies, type AlarmPolicy } from "@opencode-kit/core/model-policy"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { createMessageID, formatDuration } from "@opencode-kit/core/runtime"

type SessionID = SessionContext["sessionID"]
export type Policy = AlarmPolicy
/** `providers` and `models` override the defaults in core's model-policy.ts. */
export type Options = { tick: number; pureWaitSeconds: number; providers: Record<string, Policy>; models: Record<string, Record<string, Policy>> }
type Job = { started: number; command: string; shellID?: string }
type State = { model: SessionContext["model"]; request: number; alarm: number; jobs: Map<string, Job> }
export const label = "Cache-expiry alarm (OpenCode local plugin)"
export const refusal = "Clock-only waits are refused. Do not wait on the clock: tell the user, paging them if they may be away, in a main conversation, or report to your lead as a sub-agent. Record any later check in the plan or TODO and end your turn."

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === "object" && !Array.isArray(value) }
function positive(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value) && value > 0 }
export function optionsFor(value: Readonly<Record<string, unknown>>): Options {
  const { tick, pureWaitSeconds } = value
  if (!positive(tick) || !positive(pureWaitSeconds)) throw new Error("Cache-expiry alarm requires tick and pureWaitSeconds")
  const providers = value.providers === undefined ? {} : value.providers
  const models = value.models === undefined ? {} : value.models
  if (!record(providers) || !record(models)) throw new Error("Cache-expiry alarm providers and models must be objects")
  // The built-in margins are all 300 seconds, so they only rule out a tick of 150 seconds or more.
  const policies: unknown[] = [...listedCachePolicies().flatMap(policy => policy.alarm === undefined ? [] : [policy.alarm]), ...Object.values(providers)]
  for (const entries of Object.values(models)) {
    if (!record(entries)) throw new Error("Cache-expiry alarm models must map provider IDs to model policies")
    policies.push(...Object.values(entries))
  }
  for (const policy of policies) {
    if (!record(policy) || !positive(policy.lifetime) || !positive(policy.margin) || policy.margin <= tick * 2 || policy.lifetime <= policy.margin * 2)
      throw new Error("Cache policy requires lifetime > 2 * margin and margin > 2 * tick (seconds)")
  }
  return { tick, pureWaitSeconds, providers: providers as Options["providers"], models: models as Options["models"] }
}
export function policyFor(options: Options, model: { providerID: string; id: string }): Policy | undefined {
  return alarmPolicy(model, options)
}

/** Find a leading command boundary without splitting quoted strings or expansions. */
function leadingCommand(text: string): string {
  let depth = 0
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === "\\" && quote !== "'") { i++; continue }
    if (quote !== "") { if (char === quote) quote = ""; continue }
    if (char === "'" || char === '"') { quote = char; continue }
    if (char === "(") depth++
    else if (char === ")") depth--
    else if (depth === 0 && (char === ";" || char === "\n" || text.slice(i, i + 2) === "&&" || text.slice(i, i + 2) === "||")) return text.slice(0, i).trim()
  }
  return text.trim()
}

/** Replace only single date invocations; shell expressions are never executed. */
function clockExpression(expression: string): string | undefined {
  let text = expression
  for (let start = text.indexOf("$("); start !== -1; start = text.indexOf("$(")) {
    let quote = ""
    let end = -1
    for (let i = start + 2; i < text.length; i++) {
      const char = text[i]
      if (text.slice(i, i + 2) === "$(" || /[;|&<>`\n]/.test(char)) return undefined
      if (char === "\\" && quote !== "'") { i++; continue }
      if (quote !== "") { if (char === quote) quote = ""; continue }
      if (char === "'" || char === '"') { quote = char; continue }
      if (char === "(") return undefined
      if (char === ")") { end = i; break }
    }
    if (end === -1 || !/^date(?:\s|$)/.test(text.slice(start + 2, end).trim())) return undefined
    text = text.slice(0, start) + "clock" + text.slice(end + 1)
  }
  return text
}

/** Deliberately a small recognizer, not a shell interpreter. Never evaluate input. */
export function pureWait(command: string, threshold: number): boolean {
  // These narrowly matched CMD forms cannot contain command chaining, expansions, or other shell syntax.
  // A loopback ping sends its first packet immediately, so account only for the gaps between packets.
  const cmdTimeout = /^timeout\s+\/t\s+(\d+)(?:\s+\/nobreak)?$/i.exec(command.trim())
  if (cmdTimeout !== null) return Number(cmdTimeout[1]) > threshold
  const cmdPing = /^ping\s+-n\s+(\d+)\s+(127\.0\.0\.1|localhost|::1)(?:\s*>\s*nul)?$/i.exec(command.trim())
  if (cmdPing !== null) return Math.max(0, Number(cmdPing[1]) - 1) > threshold

  let text = command.trim().replace(/;\s*$/, "").trim()
  // Only inert numeric assignments or the standard epoch-clock read may precede sleep.
  // Arbitrary command substitutions and real work are deliberately not recognized.
  while (/^[A-Za-z_]\w*=(?:\d+|\$\(date\s+\+%s\));\s*/.test(text)) text = text.replace(/^[A-Za-z_]\w*=(?:\d+|\$\(date\s+\+%s\));\s*/, "")
  text = leadingCommand(text)
  const sleep = /^(?:(?:command|exec)\s+)?(?:\/bin\/|\/usr\/bin\/)?sleep\s+(.+)$/s.exec(text)
  if (sleep !== null) {
    const argument = sleep[1].trim()
    // Clock arithmetic is recognizable without executing untrusted expressions.
    if (argument.startsWith("$((") && argument.endsWith("))")) {
      const expression = clockExpression(argument.slice(3, -2).trim())
      if (expression === undefined || /[;\n`]|&&|\|\|/.test(expression) || !/^(?:[^()]|\([^()]*\))*$/.test(expression)) return false
      if (/^\d+(?:\.\d+)?$/.test(expression)) return Number(expression) > threshold
      return /\b(clock|date|now|target|deadline|epoch|wake|timestamp)\b/.test(expression)
    }
    const parts = argument.split(/\s+/)
    let seconds = 0
    for (const part of parts) {
      const match = /^(\d+(?:\.\d+)?)([smhd]?)$/.exec(part)
      if (match === null) return false
      const units: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }
      seconds += Number(match[1]) * units[match[2]]
    }
    return seconds > threshold
  }
  const powershell = /^Start-Sleep\s+-(Seconds|Milliseconds)\s+(\d+(?:\.\d+)?)$/i.exec(text)
  return powershell !== null && Number(powershell[2]) / (powershell[1].toLowerCase() === "milliseconds" ? 1000 : 1) > threshold
}

export function alarmText(job: Job, now: number, request: number, policy: Policy, child: boolean): string {
  return `${label}: A command has run ${formatDuration(now - job.started, "decimal-minutes")}; the configured prompt-cache lifetime has about ${formatDuration(request + policy.lifetime * 1000 - now, "decimal-minutes")} left. ` +
    `This may be an avoidable wait. If you are waiting on a time, the user, or anything outside your control, stop the command, ${child ? "report to your lead" : "tell the user, paging them if they may be away"}, record the later check in the plan or TODO, and end your turn. ` +
    "If this command is genuinely needed, say why in one line and continue. This is an estimated cache deadline, not a provider guarantee. " +
    `Command: ${JSON.stringify(job.command.slice(0, 300))}`
}

export function createCacheExpiryAlarmPlugin(): Plugin.Plugin {
  return { id: "local.cache-expiry-alarm", async setup(ctx) {
    const options = optionsFor(ctx.options)
    const sessions = new Map<SessionID, State>()
    const ended = new Map<string, number>()
    const lifetime = new AbortController()
    let disposed = false
    let ticking = false

    // A call refused by a later execute.before hook never reaches execute.after.
    // Calls only finish before the next request or idle, so any job still lacking
    // a background shell ID at those points can never complete; retire it.
    const retireUnlaunched = (state: State) => { for (const [id, job] of state.jobs) if (job.shellID === undefined) state.jobs.delete(id) }
    await ctx.session.hook("context", event => {
      const old = sessions.get(event.sessionID)
      if (old !== undefined) { old.model = event.model; old.request = Date.now(); retireUnlaunched(old); return }
      sessions.set(event.sessionID, { model: event.model, request: Date.now(), alarm: 0, jobs: new Map() })
    })
    await ctx.tool.hook("execute.before", event => {
      if (event.tool !== "shell" || !record(event.input) || typeof event.input.command !== "string") return
      if (pureWait(event.input.command, options.pureWaitSeconds)) throw new Error(refusal)
      const state = sessions.get(event.sessionID)
      if (state === undefined) return
      const policy = policyFor(options, state.model)
      if (policy === undefined) return
      // A provider whose single step can hold many model requests times its alarm from the latest
      // request rather than the step's start, which would otherwise cut the command short.
      if (providerCapabilities(state.model.providerID).cache.alarmMode === "latest-request") state.request = Date.now()
      // Native foreground timeout backgrounds the process rather than killing it.
      // Leave two timer ticks before the alarm to admit the shell result first.
      if (event.input.background !== true) {
        const cap = Math.max(1, state.request + (policy.lifetime - policy.margin - options.tick * 2) * 1000 - Date.now())
        // The native shell's documented absent-timeout behavior is 120 seconds;
        // never lengthen that ordinary foreground wait while imposing the cap.
        if (event.input.timeout === undefined) { if (cap < 120000) event.input.timeout = cap }
        else if (typeof event.input.timeout === "number" && event.input.timeout > cap) event.input.timeout = cap
      }
      state.jobs.set(event.id, { started: Date.now(), command: event.input.command })
    })
    await ctx.tool.hook("execute.after", async event => {
      if (event.tool !== "shell") return
      const state = sessions.get(event.sessionID)
      const job = state?.jobs.get(event.id)
      if (state === undefined || job === undefined) return
      if (event.status === "completed" && event.result.metadata?.status === "running" && typeof event.result.metadata.shellID === "string") {
        job.shellID = event.result.metadata.shellID
        if (ended.has(job.shellID)) state.jobs.delete(event.id)
        const policy = policyFor(options, state.model)
        if (state.jobs.has(event.id) && policy !== undefined && Date.now() >= Math.max(state.request, state.alarm) + (policy.lifetime - policy.margin - options.tick * 2) * 1000) {
          const session = await ctx.session.get({ sessionID: event.sessionID })
          try {
            const text = alarmText(job, Date.now(), state.request, policy, session.parentID !== undefined)
            await ctx.session.synthetic({ sessionID: event.sessionID, id: createMessageID(), text, description: "Long-command cache deadline", resume: false })
            state.alarm = Date.now()
          } catch (error) { console.warn("Cache-expiry foreground note failed; the command continues", error) }
        }
      } else state.jobs.delete(event.id)
    })
    await ctx.session.hook("experimental.idle", event => {
      const state = sessions.get(event.sessionID)
      if (state === undefined) return
      const active = new Set(event.background.filter(job => job.kind === "shell" && job.sessionID === event.sessionID).map(job => job.kind === "shell" ? job.shellID : ""))
      retireUnlaunched(state)
      for (const [id, job] of state.jobs) if (job.shellID !== undefined && !active.has(job.shellID)) state.jobs.delete(id)
      if (state.jobs.size === 0) sessions.delete(event.sessionID)
    })
    const events = ctx.event.subscribe({ signal: lifetime.signal, types: ["shell.exited", "shell.deleted"] })
    void (async () => {
      for await (const event of events) {
        const id = event.data.id
        ended.set(id, Date.now())
        for (const state of sessions.values()) for (const [key, job] of state.jobs) if (job.shellID === id) state.jobs.delete(key)
      }
    })().catch(error => { if (!disposed) console.warn("Cache-expiry shell event subscription failed", error) })

    async function tick() {
      for (const [id, time] of ended) if (Date.now() - time > 60000) ended.delete(id)
      await Promise.all([...sessions].map(async ([sessionID, state]) => {
        const policy = policyFor(options, state.model)
        if (policy === undefined || state.jobs.size === 0) return
        const now = Date.now()
        const interval = (policy.lifetime - policy.margin) * 1000
        if (now < Math.max(state.request, state.alarm) + interval) return
        // Reconcile terminal notices before waking; protects against event-delivery races.
        const history = await ctx.session.context({ sessionID })
        const finished = new Set(history.flatMap(message => message.type === "synthetic" && message.metadata?.source === "shell" && typeof message.metadata.shellID === "string" ? [message.metadata.shellID] : []))
        for (const [id, job] of state.jobs) if (job.shellID !== undefined && finished.has(job.shellID)) state.jobs.delete(id)
        const job = [...state.jobs.values()].sort((a, b) => a.started - b.started)[0]
        if (job === undefined || disposed || Date.now() < Math.max(state.request, state.alarm) + interval) return
        const session = await ctx.session.get({ sessionID })
        const text = alarmText(job, Date.now(), state.request, policy, session.parentID !== undefined)
        await ctx.session.synthetic({ sessionID, id: createMessageID(), text, description: "Long-command cache deadline", resume: true })
        state.alarm = Date.now()
      }).map(task => task.catch(error => console.warn("Cache-expiry alarm delivery failed; retrying next tick", error))))
    }
    const timer = setInterval(() => {
      if (ticking || disposed) return
      ticking = true
      void tick().finally(() => { ticking = false })
    }, options.tick * 1000)
    return () => { disposed = true; clearInterval(timer); lifetime.abort(); sessions.clear(); ended.clear() }
  } }
}
