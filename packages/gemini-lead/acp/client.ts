// Client for Google's official `agy acp` server: the harness keeps its own model loop, tools and sign-in.
import type { ContentBlock } from "../attachments.ts"
import { AcpConnection, AcpRpcError, AcpUncertainError, type Frame, type Json, type Params } from "./connection.ts"
import { AgyProcess, type ProcessRow, type Shutdown } from "./process.ts"

/** What a prompt holds: text, or ACP content blocks. */
export type PromptContent = string | readonly ContentBlock[]
export type HttpMcpServer = { type: "http"; name: string; url: string; headers: { name: string; value: string }[] }
export type PermissionOption = { optionId: string; name: string; kind: string }
export type PermissionRequest = { sessionId: string; toolCall: Params; options: PermissionOption[] }
/** Returns true only for a call this client knows and wants to allow, once. Everything else is rejected. A promise keeps
 * agy waiting, for example while a person decides. */
export type PermissionPolicy = (request: PermissionRequest) => boolean | Promise<boolean>
/** A form agy wants the user to fill in, as when its `ask_question` runs. */
export type Elicitation = { sessionId: string; message: string; schema: Json | undefined }
export type ElicitationAnswer = { action: "accept"; content: Params } | { action: "decline" | "cancel" }
export type ConfigOption = { id: string; currentValue: Json; values: string[] }
export type SessionEvent =
  | { type: "update"; at: number; duringTurn: boolean; update: Params }
  | { type: "permission"; at: number; duringTurn: boolean; allowed: boolean; toolCall: Params }
export type Turn = { stopReason: string; events: SessionEvent[]; text: string; result: Params }

const object = (value: Json | undefined): Params => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}
const list = (value: Json | undefined): Json[] => Array.isArray(value) ? value : []

export function configOptions(value: Json | undefined): ConfigOption[] {
  return list(value).map(object).map(option => ({
    id: String(option.id),
    currentValue: option.currentValue,
    // Values are flat or in groups that carry their own `options`.
    values: list(option.options).map(object).flatMap(entry => Array.isArray(entry.options) ? entry.options.map(object) : [entry]).map(entry => String(entry.value)),
  }))
}

/** The assistant's own text; tool output and thoughts are separate update kinds. */
export function assistantText(events: readonly SessionEvent[]) {
  return events.map(event => {
    if (event.type !== "update" || event.update.sessionUpdate !== "agent_message_chunk") return ""
    const content = object(event.update.content)
    return content.type === "text" ? String(content.text) : ""
  }).join("")
}

export class AgyAcpSession {
  readonly id: string
  /** Empty without `ClientOptions.transcript`. */
  readonly events: SessionEvent[] = []
  /** agy's answer to the request that opened this session, including its account tier under `_meta`. */
  readonly setup: Params
  options: ConfigOption[]
  /** Settles once agy has answered the latest request. After a steer, the request before it is answered as soon as agy
   * has read the steer, so take this before steering to learn when that happened. */
  answered: Promise<void> = Promise.resolve()
  private readonly connection: AcpConnection
  private running = 0
  private turn: { start: number; done: Promise<Turn>; resolve: (turn: Turn) => void; reject: (error: unknown) => void } | undefined
  private cancelling = false
  private closed = false
  private readonly transcript: boolean

  constructor(connection: AcpConnection, id: string, setup: Params, transcript: boolean) {
    this.connection = connection
    this.transcript = transcript
    this.id = id
    this.setup = setup
    this.options = configOptions(setup.configOptions)
  }

  get busy() { return this.running > 0 }
  /** Tool calls may be approved only inside a turn that is not being cancelled. */
  get accepting() { return this.busy && !this.cancelling && !this.closed }

  /** Starts a turn. Refused while one runs, because agy would treat it as steering. */
  prompt(content: PromptContent): Promise<Turn> {
    if (this.closed) return Promise.reject(new Error("This session is closed"))
    if (this.busy) return Promise.reject(new Error("A turn is already running; use steer() to add to it"))
    const start = this.events.length
    let resolve!: (turn: Turn) => void
    let reject!: (error: unknown) => void
    const done = new Promise<Turn>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
    this.turn = { start, done, resolve, reject }
    this.send(content).catch(() => {}) // Reported through the turn.
    return done
  }

