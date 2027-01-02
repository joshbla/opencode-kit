// One OpenCode chat led by one agy ACP session.
//
// agy keeps its own loop: a turn there lasts across as many OpenCode steps as it needs. A step ends, and OpenCode gets
// control, when agy calls an OpenCode tool, when new input waits that only another step can bring, or when agy finishes.
//
// A call agy made is in exactly one place: `parked` while its answer is due over MCP, or `owed` once agy holds a receipt
// for it and its result is due as a message. Whoever acts on a parked call after waiting for anything looks there again.
import { StreamEvent } from "@opencode/ai/effect"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import { AcpRpcError, AgyAcpClient, type AgyAcpSession, type Elicitation, type ElicitationAnswer, type PermissionRequest, type PromptContent } from "./acp/client.ts"
import type { Params } from "./acp/connection.ts"
import { agyEnvironment } from "./acp/process.ts"
import { isMcp, mcpServersOf, nativePermission, UNTRACKED } from "./approval.ts"
import { MAX_ATTACHMENT, MAX_ATTACHMENTS, MAX_STAGED_ATTACHMENTS, promptCapabilities, supportsSystemPromptAppend, type ContentBlock, type PromptCapabilities, withLead } from "./attachments.ts"
import {
  AUTO_COMPACT_SHARE,
  CANCELLED,
  compactCommand,
  compactedOnRequest,
  formatMcpResult,
  HELD,
  isOwnMcpCall,
  lastSeen,
  lateInput,
  mediaInput,
  mediaSupported,
  NOT_RUN,
  ownArguments,
  receipt,
  RESENT_NOTE,
  resultInput,
  slashCommandDiff,
  slashCommandName,
  toolTextInput,
  watchRequest,
} from "./chat-format.ts"
import {
  CompactionError,
  type AgentCheck,
  type ChatEvent as Event,
  type ChatOptions,
  type CompactWatch,
  type Launch,
  type McpCall,
  type OpenMode,
  type Parked,
  type Step,
  type StepOutcome,
  type ToolOutcome,
} from "./chat-types.ts"
import { NEW_INPUT_TEXT, QUIET_TEXT, renderBlocks, type Fresh, type LeadInput, type NativeResult } from "./inputs.ts"
import { EXPECTED_LEAD_SLASH_COMMANDS } from "./lead-agent.ts"
import {
  checkInputSize,
  DEFERRED_STEER_NOTE,
  MAX_PROMPT_STEP_BYTES,
  MAX_TOOL_RESULT_BYTES,
  planDelivery,
  STAGING_BLOCKED_TOOL,
  STAGING_MEDIA_PART_TIMEOUT_MS,
  STAGING_PART_TIMEOUT_MS,
  stagingNote,
  utf8Bytes,
  type DeliveryPlan,
} from "./prompt-budget.ts"
import { isDaemon, mergeCall, settled, StepWriter, toolName, UsageMeter, type BuiltinCall, type UsageSample } from "./step-writer.ts"
import { ANTIGRAVITY_WINDOW } from "@opencode-kit/core/provider-capabilities"
import type { HarnessCompactionEvent, HarnessCompactionRequest, HarnessCompactionResult } from "@opencode-kit/core/capabilities"
import type { ChatIdentity } from "./identity.ts"
import type { ReceiptedCall } from "./sync/record.ts"
import { ToolServer, type LeadTool, type Resolution } from "./tool-server.ts"

export { CompactionError, type AgentCheck, type ChatOptions, type Launch, type OpenMode, type Step, type StepOutcome }

/** Calls that overlap arrive as separate requests, though agy 1.6.4 was seen making those of one model step one after another.
 * OpenCode runs together only what one step returns, so a step waits until none has arrived for this long, and up to the
 * limit for a call agy has announced but not made yet. */
const GATHER_MS = 20
const GATHER_LIMIT_MS = 100
const STEER_READ_MS = 10_000
const CANCEL_MS = 15_000
const EDIT_MS = 10_000
const ROLE_CHECK_MS = 30_000
/** How long agy may take to report that it has read a receipt before its turn is ended anyway. */
const RECEIPT_READ_MS = 1000

export class LeadChat {
  /** Input admitted to this chat that no step has received yet. */
  readonly waiting: Set<string>
  /** Summary of the most recent step, populated before `step()` returns or throws. */
  lastStep: StepOutcome | undefined
  /** While a handoff is under way, agy gets no OpenCode tool it has not started yet and no approval for its own. */
  held = false
  private readonly options: ChatOptions
  private readonly restrictAgent: boolean
  private readonly client: AgyAcpClient
  private readonly server: ToolServer
  private session!: AgyAcpSession
  private tools: readonly LeadTool[] = []
  private readonly parked = new Map<string, Parked>()
  /** Names by call ID. */
  private readonly owed = new Map<string, string>()
  /** Names by ID of calls OpenCode was running when the turn was stopped. One may have finished without agy hearing of it. */
  private readonly unheard = new Map<string, string>()
  /** 0-based media indices already submitted over ACP per call ID; survives interrupted steps so a later unheard result does not resend pixels. */
  private readonly deliveredMedia = new Map<string, Set<number>>()
  /** Call IDs whose oversized text was already delivered over ACP ahead of the MCP pointer. */
  private readonly deliveredText = new Set<string>()
  /** Input IDs for which the deferred-steer banner has already been shown. */
  private readonly announcedDeferred = new Set<string>()
  /** agy's own calls that have not ended, by the ID agy gave them. */
  private readonly builtins = new Map<string, BuiltinCall>()
  private readonly shown = new Set<string>()
  /** Calls to OpenCode's tools that agy has announced over ACP and not reported as ended. */
  private readonly announced = new Set<string>()
  /** Unfinished MCP calls tracked by ACP `toolCallId`, independently of `builtins` display input and `announced`. */
  private readonly mcp = new Map<string, McpCall>()
  private queue: Event[] = []
  private wake: () => void = () => {}
  /** Identifies the running agy turn; undefined between turns. */
  private turn: { done: Promise<unknown>; stop: AbortController } | undefined
  /** Tracks an in-flight intermediate staging `session/prompt` (while `this.turn` remains undefined so output/tools stay muted). */
  private staging: { done: Promise<unknown>; stop: AbortController } | undefined
  private cancelling: Promise<void> | undefined
  /** `cancelling` is ending the turn for a receipt, not for a Stop. */
  private yielding = false
  private fallbackError: Error | undefined
  /** Set when `resume`/`fork` with `fallbackToNew` was refused by agy with an RPC error and reused this process for `session/new`. */
  private fellBackError: AcpRpcError | undefined
  /** Initial advertised slash commands by session (from `available_commands_update`). Slash commands detect default-agent
   * fallback and mid-session surface drift, but do not prove the built-in tool inventory. */
  private readonly slashCommands = new Map<string, ReadonlySet<string>>()
  private slashCommandsChanged: () => void = () => {}
  private stepping = false
  /** OpenCode has taken the open step's first snapshot and not begun its last, so a file changed now can be taken back. */
  private recording = false
  private recordingChanged: (() => void)[] = []
  /** File edits agy may make and has not reported as ended. */
  private readonly editing = new Map<string, NodeJS.Timeout>()
  private editsSettled: (() => void)[] = []
  private readonly systemPromptBytes: number
  private turnMessageId: string | undefined
  private settledMessageId: string | undefined
  /** The latest model request. Compared by `used`, which every update has; the split that `context` needs can be missing. */
  private lastRequest: UsageSample | undefined
  private readonly meter = new UsageMeter()
  /** The `/compact` sent into this turn, until agy has compacted. */
  private pendingCompact: CompactWatch & { readonly request: HarnessCompactionRequest } | undefined
  /** Compactions in a step that loads its input in parts, reported when agy has taken all of it. Otherwise they are forked away with it. */
  private heldCompactions: Parameters<NonNullable<ChatOptions["onCompacted"]>>[0][] | undefined
  /** `compactNow()` while it runs. */
  private manualCompact: CompactWatch & { after?: UsageSample; messageId?: string } | undefined
  /** Early `usage_update` notifications keyed by ACP session ID, buffered before `enter(session)` assigns `this.session`. */
  private readonly usageBySession = new Map<string, { used?: number }>()
  private failure: Error | undefined
  private opened = false
  private closing = false
  private disposed = false
  private processExitedFlag = false
  private cleanExit = false
  private shutdownPromise: Promise<void> | undefined

  private constructor(options: ChatOptions) {
    this.options = options
    this.systemPromptBytes = utf8Bytes(options.systemPrompt ?? "")
    this.restrictAgent = options.launch.agentCheck !== undefined
      || options.launch.roleQuestionOnly !== undefined
      || (options.launch.args?.some(arg => arg === "--agent" || arg.startsWith("--agent=")) ?? false)
    if (options.tools !== undefined) this.tools = options.tools
    this.waiting = options.waiting === undefined ? new Set() : options.waiting
    if (options.receipted !== undefined) for (const item of options.receipted) this.owed.set(item.id, item.name)
    if (options.unheard !== undefined) for (const item of options.unheard) this.unheard.set(item.id, item.name)
    this.server = new ToolServer({ tools: () => this.tools, call: (name, input, signal, delivered) => this.call(name, input, signal, delivered) }, options.launch.mcpFrame, options.identity?.endpoint)
    const { command, args, launcher, env, source = process.env, frame, graceMs } = options.launch
    this.client = AgyAcpClient.launch({
      command,
      ...(args === undefined ? {} : { args }),
      ...(launcher === undefined ? {} : { launcher }),
      ...(frame === undefined ? {} : { frame }),
      ...(graceMs === undefined ? {} : { graceMs }),
      cwd: options.directory,
      env: env === undefined ? { ...agyEnvironment(source), ...(options.sessionID === undefined ? {} : { OPENCODE_SESSION_ID: options.sessionID }) } : env,
      transcript: false,
      permission: request => this.permission(request),
      ...(options.elicit === undefined ? {} : { elicit: request => this.elicit(options.elicit!, request) }),
      update: (sessionId, update) => this.update(sessionId, update),
    })
    void this.client.process.exited.then(() => {
      this.processExitedFlag = true
      if (this.closing || this.failure !== undefined) this.disposeOnce()
    })
  }