  /** Adds an instruction to the running turn and settles with that same turn, or rejects if agy refuses the addition. */
  async steer(content: PromptContent): Promise<Turn> {
    const turn = this.turn
    if (this.closed) throw new Error("This session is closed")
    if (!this.busy || turn === undefined) throw new Error("No turn is running to steer")
    if (this.cancelling) throw new Error("The running turn is being cancelled")
    await this.send(content)
    return turn.done
  }

  /** Asks agy to stop the running turn; the turn's own promise then settles with `cancelled`. */
  cancel() {
    if (!this.busy || this.closed || this.connection.closed) return
    this.cancelling = true
    this.connection.notify("session/cancel", { sessionId: this.id })
  }

  /** Called by the owning client only. */
  retire() { this.closed = true }

  /** Sets an option and confirms the value agy reports back. */
  async configure(id: string, value: string) {
    if (this.closed) throw new Error("This session is closed")
    const option = this.options.find(item => item.id === id)
    if (option === undefined || !option.values.includes(value)) throw new Error(`agy does not offer ${id}=${value}: ${JSON.stringify(option)}`)
    const result = object(await this.connection.request("session/set_config_option", { sessionId: this.id, configId: id, value }, 30_000))
    this.options = configOptions(result.configOptions)
    this.requireOption(id, value)
  }

  requireOption(id: string, value: string) {
    const current = this.options.find(item => item.id === id)?.currentValue
    if (current !== value) throw new Error(`agy reports ${id}=${JSON.stringify(current)} instead of ${value}`)
  }

  /** Called by the owning client only. */
  record(event: { type: "update"; update: Params } | { type: "permission"; allowed: boolean; toolCall: Params }) {
    if (event.type === "update" && event.update.sessionUpdate === "config_option_update") this.options = configOptions(event.update.configOptions)
    if (this.transcript) this.events.push({ ...event, at: Date.now(), duringTurn: this.busy })
  }

  /** Steering makes agy answer the earlier request at once with `end_turn` while the work, even a running tool call,
   * continues under the newer request. So a turn ends with the last of its requests to be answered, never the first. */
  private async send(content: PromptContent) {
    const turn = this.turn!
    const original = this.running === 0
    this.running++
    let answered!: () => void
    this.answered = new Promise(resolve => { answered = resolve })
    await this.connection.request("session/prompt", { sessionId: this.id, prompt: typeof content === "string" ? [{ type: "text", text: content }] : [...content] }, undefined, outcome => {
      answered()
      if (--this.running > 0) {
        // A rejected addition has its own caller. Failure of the original request
        // must also reach the shared turn, even if a steer succeeds later.
        if (original && "error" in outcome) turn.reject(outcome.error)
        return
      }
      this.cancelling = false
      if ("error" in outcome) return turn.reject(outcome.error)
      const result = object(outcome.result)
      const events = this.events.slice(turn.start)
      turn.resolve({ stopReason: String(result.stopReason), events, text: assistantText(events), result })
    })
  }
}

export type ClientOptions = {
  command: string
  /** Added after `acp`. Never pass --dangerously-skip-permissions: the permission policy would be bypassed. */
  args?: readonly string[]
  /** A command prefix that runs agy, such as a sandbox wrapper. */
  launcher?: readonly string[]
  cwd: string
  env: NodeJS.ProcessEnv
  /** How long agy may take to exit on its own, and again after SIGTERM. */
  graceMs?: number
  /** Replaces the `ps` listing in tests. */
  list?: () => ProcessRow[]
  permission: PermissionPolicy
  /** Shows agy's questions as forms. Without it, agy is told that forms are unavailable and asks in its reply instead. */
  elicit?: (request: Elicitation) => Promise<ElicitationAnswer>
  /** Whether sessions keep every event, which `Turn.events` and `Turn.text` come from. On unless switched off; a chat
   * that lasts for days and follows `update` instead should not hold them all. */
  transcript?: boolean
  /** Every `session/update` of a session this client opened, after the session recorded it. Those agy sent before the
   * session was open here follow as soon as it is, ahead of the promise that returns it. */
  update?: (sessionId: string, update: Params) => void
  frame?: (frame: Frame) => void
}