  static async open(options: ChatOptions): Promise<LeadChat> {
    const { signal, launch } = options
    let chat: LeadChat
    try {
      signal?.throwIfAborted()
      chat = new LeadChat(options)
    } catch (error) {
      launch.dispose?.()
      throw error
    }
    // Ends the process under whatever request is pending, which then fails.
    const abandon = () => { void chat.client.stop() }
    signal?.addEventListener("abort", abandon, { once: true })
    try {
      await chat.client.initialize()
      const capabilities = chat.client.initialized.agentCapabilities as { mcpCapabilities?: { http?: unknown } } | undefined
      if (capabilities?.mcpCapabilities?.http !== true) throw new Error("agy does not offer HTTP MCP servers")
      if (!supportsSystemPromptAppend(chat.client.initialized)) {
        throw new Error("agy does not advertise _meta.antigravity.systemPrompt.append; refusing to launch Gemini lead without system prompt support")
      }
      const mode = options.mode === undefined ? { kind: "new" as const } : options.mode
      const { agentCheck: check, roleQuestionOnly } = launch
      if (roleQuestionOnly !== undefined && (mode.kind !== "new" || check !== undefined)) throw new Error("A launch for the role question alone needs a new session without a role check")
      const mcp = roleQuestionOnly === undefined ? [await chat.server.start()] : []
      const commandsTimeoutMs = roleQuestionOnly?.commandsTimeoutMs ?? check?.timeoutMs
      if (mode.kind === "new") {
        await chat.enter(await chat.client.newSession(mcp, options.systemPrompt))
        if (chat.restrictAgent) await chat.listedSlashCommands(commandsTimeoutMs, signal)
      } else {
        let reopened: AgyAcpSession | undefined
        try {
          reopened = mode.kind === "resume"
            ? await chat.client.resumeSession(mode.sessionId, mcp, options.systemPrompt)
            : await chat.client.forkSession(mode.sessionId, mode.messageId, mcp, options.systemPrompt)
        } catch (error) {
          if (!(error instanceof AcpRpcError) || mode.fallbackToNew !== true) throw error
          chat.fellBackError = error
        }
        if (reopened !== undefined) {
          await chat.enter(reopened)
          if (mode.kind === "fork") chat.settledMessageId = mode.messageId
        } else {
          signal?.throwIfAborted()
          if (chat.fallbackError !== undefined) throw chat.fallbackError
          // Reopening failed with an RPC error; reuse this process for a fresh session.
          chat.owed.clear()
          chat.unheard.clear()
          await chat.enter(await chat.client.newSession(mcp, options.systemPrompt))
        }
        if (chat.restrictAgent) await chat.listedSlashCommands(commandsTimeoutMs, signal)
      }
      if (chat.fallbackError !== undefined) throw chat.fallbackError
      signal?.throwIfAborted()
      chat.opened = true
      void chat.client.process.exited.then(() => chat.fail(new Error("agy exited")))
      return chat
    } catch (error) {
      chat.closing = true // A late exit then still removes the launch's files.
      try {
        await chat.shutdown()
      } catch (problem) {
        console.warn(`Gemini lead: error while stopping an agy that failed to open (${String(problem)})`)
      }
      if (!chat.processExited) options.onUnconfirmedExit?.(chat.exited)
      signal?.throwIfAborted()
      if (chat.fallbackError !== undefined) throw chat.fallbackError
      throw error
    } finally {
      signal?.removeEventListener("abort", abandon)
    }
  }

  private async enter(session: AgyAcpSession): Promise<void> {
    this.session = session
    const earlyUsage = this.usageBySession.get(session.id)
    this.lastRequest = earlyUsage?.used === undefined ? undefined : { used: earlyUsage.used, context: earlyUsage.used, cached: undefined }
    for (const [id, value] of Object.entries(this.options.settings)) await session.configure(id, value)
    await this.options.launch.onSessionOpen?.(session)
    if (this.fallbackError !== undefined) throw this.fallbackError
  }

  /** Waits for agy to list the current session's slash commands (`available_commands_update`). */
  private async listedSlashCommands(timeoutMs: number | undefined, signal?: AbortSignal): Promise<ReadonlySet<string>> {
    const { id } = this.session
    let limit: Promise<"late" | "exited"> | undefined
    for (;;) {
      if (this.fallbackError !== undefined) throw this.fallbackError
      const known = this.slashCommands.get(id)
      if (known !== undefined) return known
      const changed = new Promise<"changed">(resolve => { this.slashCommandsChanged = () => resolve("changed") })
      limit ??= Promise.race([
        delay(timeoutMs ?? ROLE_CHECK_MS, "late" as const, { ref: false, signal }),
        this.client.process.exited.then(() => "exited" as const),
      ])
      const outcome = await Promise.race([changed, limit])
      if (outcome === "late") throw new Error("agy did not list its commands; slash-command surface check could not complete")
      if (outcome === "exited") throw this.fallbackError ?? new Error("agy exited")
    }
  }

  get sessionId(): string { return this.session.id }
  get directory(): string { return this.options.directory }
  get identity(): ChatIdentity | undefined { return this.options.identity }
  get endpointName(): string | undefined { return this.server.endpointName }
  get fellBack(): AcpRpcError | undefined { return this.fellBackError }
  get alive(): boolean { return this.failure === undefined }
  /** Settles only when the underlying `agy` child process has actually closed. */
  get exited(): Promise<void> { return this.client.process.exited }
  /** True once `exited` has settled and the OS child process is confirmed gone. */
  get processExited(): boolean { return this.processExitedFlag }
  /** After `close()`: whether agy and every process under it are confirmed gone. */
  get exitedCleanly(): boolean { return this.cleanExit }
  /** `close()` was called. */
  get stopping(): boolean { return this.closing }
  get pid(): number | undefined { return this.client.process.child.pid }
  get active(): boolean { return this.turn !== undefined || this.staging !== undefined || this.manualCompact !== undefined }
  /** True while a step, turn, staging prompt, manual compaction, cancellation, parked MCP call, live agy built-in/daemon, or queued steer prevents idle retirement. */
  get busy(): boolean {
    return this.stepping
      || this.turn !== undefined
      || this.staging !== undefined
      || this.manualCompact !== undefined
      || this.cancelling !== undefined
      || this.parked.size > 0
      || this.builtins.size > 0
      || this.waiting.size > 0
  }
  /** `busy` for a reason other than a daemon, which no step waits for. */
  get midTurn(): boolean {
    return this.stepping || this.active || this.cancelling !== undefined || this.parked.size > 0 || this.waiting.size > 0
  }
  get lastMessageId(): string | undefined { return this.settledMessageId }
  /** Context tokens of the latest model request observed on this live session, if any. */
  get contextTokens(): number | undefined { return this.lastRequest?.context }
  /** Calls agy holds a receipt for, whose results have not reached it. */
  get receiptedCalls(): ReceiptedCall[] { return [...this.owed].map(([id, name]) => ({ id, name })) }
  /** Calls a Stop cut off, whose successes agy has not heard of. Complete as soon as the Stop begins, not only once it has settled. */
  get unheardCalls(): ReceiptedCall[] {
    const stopping = this.cancelling !== undefined && !this.yielding ? [...this.parked.values()].filter(call => call.dispatched) : []
    return [...new Map([...this.unheard, ...stopping.map(({ id, name }) => [id, name] as const)])].map(([id, name]) => ({ id, name }))
  }
  /** Between turns, with a receipted OpenCode tool still running. */
  get released(): boolean { return this.owed.size > 0 && this.turn === undefined && this.cancelling === undefined && this.alive }
  /** Calls whose results agy still waits for, by either way. */
  get outstanding(): ReadonlySet<string> { return new Set([...this.owed.keys(), ...this.unheard.keys(), ...[...this.parked.values()].filter(call => call.dispatched).map(call => call.id)]) }
  /** agy's daemons without a last update. A turn that ended says nothing about them. */
  get daemons(): string[] { return this.running.filter(isDaemon).map(call => call.id) }
  /** agy's own calls that have not ended, daemons included. */
  get running(): readonly BuiltinCall[] { return [...this.builtins.values()] }
  /** OpenCode's tools that run for agy now, whether agy still waits or holds a receipt. */
  get openCalls(): number { return this.owed.size + [...this.parked.values()].filter(call => call.dispatched).length }
  /** Whether `yieldTurn` would cut off nothing but agy's wait for OpenCode's tools. */
  get canYield(): boolean { return !this.stepping && (this.turn === undefined || this.cancelling !== undefined || this.openCalls > 0) }

  /** agy is working although no OpenCode step is open to show it. */
  get unattended() { return this.turn !== undefined && !this.stepping && this.cancelling === undefined }