/** Updates kept for sessions still being opened. Far more than agy sends then; beyond it the connection ends. */
const EARLY_LIMIT = 1000

export class AgyAcpClient {
  readonly process: AgyProcess
  readonly cwd: string
  initialized: Params = {}
  private readonly connection: AcpConnection
  private readonly permission: PermissionPolicy
  private readonly elicit: ClientOptions["elicit"]
  private readonly transcript: boolean
  private readonly sessions = new Map<string, AgyAcpSession>()
  private readonly opening = new Set<string>()
  private readonly updated: ClientOptions["update"]
  /** Requests to open a session that are not finished. agy can report on a session before its answer has been handled. */
  private unfinished = 0
  private early: { id: string; update: Params }[] = []
  private stopping = false

  private constructor(options: ClientOptions) {
    const args = options.args === undefined ? [] : options.args
    if (args.some(arg => /^--?dangerously/.test(arg))) throw new Error("The agy ACP client does not run without permission checks")
    this.cwd = options.cwd
    this.permission = options.permission
    this.elicit = options.elicit
    this.transcript = options.transcript !== false
    this.updated = options.update
    const [executable, ...rest] = [...(options.launcher === undefined ? [] : options.launcher), options.command, "acp", ...args]
    this.process = new AgyProcess(executable, rest, options.cwd, options.env, options)
    this.connection = new AcpConnection(this.process.child.stdout, this.process.child.stdin, {
      request: (method, params) => this.answer(method, params),
      notification: (method, params) => {
        if (method !== "session/update") return
        const id = String(params.sessionId)
        const session = this.sessions.get(id)
        const update = object(params.update)
        if (session !== undefined) return this.deliver(session, update)
        if (this.unfinished === 0) return
        if (this.early.length >= EARLY_LIMIT) throw new Error("too many updates for sessions that are not open")
        this.early.push({ id, update })
      },
      ...(options.frame === undefined ? {} : { frame: options.frame }),
    })
    void this.process.exited.then(() => this.connection.close("agy exited"))
  }

  /** Starts agy and returns at once, so the caller owns the process before waiting for `initialize()`. */
  static launch(options: ClientOptions) { return new AgyAcpClient(options) }

  async initialize() {
    this.requireRunning()
    try {
      this.initialized = object(await this.connection.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...(this.elicit === undefined ? {} : { elicitation: { form: {} } }) },
        clientInfo: { name: "agy-acp-client", version: "1" },
      }, 30_000))
      this.requireRunning()
      if (this.initialized.protocolVersion !== 1) throw new Error(`agy speaks ACP version ${this.initialized.protocolVersion}, not 1`)
    } catch (error) {
      await this.stop()
      throw error
    }
  }

  private systemPromptMeta(systemPrompt: string | undefined): Params | undefined {
    return systemPrompt === undefined || systemPrompt === ""
      ? undefined
      : { antigravity: { systemPrompt: { append: systemPrompt } } }
  }

  async newSession(mcpServers: HttpMcpServer[], systemPrompt?: string) {
    this.requireRunning()
    const _meta = this.systemPromptMeta(systemPrompt)
    return this.open("session/new", { cwd: this.cwd, mcpServers, ...(_meta === undefined ? {} : { _meta }) }, result => {
      if (typeof result.sessionId !== "string") throw new Error("agy did not return a session ID")
      return result.sessionId
    })
  }

  /** Reopens a saved conversation without replaying its history, with only the MCP servers given here. */
  async resumeSession(id: string, mcpServers: HttpMcpServer[], systemPrompt?: string) {
    this.requireRunning()
    if (this.sessions.has(id) || this.opening.has(id)) throw new Error("This session is already open on this client")
    this.opening.add(id)
    const _meta = this.systemPromptMeta(systemPrompt)
    try { return await this.open("session/resume", { sessionId: id, cwd: this.cwd, mcpServers, ...(_meta === undefined ? {} : { _meta }) }, () => id) }
    finally { this.opening.delete(id) }
  }

  /** Branches a conversation after the turn that contains `messageId`. The original stays open. */
  async forkSession(id: string, messageId: string, mcpServers: HttpMcpServer[], systemPrompt?: string) {
    this.requireRunning()
    const sys = this.systemPromptMeta(systemPrompt)
    return this.open("session/fork", {
      sessionId: id, cwd: this.cwd, mcpServers,
      _meta: { jetbrains: { air: { fork: { version: 1, messageId } } }, ...(sys === undefined ? {} : sys) },
    }, result => {
      if (typeof result.sessionId !== "string" || this.sessions.has(result.sessionId)) throw new Error("agy did not return a new session ID")
      return result.sessionId
    })
  }

  async closeSession(session: AgyAcpSession) {
    session.retire()
    await this.connection.request("session/close", { sessionId: session.id }, 30_000)
    this.sessions.delete(session.id)
  }

  /** Safe at any time after `launch()`, including before agy has answered `initialize`. */
  async stop(): Promise<Shutdown> {
    this.stopping = true
    for (const session of this.sessions.values()) session.retire()
    const result = await this.process.shutdown()
    this.connection.close("the client stopped agy")
    return result
  }

  private requireRunning() { if (this.stopping) throw new Error("This agy process is being stopped") }

  private async open(method: string, params: Params, idOf: (result: Params) => string): Promise<AgyAcpSession> {
    this.unfinished++
    try {
      const result = object(await this.connection.request(method, params, 60_000))
      const id = idOf(result)
      this.requireRunning()
      const session = new AgyAcpSession(this.connection, id, result, this.transcript)
      this.sessions.set(id, session)
      const waiting = this.early.filter(item => item.id === id)
      this.early = this.early.filter(item => item.id !== id)
      for (const { update } of waiting) this.deliver(session, update)
      return session
    } finally {
      if (--this.unfinished === 0) this.early = []
    }
  }

  private deliver(session: AgyAcpSession, update: Params) {
    session.record({ type: "update", update })
    this.updated?.(session.id, update)
  }

  private async answerElicitation(elicit: NonNullable<ClientOptions["elicit"]>, params: Params): Promise<Json> {
    if (params.mode !== "form") throw new AcpRpcError("elicitation/create", -32602, "Only form elicitations are supported")
    const session = this.sessions.get(String(params.sessionId))
    if (session === undefined || !session.accepting) return { action: "cancel" }
    const answer = await elicit({ sessionId: session.id, message: typeof params.message === "string" ? params.message : "", schema: params.requestedSchema })
      .catch((): ElicitationAnswer => ({ action: "cancel" }))
    return session.accepting ? answer : { action: "cancel" } // A person can take longer than the turn lasts.
  }

  private async answer(method: string, params: Params): Promise<Json> {
    if (method === "elicitation/create" && this.elicit !== undefined) return this.answerElicitation(this.elicit, params)
    if (method !== "session/request_permission") throw new AcpRpcError(method, -32601, "Method not found")
    const session = this.sessions.get(String(params.sessionId))
    const toolCall = object(params.toolCall)
    const offered = list(params.options).map(object)
    const options = offered.map(option => ({ optionId: String(option.optionId), name: String(option.name), kind: String(option.kind) }))
    // The answer is only an ID, so with a shared or malformed one agy could take a refusal for an approval.
    const distinct = offered.every(({ optionId, kind }) => typeof optionId === "string" && optionId !== "" && typeof kind === "string")
      && new Set(options.map(option => option.optionId)).size === options.length
    // Only one-time answers: a remembered "always" would outlive this decision.
    // Several would be a choice that nobody has made.
    const allowing = options.filter(option => option.kind === "allow_once")
    const once = distinct && allowing.length === 1 ? allowing[0] : undefined
    const reject = distinct ? options.find(option => option.kind === "reject_once") : undefined
    let allowed = false
    let accepting = session !== undefined && session.accepting
    try {
      if (session !== undefined && accepting && once !== undefined) {
        const verdict = this.permission({ sessionId: session.id, toolCall, options })
        allowed = typeof verdict === "boolean" ? verdict : await verdict
        accepting = session.accepting // A person can take longer than the turn lasts.
        allowed &&= accepting
      }
    } catch {}
    session?.record({ type: "permission", allowed, toolCall })
    const choice = !accepting ? undefined : allowed ? once : reject
    return { outcome: choice === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: choice.optionId } }
  }
}

export { AcpRpcError, AcpUncertainError }