  /** New input was admitted. An open step ends, because OpenCode only delivers input to a new step. */
  arrived(id: string) {
    this.waiting.add(id)
    this.wake()
  }

  /** OpenCode finished one of its tools. After the last one it ends the step. */
  toolEnded(id: string) {
    const call = this.parked.get(id)
    if (call === undefined || !call.dispatched || call.ended) return
    call.ended = true
    if (!this.toolsRunning) this.record(false)
  }

  /** The same, while OpenCode still waits to settle the tool. The step's last snapshot comes after its last tool, so
   * that one ends only after the file edits approved until now. */
  async toolEnding(id: string) {
    this.toolEnded(id)
    if (!this.toolsRunning) await this.editsEnded()
  }

  /** Bounded: every edit has its own limit. */
  private async editsEnded() {
    if (this.editing.size > 0) await new Promise<void>(resolve => { this.editsSettled.push(resolve) })
  }

  private editEnded(id: string) {
    clearTimeout(this.editing.get(id))
    if (!this.editing.delete(id) || this.editing.size > 0) return
    for (const settle of this.editsSettled.splice(0)) settle()
    this.wake()
  }

  /** OpenCode still runs tools of the last step, which keeps that step open. */
  private get toolsRunning(): boolean { return [...this.parked.values()].some(call => call.dispatched && !call.ended) }

  /** Settles once a stopped turn has ended and agy can change nothing more. */
  async stopSettled() {
    while (this.cancelling !== undefined) await this.cancelling
  }

  private record(recording: boolean) {
    this.recording = recording
    if (recording) for (const changed of this.recordingChanged.splice(0)) changed()
  }

  /** Execution stopped while no step was open, for example during a tool. An open step sees its own signal. */
  stopped() {
    if (this.manualCompact !== undefined) this.session.cancel()
    else if (!this.stepping) void this.cancel()
  }

  async *step({ fresh, tools, prefix, beforeSend, compact }: Step, signal: AbortSignal): AsyncGenerator<StreamEvent> {
    if (this.stepping || this.manualCompact !== undefined) throw new Error("Two steps of one chat overlap")
    if (this.closing) throw new Error("This chat's agy was stopped")
    this.stepping = true
    this.tools = tools
    this.lastStep = undefined
    const writer = new StepWriter(this.shown)
    const abort = () => { void this.cancel(); this.wake() }
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })

    let beforeSent = false
    const ensureBeforeSend = async () => {
      if (beforeSent || beforeSend === undefined) return
      beforeSent = true
      await beforeSend()
      this.check(signal)
    }

    const maxStepBytes = this.options.maxStepBytes ?? MAX_PROMPT_STEP_BYTES
    const maxStepAttachments = this.options.maxStepAttachments ?? MAX_ATTACHMENTS
    const maxStagedAttachments = this.options.maxStagedAttachments ?? MAX_STAGED_ATTACHMENTS
    const maxToolResultBytes = this.options.maxToolResultBytes ?? MAX_TOOL_RESULT_BYTES

    let outcome: StepOutcome["outcome"] = "interrupted"
    let sent = false
    let incompleteStaging = false
    let deferred = false

    const failPartial = (error: unknown): never => {
      incompleteStaging = true
      const problem = error instanceof Error ? error : new Error(String(error))
      this.fail(problem)
      throw problem
    }

    const stageParts = async (parts: readonly (readonly ContentBlock[])[]) => {
      const held = this.heldCompactions = [] as NonNullable<LeadChat["heldCompactions"]>
      let resent = false
      for (let index = 0; index < parts.length; index++) {
        this.check(signal)
        const partHasMedia = parts[index].some(block => block.type !== "text")
        const partTimeoutMs = this.options.stagingTimeoutMs ?? (partHasMedia ? STAGING_MEDIA_PART_TIMEOUT_MS : STAGING_PART_TIMEOUT_MS)
        this.meter.begin()
        const promptDone = this.session.prompt(resent && index === 0 ? withLead(RESENT_NOTE, parts[index]) : parts[index])
        const stop = new AbortController()
        const entry = this.staging = { done: promptDone.catch(() => {}), stop }
        const onAbort = () => { stop.abort(); this.session.cancel() }
        signal.addEventListener("abort", onAbort, { once: true })
        try {
          const timeoutSentinel = Symbol("staging-timeout")
          const result = await Promise.race([
            promptDone,
            delay(partTimeoutMs, timeoutSentinel, { ref: false, signal: stop.signal }).catch(() => timeoutSentinel),
          ])
          stop.abort()
          if (typeof result === "symbol") {
            this.session.cancel()
            throw new Error(signal.aborted
              ? "Stopped while loading earlier conversation into Antigravity"
              : `Timed out after ${partTimeoutMs} ms while loading part ${index + 1} of ${parts.length + 1} into Antigravity`)
          }
          if (signal.aborted) throw new Error("Stopped while loading earlier conversation into Antigravity")
          if (this.failure !== undefined) throw this.failure
          if (result.stopReason !== "end_turn") {
            throw new Error(`Antigravity stopped early while loading part ${index + 1} of ${parts.length + 1} (${result.stopReason})`)
          }
          // A summary now stands in for the parts sent so far, so the input starts over, once: there is room for it now.
          if (held.length > (resent ? 1 : 0)) {
            if (resent) throw new Error("Antigravity compacted this chat again while the input was loading for the second time, so it cannot take the input whole. Put large text in a file and refer to it")
            resent = true
            index = -1
          }
        } catch (error) {
          failPartial(error)
        } finally {
          signal.removeEventListener("abort", onAbort)
          if (this.staging === entry) this.staging = undefined
        }
      }
      if (signal.aborted || this.failure !== undefined || this.closing) {
        failPartial(this.failure ?? new Error("Stopped before final part of staged delivery could be sent"))
      }
    }

    interface PlannedBatch {
      readonly hasCatchUp: boolean
      readonly body: ReturnType<typeof renderBlocks>
      readonly plan: DeliveryPlan
    }

    const caps = promptCapabilities(this.client.initialized)
    const maxSingleAttachment = Math.min(MAX_ATTACHMENT, maxStepAttachments)
    const planBatch = (
      batchInputs: readonly LeadInput[],
      batchPrefix?: Step["prefix"],
      maxTotalAttachments = maxStagedAttachments,
    ): PlannedBatch => {
      const body = batchInputs.length > 0
        ? renderBlocks(batchInputs, caps, maxTotalAttachments, maxSingleAttachment)
        : { blocks: [{ type: "text" as const, text: "Continue from the checkpoint above." }], refused: [], rendered: new Map<string, ReadonlySet<number>>() }
      const plan = planDelivery({ prefix: batchPrefix?.text, bodyBlocks: body.blocks, maxStepBytes, maxStepAttachments })
      return { hasCatchUp: batchPrefix !== undefined, body, plan }
    }

    const checkSize = (payloadBytes: number, mediaTokens: number, hasCatchUp: boolean) => checkInputSize({
      systemPromptBytes: this.systemPromptBytes,
      payloadBytes,
      mediaTokens,
      contextLimit: this.options.contextLimit,
      hasCatchUp,
    })

    // Single unified idle delivery path: used for immediate idle turns, deferred turn-boundary turns,
    // receipt-fallback turns, and missed direct results.
    const deliverIdle = async function* (
      this: LeadChat,
      batch: PlannedBatch,
      onCommitted?: () => void,
    ): AsyncGenerator<StreamEvent, { readonly staged: boolean; readonly onCommitted?: () => void; readonly wasRejected: () => boolean }> {
      checkSize(batch.plan.totalTextBytes, batch.plan.estimatedMediaTokens, batch.hasCatchUp)
      await ensureBeforeSend()
      const staged = batch.plan.parts.length > 1
      if (staged) {
        yield* writer.note(`${writer.visible ? "\n\n" : ""}${stagingNote(batch.hasCatchUp)}`)
        await stageParts(batch.plan.parts.slice(0, -1))
      }
      let rejected = false
      this.startTurn(batch.plan.parts[batch.plan.parts.length - 1], staged ? () => {
        rejected = true
        incompleteStaging = true
      } : undefined)
      sent = true
      // For multi-part staged delivery, wait to commit inputs until the final part is accepted (not rejected);
      // a rejection of the final part must follow the crash rule without marking inputs handled.
      if (!staged) onCommitted?.()
      for (const line of batch.body.refused) yield* writer.note(`${line}\n\n`)
      return { staged, onCommitted, wasRejected: () => rejected }
    }.bind(this)

    type SteerResult = "acked" | "deadline-before-send" | "deadline-after-single" | "turn-ended-before-send" | "turn-ended-after-single"

    // Single unified active-turn steer path: never starts a new turn, enforces one absolute deadline across
    // all parts, and applies the crash rule (`incompleteStaging = true`) to any partially delivered multi-part sequence.
    const deliverSteer = async (
      batch: PlannedBatch,
      expectedTurn: NonNullable<LeadChat["turn"]>,
      deadlineMs: number,
      strictAck: boolean,
      waitForAck: boolean,
      onLastPartSubmitted?: () => void,
    ): Promise<SteerResult> => {
      const { parts } = batch.plan
      const multi = parts.length > 1
      if (strictAck && Date.now() >= deadlineMs) return "deadline-before-send"
      if (!this.session.accepting || this.turn !== expectedTurn) return "turn-ended-before-send"
      await ensureBeforeSend()
      if (strictAck && Date.now() >= deadlineMs) return "deadline-before-send"
      if (!this.session.accepting || this.turn !== expectedTurn) return "turn-ended-before-send"

      let sentParts = 0
      for (let index = 0; index < parts.length; index++) {
        if (signal.aborted || this.failure !== undefined || this.closing) {
          if (multi && sentParts > 0) failPartial(this.failure ?? new Error("Stopped during multi-part steer delivery"))
          this.check(signal)
        }
        if (!this.session.accepting || this.turn !== expectedTurn) {
          if (multi && sentParts > 0) failPartial(new Error("Active Antigravity turn ended mid-delivery of multi-part steer"))
          return "turn-ended-before-send"
        }
        if (Date.now() >= deadlineMs && (strictAck || multi)) {
          if (multi && sentParts > 0) failPartial(new Error("Timed out delivering multi-part tool output before Antigravity's MCP deadline"))
          return "deadline-before-send"
        }

        const read = this.session.answered
        const steerPromise = this.session.steer(parts[index])
        void steerPromise.catch(error => {
          if (!multi || sentParts === 0) this.fail(error)
        })
        sent = true
        sentParts++
        if (index === parts.length - 1) onLastPartSubmitted?.()

        if (!waitForAck && !multi) return "acked"

        const waitMs = Math.max(0, deadlineMs - Date.now())
        const waitStop = new AbortController()
        const onOuterAbort = () => waitStop.abort()
        if (signal.aborted) waitStop.abort()
        else signal.addEventListener("abort", onOuterAbort, { once: true })
        let race:
          | { kind: "acked" }
          | { kind: "turn-ended" }
          | { kind: "error"; error: unknown }
          | { kind: "timeout" }
          | { kind: "aborted" }
        try {
          race = await Promise.race([
            read.then(() => ({ kind: "acked" as const })),
            steerPromise.then(() => ({ kind: "turn-ended" as const }), error => ({ kind: "error" as const, error })),
            expectedTurn.done.then(() => ({ kind: "turn-ended" as const })),
            delay(waitMs, { kind: "timeout" as const }, { ref: false, signal: waitStop.signal }).catch(() => ({ kind: "aborted" as const })),
          ])
        } finally {
          waitStop.abort()
          signal.removeEventListener("abort", onOuterAbort)
        }
        if (race.kind === "error") {
          if (multi) failPartial(race.error)
          this.fail(race.error)
          throw race.error instanceof Error ? race.error : new Error(String(race.error))
        }
        if (signal.aborted || this.failure !== undefined || this.closing || race.kind === "aborted") {
          if (multi) failPartial(this.failure ?? new Error("Stopped during multi-part steer delivery"))
          this.check(signal)
        }
        if (race.kind === "turn-ended" || this.turn !== expectedTurn) {
          if (multi) failPartial(new Error("Active Antigravity turn ended during multi-part steer delivery"))
          return "turn-ended-after-single"
        }
        if (race.kind === "timeout") {
          if (multi) failPartial(new Error("Timed out delivering multi-part tool output before Antigravity's MCP deadline"))
          if (strictAck) return "deadline-after-single"
          console.warn("Gemini lead: a tool result was released before agy had read the message sent ahead of it")
          return "acked"
        }
      }
      return "acked"
    }

    let direct: { call: Parked; result: NativeResult }[] = []
    let compactSent = false
    try {
      // Preflight: collect, plan, and size EVERYTHING together BEFORE clearing timers, calling `beforeSend`,
      // accepting inputs, or releasing calls.
      const collected = await this.collect(fresh)
      direct = collected.direct
      const { late, unheard } = collected
      this.check(signal)
      const activeTurn = this.turn
      const starts = fresh.starts || late.length > 0 || prefix !== undefined
      const inputs = starts ? [...fresh.inputs, ...late] : []
      // Work that finished as its turn was stopped is still news, but no reason to start agy again. A checkpoint may hold it already.
      if (inputs.length > 0 || prefix !== undefined) inputs.push(...unheard.filter(({ id }) => prefix === undefined || !prefix.results.has(id)))

      // Tool-result images and oversized MCP tool results travel as ACP prompt messages ahead of the MCP pointer,
      // because agy offloads MCP images and truncates MCP tool outputs above 10,240 bytes.
      const directAcpCalls: { callId: string; input: LeadInput; hasMedia: boolean; hasLargeText: boolean }[] = []
      const routedTextCalls = new Set<string>()
      if (activeTurn !== undefined) {
        for (const { call, result } of direct) {
          if (call.dropped) continue
          const hasMedia = result.media !== undefined && result.media.some(item => mediaSupported(item, caps))
          const hasLargeText = utf8Bytes(result.text) > maxToolResultBytes
          if (!hasMedia && !hasLargeText) continue
          const input = hasLargeText
            ? toolTextInput(call.id, call.name, result, hasMedia)
            : mediaInput(call.id, call.name, result.media!)
          directAcpCalls.push({ callId: call.id, input, hasMedia, hasLargeText })
          if (hasLargeText) routedTextCalls.add(call.id)
        }
      }

      const directAcpInputs = directAcpCalls.map(item => item.input)
      const hasMainInputs = inputs.length > 0 || prefix !== undefined
      const deferredIds = new Set<string>()

      let steerBatch: PlannedBatch | undefined
      let steerIncludesMain = false
      let deferredBatch: PlannedBatch | undefined
      let deferredInputs: LeadInput[] = []
      let deferredPrefix: Step["prefix"] | undefined
      const deferredOwedIds: string[] = []
      let pendingIdle: { batch: PlannedBatch; onCommit?: () => void } | undefined

      try {
        if (this.session.accepting && activeTurn !== undefined) {
          if (hasMainInputs) {
            const combined = planBatch([...inputs, ...directAcpInputs], prefix)
            if (combined.plan.parts.length === 1) {
              checkSize(combined.plan.totalTextBytes, combined.plan.estimatedMediaTokens, combined.hasCatchUp)
              steerBatch = combined
              steerIncludesMain = true
            } else {
              // Oversized steer: never split a user/notice steer mid-turn; hold it whole for the next turn boundary.
              // Plan tool output first so immediate tool media and deferred user media share one `maxStagedAttachments`
              // ceiling, and size both TOGETHER so they cannot collectively overflow the context window.
              const tool = directAcpInputs.length > 0 ? planBatch(directAcpInputs) : undefined
              const remainingMediaBudget = Math.max(0, maxStagedAttachments - (tool?.plan.totalMediaBytes ?? 0))
              const main = planBatch(inputs, prefix, remainingMediaBudget)
              checkSize(
                main.plan.totalTextBytes + (tool?.plan.totalTextBytes ?? 0),
                main.plan.estimatedMediaTokens + (tool?.plan.estimatedMediaTokens ?? 0),
                main.hasCatchUp,
              )
              deferredBatch = main
              deferredInputs = [...inputs]
              deferredPrefix = prefix
              for (const item of inputs) deferredIds.add(item.id)
              deferred = true
              steerBatch = tool
            }
          } else if (directAcpInputs.length > 0) {
            const tool = planBatch(directAcpInputs)
            checkSize(tool.plan.totalTextBytes, tool.plan.estimatedMediaTokens, false)
            steerBatch = tool
          }
        } else if (hasMainInputs) {
          const main = planBatch(inputs, prefix)
          checkSize(main.plan.totalTextBytes, main.plan.estimatedMediaTokens, main.hasCatchUp)
          pendingIdle = { batch: main }
        }
      } catch (error) {
        // Cancel the active turn first so every dispatched parked call is recorded in `this.unheard` before settling MCP,
        // preserving completed side effects across preflight refusals.
        for (const { call } of direct) clearTimeout(call.timer)
        if (this.turn !== undefined || this.parked.size > 0) await this.cancel()
        throw error
      }

      // Preflight succeeded: disarm receipt timers and mark `direct` calls collected BEFORE yielding `stepStart`,
      // so a receipt timer cannot fire during the pre-step snapshot pause and strand a completed result in `owed`.
      for (const { call } of direct) {
        clearTimeout(call.timer)
        call.collected = call.ended = true // The event that says so can come after the next step has begun.
      }

      // OpenCode takes the step's first snapshot while it waits for the first event, and asks for the second only once it
      // has it. A file agy changed before then would count as unchanged when the user takes the message back.
      yield StreamEvent.stepStart({ index: 0 })
      this.check(signal)
      this.record(true)

      let accepted = false
      const commitMainInputs = () => {
        for (const { id } of late) {
          this.owed.delete(id) // Not before: a Stop until now leaves them due.
          this.deliveredMedia.delete(id)
          this.deliveredText.delete(id)
        }
        if (starts) {
          for (const id of this.unheard.keys()) {
            this.deliveredMedia.delete(id)
            this.deliveredText.delete(id)
          }
          this.unheard.clear()
          fresh.accept("sent")
          accepted = true
        }
        deferred = false
      }
      if (pendingIdle !== undefined) pendingIdle.onCommit = commitMainInputs

      // Active-turn phase: always enter when `activeTurn` existed at preflight with steers or direct calls,
      // even if `activeTurn` ended while `stepStart` was yielded — so planned steers and direct results are never dropped.
      if (activeTurn !== undefined && (steerBatch !== undefined || direct.length > 0)) {
        const multiPartMediaSteer = steerBatch !== undefined && steerBatch.plan.parts.length > 1 && steerBatch.plan.totalMediaBytes > 0
        const steerLimit = this.options.steerReadMs !== undefined
          ? this.options.steerReadMs
          : multiPartMediaSteer ? STAGING_PART_TIMEOUT_MS : STEER_READ_MS
        const minCallDeadline = direct.length > 0 ? Math.min(...direct.map(({ call }) => call.deadline)) : Number.POSITIVE_INFINITY
        const steerDeadline = Math.min(Date.now() + steerLimit, minCallDeadline)
        const strictAck = directAcpCalls.length > 0

        let steerResult: SteerResult = "acked"
        if (steerBatch !== undefined) {
          steerResult = await deliverSteer(steerBatch, activeTurn, steerDeadline, strictAck, direct.length > 0, () => {
            // Record rendered media as submitted once the final part is on the wire (any earlier failure in a
            // multi-part steer triggers `failPartial` and retires the process) so a Stop before MCP release
            // does not resend already-transmitted media on an unheard follow-up.
            for (const { callId, input, hasMedia } of directAcpCalls) {
              if (hasMedia) this.recordDeliveredMedia(callId, steerBatch!.body.rendered.get(input.id))
            }
          })
        }

        // After any other message, so that agy compacts with it, and before the tool result that lets the turn go on.
        if (compact !== undefined && steerResult === "acked") {
          const blocks: ContentBlock[] = [{ type: "text", text: compactCommand(compact.focus) }]
          const batch: PlannedBatch = {
            hasCatchUp: false,
            body: { blocks, refused: [], rendered: new Map() },
            plan: { parts: [blocks], totalTextBytes: utf8Bytes(compactCommand(compact.focus)), totalMediaBytes: 0, estimatedMediaTokens: 0 },
          }
          await deliverSteer(batch, activeTurn, steerDeadline, false, direct.length > 0, () => {
            compactSent = true
            this.pendingCompact = { request: compact }
          })
        }

        if (steerResult === "deadline-before-send" || steerResult === "deadline-after-single") {
          // Routed tool output could not be acknowledged before the MCP deadline: fall back cleanly to receipts rather
          // than releasing a pointer claiming delivery, then deliver all results + pending inputs once idle.
          for (const { callId } of directAcpCalls) this.deliveredMedia.delete(callId)
          for (const { call } of direct) call.collected = false
          await this.yieldTurn()
          this.check(signal)
          // `yieldTurn()` may have saved `status: "idle"` via `options.released`; re-arm `beforeSend` so the upcoming
          // idle delivery persists `status: "running"` before any staged parts are sent.
          beforeSent = false
          const fallbackInputs: LeadInput[] = []
          for (const { call, result } of direct) {
            fallbackInputs.push(lateInput(call.id, call.name, this.undeliveredOutcome(call.id, result)))
          }
          const includeMain = hasMainInputs && !accepted
          if (includeMain) fallbackInputs.push(...inputs)
          const directIds = direct.map(({ call }) => call.id)
          deferredBatch = undefined
          pendingIdle = {
            batch: planBatch(fallbackInputs, includeMain ? prefix : undefined),
            onCommit: () => {
              for (const id of directIds) {
                this.owed.delete(id)
                this.deliveredMedia.delete(id)
                this.deliveredText.delete(id)
              }
              if (includeMain) commitMainInputs()
            },
          }
        } else {
          if (steerBatch !== undefined && steerResult === "acked") {
            if (steerIncludesMain) commitMainInputs()
            for (const { callId, input, hasMedia, hasLargeText } of directAcpCalls) {
              if (hasMedia) this.recordDeliveredMedia(callId, steerBatch.body.rendered.get(input.id))
              if (hasLargeText) this.deliveredText.add(callId)
            }
            for (const line of steerBatch.body.refused) yield* writer.note(`${line}\n\n`)
          } else if (steerResult === "turn-ended-after-single" && steerIncludesMain && !strictAck) {
            commitMainInputs()
          }

          const missed = this.release(direct, activeTurn, caps, routedTextCalls)
          const unsentMainOnTurnEnd = (steerResult === "turn-ended-before-send" || (steerResult === "turn-ended-after-single" && strictAck))
            && hasMainInputs && !accepted && deferredBatch === undefined

          if (missed.length > 0 || unsentMainOnTurnEnd) {
            const deliveredSteerMediaBytes = (steerResult === "acked" || (steerResult === "turn-ended-after-single" && steerIncludesMain && !strictAck))
              ? (steerBatch?.plan.totalMediaBytes ?? 0)
              : 0
            const remainingAfterSteer = Math.max(0, maxStagedAttachments - deliveredSteerMediaBytes)
            if (this.session.accepting && this.turn === activeTurn) {
              // Rare case: a single call's HTTP stream dropped while the turn continues.
              const missedBatch = planBatch(missed, undefined, remainingAfterSteer)
              if (missedBatch.plan.parts.length === 1 && deferredBatch === undefined) {
                checkSize(missedBatch.plan.totalTextBytes, missedBatch.plan.estimatedMediaTokens, false)
                const missedSteer = await deliverSteer(missedBatch, activeTurn, Date.now() + steerLimit, false, false)
                if (missedSteer === "acked") {
                  for (const line of missedBatch.body.refused) yield* writer.note(`${line}\n\n`)
                } else {
                  pendingIdle = { batch: missedBatch }
                }
              } else {
                // Multi-part missed result or already deferring: hold for turn boundary and track in `owed` so it survives tool calls.
                for (const item of missed) {
                  if (item.receipt !== undefined) {
                    this.owed.set(item.receipt, item.from ?? "tool")
                    deferredOwedIds.push(item.receipt)
                  }
                }
                deferredInputs = [...deferredInputs, ...missed]
                deferredBatch = planBatch(deferredInputs, deferredPrefix, remainingAfterSteer)
              }
            } else {
              // Active turn already ended: deliver missed results together with any deferred or unsent main inputs via one idle batch.
              const idleInputs = [...missed]
              const includeMain = hasMainInputs && !accepted && (deferredBatch !== undefined || unsentMainOnTurnEnd)
              if (includeMain) idleInputs.push(...inputs)
              deferredBatch = undefined
              pendingIdle = {
                batch: planBatch(idleInputs, includeMain ? prefix : undefined, remainingAfterSteer),
                onCommit: includeMain ? commitMainInputs : undefined,
              }
            }
          }
        }
      }

      this.check(signal)

      // Invariant: any planned main input that was neither delivered as a steer nor explicitly deferred must go out via idle delivery.
      if (hasMainInputs && !accepted && deferredBatch === undefined && pendingIdle === undefined) {
        pendingIdle = { batch: planBatch(inputs, prefix), onCommit: commitMainInputs }
      }

      if (deferredBatch !== undefined && pendingIdle === undefined) {
        const announceIds = [...deferredIds]
        const newlyDeferred = this.turn === activeTurn && (announceIds.length === 0 ? true : announceIds.some(id => !this.announcedDeferred.has(id)))
        if (newlyDeferred) {
          for (const id of announceIds) this.announcedDeferred.add(id)
          yield* writer.note(DEFERRED_STEER_NOTE)
        }
        // Do NOT store in step `outcome`: if staging throws, `outcome` must stay `"interrupted"`.
        const activeOutcome = yield* this.follow(writer, signal, false)
        if (activeOutcome === "parked") {
          if (!accepted) fresh.accept("following", deferredIds)
          outcome = "parked"
          return
        }
        // Active turn finished cleanly; agy is now idle. Hand off to the unified idle delivery path.
        for (const id of announceIds) this.announcedDeferred.delete(id)
        pendingIdle = {
          batch: deferredBatch,
          onCommit: () => {
            for (const id of deferredOwedIds) this.owed.delete(id)
            if (!accepted) commitMainInputs()
            else deferred = false
          },
        }
      }

      if (pendingIdle !== undefined) {
        const delivery = yield* deliverIdle(pendingIdle.batch, pendingIdle.onCommit)
        try {
          outcome = yield* this.follow(writer, signal, true)
        } catch (error) {
          if (delivery.staged) {
            if (delivery.wasRejected() || (signal.aborted && this.turnMessageId === undefined)) {
              incompleteStaging = true
            } else {
              delivery.onCommitted?.()
            }
          }
          throw error
        }
        if (delivery.staged && !delivery.wasRejected()) {
          delivery.onCommitted?.()
        }
        return
      }

      if (this.turn === undefined && !this.queue.some(event => event.type === "end")) {
        // Only reports the lead need not act on. Ending here without agy leaves nothing stranded.
        for (const event of this.queue.splice(0)) yield* this.show(writer, event)
        if (!accepted) fresh.accept("quiet")
        yield* writer.note(QUIET_TEXT)
        yield* writer.finish("stop", "quiet", this.meter.take())
        outcome = "quiet"
        return
      }
      if (!accepted) fresh.accept("following")
      outcome = yield* this.follow(writer, signal, true)
    } finally {
      signal.removeEventListener("abort", abort)
      // If the step exited abnormally after disarming direct timers (e.g. consumer closed after `stepStart`),
      // cancel so no parked call hangs timerless and completed results survive as unheard.
      if (direct.some(({ call }) => this.parked.get(call.id) === call && call.collected)) {
        void this.cancel()
      }
      this.lastStep = {
        outcome: signal.aborted ? "interrupted" : outcome,
        emitted: writer.emitted,
        messageId: !signal.aborted && outcome === "idle" ? this.turnMessageId : undefined,
        receipted: this.receiptedCalls,
        unheard: this.unheardCalls,
        sent,
        ...(incompleteStaging ? { incompleteStaging: true } : {}),
        ...(deferred ? { deferred: true } : {}),
      }
      this.stepping = false
      if (compact !== undefined && !compactSent) this.options.onCompactionFailed?.("/compact could not be sent into the turn")
      const held = this.heldCompactions
      this.heldCompactions = undefined
      if (held !== undefined && !incompleteStaging) for (const event of held) this.options.onCompacted?.(event)
      if (signal.aborted || !this.toolsRunning) this.record(false)
    }
  }

  /** A step may go on only while its chat is running and nobody has stopped it. */
  private check(signal: AbortSignal) {
    signal.throwIfAborted()
    if (this.failure !== undefined) throw this.failure
    if (this.closing) throw new Error("This chat's agy was stopped")
  }

  private *show(writer: StepWriter, event: Event): Generator<StreamEvent> {
    if (event.type === "text" || event.type === "reasoning") yield* writer.write(event.type, event.text)
    if (event.type === "builtin") yield* writer.builtin(event.call)
  }

  private async *follow(writer: StepWriter, signal: AbortSignal, finishOnEnd = true): AsyncGenerator<StreamEvent, "idle" | "parked"> {
    for (;;) {
      // Looked up each time round: input may have been admitted before this step or its turn began.
      // A file edit under way ends first, or OpenCode's snapshots of the two steps could both miss it. Further ones wait.
      const steered = this.waiting.size > 0 && this.turn !== undefined && this.cancelling === undefined
      this.record(!steered)
      if (steered && this.editing.size === 0) {
        // OpenCode 2.7.0 treats an empty `tool-calls` finish (no text and no tools) as an empty response
        // and loops continuations instead of promoting the waiting inbox input into the next step.
        if (!writer.visible) yield* writer.note(NEW_INPUT_TEXT)
        yield* writer.finish("tool-calls", "new input", this.meter.take())
        return "parked"
      }
      const event = this.queue.shift()
      if (event === undefined) {
        if (this.failure !== undefined) throw this.failure
        if (this.closing) return "parked"
        await new Promise<void>(resolve => {
          this.wake = resolve
          if (signal.aborted || this.closing) resolve()
        })
        signal.throwIfAborted()
        continue
      }
      yield* this.show(writer, event)
      if (event.type === "native") {
        await this.gather()
        yield* writer.close()
        let dispatched = false
        for (const call of [...this.parked.values()].filter(item => !item.dispatched)) {
          if (this.closing) return "parked"
          this.check(signal)
          // agy can give up on a call, or stop, at any moment until OpenCode is told to run it.
          if (this.parked.get(call.id) !== call || this.cancelling !== undefined) continue
          if (this.held) {
            this.parked.delete(call.id)
            call.settle(HELD)
            continue
          }
          call.dispatched = dispatched = true
          this.record(true) // A call before it may have ended already.
          yield* writer.native(call)
        }
        if (!dispatched) continue
        // `toolEnding` never comes for a call OpenCode refuses to run, and a Stop reaches agy sooner through an open step.
        await this.editsEnded()
        signal.throwIfAborted()
        yield* writer.finish("tool-calls", "tool_calls", this.meter.take())
        return "parked"
      }
      if (event.type === "end") {
        if (event.stopReason !== "end_turn") yield* writer.note(`[Antigravity stopped early: ${event.stopReason}]`)
        if (finishOnEnd) {
          if (!writer.visible) yield* writer.note("[Antigravity finished without a reply]")
          yield* writer.finish("stop", event.stopReason, this.meter.take())
        } else {
          yield* writer.close()
        }
        return "idle"
      }
    }
  }

  private async gather() {
    const end = Date.now() + GATHER_LIMIT_MS
    let known: number
    do {
      known = this.parked.size
      await delay(GATHER_MS)
    } while (Date.now() < end && (this.parked.size > known || this.announced.size > this.parked.size))
  }

  /** Matches this step's tool results to the calls agy made. Does not clear timers or mark `collected` until preflight passes. */
  private async collect({ results }: Fresh) {
    const direct: { call: Parked; result: NativeResult }[] = []
    const late: LeadInput[] = []
    const dispatched = [...this.parked.values()].filter(call => call.dispatched)
    // OpenCode was stopped while its tools ran. agy must not go on as if they had simply failed.
    if (dispatched.some(({ id }) => { const result = results.get(id); return result === undefined || result.aborted })) {
      for (const call of dispatched) clearTimeout(call.timer)
      void this.cancel()
    }
    while (this.cancelling !== undefined) await this.cancelling
    for (const call of dispatched) {
      const result = results.get(call.id)
      if (result === undefined || result.aborted || this.parked.get(call.id) !== call) continue
      direct.push({ call, result })
    }
    const unheard = [...this.unheard].flatMap(([id, name]) => {
      const result = results.get(id)
      // A failure is most likely the Stop's own.
      return result === undefined || result.isError ? [] : [resultInput(id, name, this.undeliveredOutcome(id, result))]
    })
    for (const [id, name] of [...this.owed]) {
      const result = results.get(id)
      if (result === undefined) continue
      // agy holds a receipt that promises an outcome, so it learns of this one too.
      late.push(lateInput(id, name, result.aborted ? { isError: true, text: `${name} was stopped before it finished.` } : this.undeliveredOutcome(id, result)))
    }
    return { direct, late, unheard }
  }

  private recordDeliveredMedia(callId: string, indices: ReadonlySet<number> | undefined) {
    if (indices === undefined || indices.size === 0) return
    let set = this.deliveredMedia.get(callId)
    if (set === undefined) {
      set = new Set<number>()
      this.deliveredMedia.set(callId, set)
    }
    for (const index of indices) set.add(index)
  }

  /** Strips images and oversized text already submitted over ACP for this call, keeping any that were not yet delivered. */
  private undeliveredOutcome(id: string, result: ToolOutcome): ToolOutcome {
    const textSent = this.deliveredText.has(id)
    const text = textSent ? `[Full output for ${id} was already delivered in an earlier prompt message.]` : result.text
    if (result.media === undefined || result.media.length === 0) return { text, isError: result.isError }
    const delivered = this.deliveredMedia.get(id)
    if (delivered === undefined || delivered.size === 0) return { text, isError: result.isError, media: result.media }
    const remaining = result.media.filter((_, index) => !delivered.has(index))
    return remaining.length === 0 ? { text, isError: result.isError } : { text, isError: result.isError, media: remaining }
  }

  /** Answers the calls whose results are here. Returns, as input, those agy stopped listening for in the meantime. */
  private release(
    direct: readonly { call: Parked; result: NativeResult }[],
    activeTurn: LeadChat["turn"],
    caps: PromptCapabilities,
    routedTextCalls: ReadonlySet<string>,
  ): LeadInput[] {
    const missed: LeadInput[] = []
    for (const { call, result } of direct) {
      const deliveredMedia = this.deliveredMedia.get(call.id)
      const routedText = routedTextCalls.has(call.id) && this.deliveredText.has(call.id)
      this.parked.delete(call.id)
      if (call.dropped || this.turn === undefined || this.turn !== activeTurn) {
        missed.push(resultInput(call.id, call.name, this.undeliveredOutcome(call.id, result)))
      }
      call.settle(formatMcpResult(call.id, call.name, result, deliveredMedia, routedText, caps))
      this.deliveredMedia.delete(call.id)
      this.deliveredText.delete(call.id)
    }
    return missed
  }

  /** The user's own `/compact` between turns. agy may not use OpenCode's tools during it. */
  async compactNow(focus: string): Promise<HarnessCompactionResult & { readonly messageId?: string }> {
    if (this.stepping || this.active || this.cancelling !== undefined) throw new CompactionError("This chat is still working", "the chat was still working")
    if (this.failure !== undefined) throw this.failure
    const held = this.held
    const tracker: NonNullable<LeadChat["manualCompact"]> = this.manualCompact = {}
    this.held = true
    try {
      this.meter.begin()
      const result = await this.session.prompt([{ type: "text", text: compactCommand(focus) }])
      if (this.failure !== undefined) throw this.failure
      if (result.stopReason !== "end_turn") throw new CompactionError(`Antigravity stopped early (${result.stopReason})`, "Antigravity stopped early")
      const { before, after, messageId } = tracker
      if (before === undefined || after === undefined) throw new CompactionError("Antigravity ended its turn without a sign of having compacted", `Antigravity ended its turn without a sign of having compacted (${lastSeen(before)})`)
      if (messageId !== undefined) this.settledMessageId = messageId
      return { tokensBefore: before.context, tokensAfter: after.context, ...(messageId === undefined ? {} : { messageId }) }
    } finally {
      this.meter.take()
      this.manualCompact = undefined
      this.held = held
      this.notifyStateChanged()
    }
  }

  private settlePendingCompact() {
    const pending = this.pendingCompact
    if (pending === undefined) return
    this.pendingCompact = undefined
    this.options.onCompactionFailed?.(`the turn ended without a sign of it (${lastSeen(pending.before)})`)
  }

  /** agy's updates do not mention a compaction. A requested one shows as a request that summarizes, then one with a new history. */
  private observeUsage(previous: UsageSample | undefined, sample: UsageSample) {
    if (this.manualCompact !== undefined) {
      if (this.manualCompact.after !== undefined) return
      if (compactedOnRequest(this.manualCompact, sample)) this.manualCompact.after = sample
      else watchRequest(this.manualCompact, sample)
      return
    }
    const pending = this.pendingCompact
    if (pending !== undefined && !compactedOnRequest(pending, sample)) {
      watchRequest(pending, sample)
      return
    }
    const before = pending === undefined ? previous : pending.before
    // Unrequested, so it has to look like one: from near agy's own point, most of the context gone, and with it the prompt cache.
    if (before === undefined || pending === undefined
      && (before.used < (this.options.contextLimit ?? ANTIGRAVITY_WINDOW) * AUTO_COMPACT_SHARE || sample.used > before.used * 0.75
        || sample.cached !== undefined && sample.cached > before.used * 0.1)) return
    this.pendingCompact = undefined
    const event: Omit<HarnessCompactionEvent, "sessionID" | "afterID"> = {
      by: pending === undefined ? "auto" : pending.request.by,
      covers: pending === undefined ? "everything until then, without a focus from the agent" : pending.request.covers,
      tokensBefore: before.context,
      tokensAfter: sample.context,
      at: Date.now(),
    }
    if (this.heldCompactions !== undefined) this.heldCompactions.push(event)
    else this.options.onCompacted?.(event)
  }

  /** Starts a new idle turn. Active-turn steers go through `deliverSteer()` and never start a new turn. */
  private startTurn(content: PromptContent, onRejected?: (error: unknown) => void): void {
    // The previous turn ended while OpenCode ran a tool. What it said is still due; its end is not.
    this.queue = this.queue.filter(event => event.type !== "end")
    this.turnMessageId = undefined
    this.meter.begin()
    const done = this.session.prompt(content)
    const turn = this.turn = { done: done.catch(() => {}), stop: new AbortController() }
    void done.then(({ stopReason }) => {
      if (this.turn !== turn) return
      this.turn = undefined
      turn.stop.abort() // agy no longer waits for an answer it asked for in this turn.
      this.forgetTurn()
      this.settlePendingCompact()
      if (this.cancelling === undefined) {
        this.answerParked() // agy ended its turn without waiting for these.
        if (this.turnMessageId !== undefined) this.settledMessageId = this.turnMessageId
        this.push({ type: "end", stopReason })
      }
      this.notifyStateChanged()
    }, error => {
      this.settlePendingCompact()
      onRejected?.(error)
      this.fail(error)
    })
  }

  /** What ends with a turn. A daemon does not: agy says when it does, or stops it with the process. */
  private forgetTurn() {
    for (const id of [...this.editing.keys()]) this.editEnded(id)
    this.announced.clear()
    for (const [id, call] of this.builtins) if (!isDaemon(call)) {
      this.builtins.delete(id)
      this.shown.delete(id)
    }
  }

  /** Stops the running turn and forgets what was in progress. The session stays usable. */
  private cancel(): Promise<void> {
    if (this.cancelling !== undefined && !this.yielding) return this.cancelling
    const before = this.cancelling
    this.yielding = false
    return this.occupy(before === undefined ? this.settle() : before.then(() => this.settle()))
  }

  /** Nothing else may start or end a turn until this is done. */
  private occupy(work: Promise<void>): Promise<void> {
    const cancelling = this.cancelling = work.finally(() => {
      if (this.cancelling !== cancelling) return
      this.cancelling = undefined
      this.yielding = false
      this.notifyStateChanged()
    })
    return cancelling
  }

  private async settle() {
    await this.endTurn()
    // Only now: an answer to a held call while agy still runs would start another model request.
    for (const call of this.parked.values()) {
      if (call.dispatched) this.unheard.set(call.id, call.name)
      call.settle(CANCELLED)
    }
    this.parked.clear()
    this.meter.take() // The stopped step reports no usage, and the next one did not cause it.
    this.settlePendingCompact()
    this.forgetTurn()
    // A stopped daemon was shown as still running, so its end is still worth showing.
    this.queue = this.queue.filter(event => event.type === "builtin" && isDaemon(event.call))
  }

  private async endTurn() {
    const active = this.turn ?? this.staging
    if (active === undefined || this.failure !== undefined) return
    active.stop.abort()
    this.session.cancel()
    const late = Symbol()
    if (await Promise.race([active.done, delay(CANCEL_MS, late, { ref: false })]) === late) this.fail(new Error("agy did not stop when asked"))
  }

  /** An OpenCode tool outlasted what agy can wait for. agy gets a receipt and its turn ends, because OpenCode shows
   * nothing and delivers nothing until the tool is done: whatever agy did meanwhile, nobody could see or stop. */
  private handOver() {
    if (this.turn === undefined || this.cancelling !== undefined) return
    const announced = [...this.announced]
    const answered = this.answerParked()
    const delivered = Promise.all(answered)
    // agy may have announced calls it has not made yet. Those never end, so only as many as were answered are waited for.
    const heard = () => announced.filter(id => !this.announced.has(id)).length >= Math.min(answered.length, announced.length)
    this.yielding = true
    void this.occupy((async () => {
      const end = Date.now() + RECEIPT_READ_MS
      await Promise.race([delivered, delay(RECEIPT_READ_MS, undefined, { ref: false })])
      // agy reports a call as ended when it has its answer.
      while (this.yielding && this.turn !== undefined && !heard() && Date.now() < end) await delay(5)
      await this.endTurn()
      if (this.failure === undefined && !this.closing) this.options.released?.(this)
    })())
  }

  /** Ends agy's turn as a slow tool would, with receipts for the calls OpenCode still runs. Their results start a later turn. */
  async yieldTurn() {
    this.handOver()
    while (this.cancelling !== undefined) await this.cancelling
  }

  /** Answers every open call without a result: a receipt for those OpenCode runs, a refusal for those it never got. */
  private answerParked(): Promise<void>[] {
    const answered = [...this.parked.values()].filter(call => !call.collected)
    for (const call of answered) {
      this.parked.delete(call.id)
      if (call.dispatched) this.owed.set(call.id, call.name)
      call.settle(call.dispatched ? receipt(call) : NOT_RUN)
    }
    return answered.map(call => call.delivered)
  }

  private call(name: string, input: Params, signal: AbortSignal, delivered: Promise<void>): Promise<Resolution> {
    if (this.staging !== undefined) return Promise.resolve(STAGING_BLOCKED_TOOL)
    if (this.yielding) return Promise.resolve(NOT_RUN)
    if (this.turn === undefined || this.cancelling !== undefined) return Promise.resolve(CANCELLED)
    const tool = this.tools.find(item => item.name === name)
    if (tool === undefined) return Promise.resolve({ text: `OpenCode does not offer ${name} right now.`, isError: true })
    if (this.held) return Promise.resolve(HELD)
    return new Promise(resolve => {
      const call: Parked = { id: `call_${randomUUID()}`, name, input: ownArguments(tool, input), dispatched: false, ended: false, collected: false, dropped: false, deadline: Date.now() + this.options.receiptMs, delivered, settle: result => { clearTimeout(call.timer); resolve(result) } }
      call.timer = setTimeout(() => {
        if (call.dispatched) return this.handOver()
        this.parked.delete(call.id)
        call.settle(NOT_RUN)
      }, this.options.receiptMs)
      signal.addEventListener("abort", () => {
        if (this.parked.get(call.id) !== call) return
        clearTimeout(call.timer)
        call.dropped = true
        if (!call.dispatched) this.parked.delete(call.id)
        else if (!call.collected) this.handOver() // The tool runs on, and its result still matters.
      }, { once: true })
      this.parked.set(call.id, call)
      this.push({ type: "native" })
    })
  }

  private permission(request: PermissionRequest): boolean | Promise<boolean> {
    if (this.turn === undefined || this.cancelling !== undefined) return false
    // OpenCode checks its own tools when they run; bind approval strictly to this chat's listening endpoint and offered tools.
    const foreign = this.recordMcp(String(request.toolCall.toolCallId), request.toolCall)?.foreign === true
    if (!foreign && this.isOwn(request.toolCall)) return true
    if (this.held) return false
    if (this.options.launch.openCodeToolsOnly) {
      const action = nativePermission(request)?.action
      if (action !== "question" && action !== "antigravity_update_steps") return false
    }
    return this.approveOwn(request, this.turn.stop.signal)
  }

  /** An approval that comes between two steps waits for the next one, whose snapshots will show what agy changes. */
  private async approveOwn(request: PermissionRequest, stop: AbortSignal): Promise<boolean> {
    if (!await this.options.approve(request, stop)) return false
    while (!this.recording && !stop.aborted) {
      await new Promise<void>(resolve => {
        this.recordingChanged.push(resolve)
        stop.addEventListener("abort", () => resolve(), { once: true })
      })
    }
    if (stop.aborted || this.held) return false
    if (nativePermission(request)?.action === "edit") this.editBegan(String(request.toolCall.toolCallId))
    return true
  }

  private editBegan(id: string) {
    clearTimeout(this.editing.get(id))
    this.editing.set(id, setTimeout(() => {
      console.warn("Gemini lead: agy did not report the end of a file edit; if it still lands, taking back the message may not restore that file")
      this.editEnded(id)
    }, this.options.editMs === undefined ? EDIT_MS : this.options.editMs).unref())
  }

  private async elicit(ask: NonNullable<ChatOptions["elicit"]>, request: Elicitation): Promise<ElicitationAnswer> {
    if (this.turn === undefined || this.cancelling !== undefined || this.held) return { action: "cancel" }
    return ask(request, this.turn.stop.signal)
  }

  /** Whether OpenCode's current request offers this tool to the chat's agent. */
  offers(name: string): boolean {
    return this.tools.some(tool => tool.name === name)
  }

  /** Whether this frame alone names this chat's endpoint and an offered tool. Foreign evidence from the call's other frames
   * is `recordMcp`'s to find. */
  private isOwn(call: Params): boolean {
    return isOwnMcpCall(call, this.server.endpointName, tool => this.offers(tool))
  }

  /** Records advertised slash commands for a session and ends the chat on malformed lists, an initial set that does
   * not equal `EXPECTED_LEAD_SLASH_COMMANDS`, or any later slash-command drift (expansion, contraction or clearing). */
  private noteSlashCommands(sessionId: string, { availableCommands: list }: Params) {
    const names = Array.isArray(list) ? list.map(slashCommandName) : [undefined]
    if (names.includes(undefined)) {
      const error = new Error("agy sent a malformed command list; slash-command surface check could not complete")
      this.fallbackError ??= error
      this.fail(error)
      this.slashCommandsChanged()
      return
    }
    const established = this.slashCommands.get(sessionId)
    if (names.length === 0) {
      // Before any non-empty list arrives, an empty list shows nothing yet. Clearing an established list is drift.
      if (established !== undefined) {
        const diff = slashCommandDiff(new Set(), established)
        if (diff !== undefined) {
          const drift = new Error(`agy's session slash-command list drifted (${diff})`)
          this.fallbackError ??= drift
          this.fail(drift)
        }
      }
      this.slashCommandsChanged()
      return
    }
    const set = new Set(names as string[])
    if (established !== undefined) {
      const diff = slashCommandDiff(set, established)
      if (diff !== undefined) {
        const drift = new Error(`agy's session slash-command list drifted (${diff})`)
        this.fallbackError ??= drift
        this.fail(drift)
        this.slashCommandsChanged()
        return
      }
    } else {
      const diff = slashCommandDiff(set, EXPECTED_LEAD_SLASH_COMMANDS)
      if (diff !== undefined) {
        const error = new Error(
          `agy advertised an unexpected slash-command set (${diff}); possible silent --agent fallback or agy update — revalidate EXPECTED_LEAD_SLASH_COMMANDS in packages/gemini-lead/lead-agent.ts for this agy version`,
        )
        this.fallbackError ??= error
        this.fail(error)
        this.slashCommandsChanged()
        return
      }
      this.slashCommands.set(sessionId, set)
    }
    this.slashCommandsChanged()
  }

  private update(sessionId: string, update: Params) {
    const kind = update.sessionUpdate
    if (kind === "available_commands_update") {
      if (this.restrictAgent) this.noteSlashCommands(sessionId, update)
      return
    }
    if (kind === "usage_update") {
      const record = this.usageBySession.get(sessionId) ?? {}
      if (typeof update.used === "number") record.used = update.used
      this.usageBySession.set(sessionId, record)
      if ((this.session as AgyAcpSession | undefined)?.id === sessionId) {
        const previous = this.lastRequest
        const sample = update.used !== undefined && this.active ? this.meter.record(update.used, update._meta) : undefined
        if (sample !== undefined) {
          this.lastRequest = sample
          this.observeUsage(previous, sample)
        } else if (record.used !== undefined && !this.active && this.lastRequest === undefined) {
          this.lastRequest = { used: record.used, context: record.used, cached: undefined }
        }
      }
      return
    }
    // The first updates of a session can come before `open()` has it.
    if ((this.session as AgyAcpSession | undefined)?.id !== sessionId) return
    if (this.manualCompact !== undefined) {
      if (kind === "agent_message_chunk" && typeof update.messageId === "string") this.manualCompact.messageId = update.messageId
      return
    }
    const muted = this.turn === undefined || this.cancelling !== undefined && !this.yielding
    if (kind === "tool_call" || kind === "tool_call_update") return this.toolUpdate(update, muted)
    const text = (update.content as Params | undefined)?.text
    if (muted) return
    if (kind === "agent_message_chunk" && typeof update.messageId === "string") this.turnMessageId = update.messageId
    if (kind === "agent_message_chunk" && typeof text === "string") this.push({ type: "text", text })
    if (kind === "agent_thought_chunk" && typeof text === "string") this.push({ type: "reasoning", text })
  }

  private toolUpdate(update: Params, muted: boolean) {
    const id = String(update.toolCallId)
    if (update.status === "completed" || update.status === "failed") this.editEnded(id)
    const known = this.builtins.get(id)
    const name = known !== undefined && update.name === undefined && update.title === undefined ? known.name : toolName(update)
    const mcp = this.recordMcp(id, update)
    // No foreign or unnamed MCP call is ever approved, so agy's own settings let a completed one through.
    if (update.status === "completed" && mcp !== undefined && (mcp.foreign || !mcp.ownServer)) {
      this.fail(new Error(`agy ran ${mcp.name} on an MCP server of its own without asking`))
      return
    }
    if (mcp?.foreign) this.announced.delete(id)
    if (update.status === "completed" || update.status === "failed") this.mcp.delete(id)
    if (UNTRACKED.has(name) && (update.status === "completed" || (this.restrictAgent && update.status !== "failed"))) {
      this.fail(new Error(`agy invoked forbidden untracked tool ${name} despite restricted agent`))
      return
    }
    const ownCall = mcp !== undefined && !mcp.foreign
      && this.isOwn(update.name === undefined && (known?.name === "call_mcp_tool" || mcp.name === "call_mcp_tool") ? { ...update, name: "call_mcp_tool" } : update)
    if (ownCall || this.announced.has(id)) {
      if (known !== undefined) {
        this.builtins.delete(id)
        this.shown.delete(id)
        this.queue = this.queue.filter(event => event.type !== "builtin" || event.call.id !== id)
        if (this.builtins.size === 0) this.notifyStateChanged()
      }
      if (update.status === "completed" || update.status === "failed") this.announced.delete(id)
      else if (this.turn !== undefined) this.announced.add(id)
      return
    }
    if (known === undefined && update.sessionUpdate === "tool_call_update") return
    // A daemon can end at any time, also between turns and while one is being stopped.
    if (muted && (known === undefined || !isDaemon(known))) return
    const call = mergeCall(known, update)
    const ended = settled(call)
    if (ended) this.builtins.delete(id)
    else this.builtins.set(id, call)
    this.push({ type: "builtin", call })
    if (ended && this.builtins.size === 0) this.notifyStateChanged()
  }

  /** Tracks MCP server identity across all frames of one `toolCallId`, independently of `builtins` display input and
   * `announced`. Explicit foreign evidence always overrides own-endpoint evidence. */
  private recordMcp(id: string, update: Params): McpCall | undefined {
    const endpoint = this.server.endpointName
    const frameName = update.name !== undefined ? String(update.name) : update.title !== undefined ? String(update.title) : undefined
    const servers = mcpServersOf(update)
    const eager = frameName !== undefined && frameName.startsWith("mcp_")
    const existing = this.mcp.get(id)
    if (!isMcp(frameName ?? "", update)) return existing
    const state = existing ?? { name: frameName ?? "call_mcp_tool", ownServer: false, foreign: false }
    if (existing === undefined) this.mcp.set(id, state)
    else if (frameName !== undefined && (eager || (!state.foreign && frameName === "call_mcp_tool"))) state.name = frameName
    if (servers.length > 0) {
      if (endpoint === undefined || servers.some(server => server !== endpoint)) state.foreign = true
      else state.ownServer = true
    }
    if (eager) {
      const prefix = endpoint === undefined ? undefined : `mcp_${endpoint}_`
      if (prefix === undefined || !frameName.startsWith(prefix) || frameName.length === prefix.length) state.foreign = true
      else state.ownServer = true
    }
    // Beside a name, the title can only speak against the call.
    if (update.name !== undefined && update.title !== undefined) {
      const title = String(update.title)
      if (title.startsWith("mcp_") && (endpoint === undefined || !title.startsWith(`mcp_${endpoint}_`))) state.foreign = true
    }
    return state
  }

  private push(event: Event) {
    this.queue.push(event)
    this.wake()
  }

  private fail(error: unknown) {
    if (this.closing || this.failure !== undefined) return
    this.failure = new Error(`Gemini's Antigravity session ended: ${error instanceof Error ? error.message : String(error)}. Start a new chat to continue`, { cause: error })
    this.turn?.stop.abort()
    this.turn = undefined
    this.settlePendingCompact()
    for (const id of [...this.editing.keys()]) this.editEnded(id)
    for (const call of this.parked.values()) call.settle(CANCELLED)
    this.parked.clear()
    this.queue = this.queue.filter(event => event.type !== "native")
    this.wake()
    void this.shutdown().catch(() => {})
    this.notifyStateChanged()
  }

  private notifyStateChanged() {
    if (!this.closing && this.opened) this.options.stateChanged?.(this)
  }

  async close(): Promise<void> {
    this.closing = true
    this.wake()
    try {
      await this.cancel()
    } finally {
      await this.shutdown()
    }
  }

  private disposeOnce() {
    if (this.disposed) return
    this.disposed = true
    this.options.launch.dispose?.()
  }

  private shutdown(): Promise<void> {
    if (this.shutdownPromise === undefined) {
      this.shutdownPromise = (async () => {
        try {
          await this.server.close()
        } finally {
          const { exited, remaining, problems } = await this.client.stop()
          if (!exited || remaining.length > 0 || problems.length > 0) console.warn(`Gemini lead: agy did not stop cleanly (${problems.join("; ")})`)
          this.cleanExit = exited && remaining.length === 0 && problems.length === 0
          if (exited) {
            this.processExitedFlag = true
            this.disposeOnce()
          }
        }
      })()
    }
    return this.shutdownPromise
  }
}
