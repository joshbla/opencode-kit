// Public types, options, and error contracts for `LeadChat`.
import type { AgyAcpSession, ClientOptions, Elicitation, ElicitationAnswer, PermissionRequest } from "./acp/client.ts"
import type { Params } from "./acp/connection.ts"
import type { HarnessCompactionEvent, HarnessCompactionRequest } from "@opencode-kit/core/capabilities"
import type { ChatIdentity } from "./identity.ts"
import type { Fresh, NativeResult } from "./inputs.ts"
import type { BuiltinCall, UsageSample } from "./step-writer.ts"
import type { EmittedPart } from "./sync/fingerprint.ts"
import type { ReceiptedCall } from "./sync/record.ts"
import type { LeadTool, McpFrame, Resolution } from "./tool-server.ts"
import type { LeadChat } from "./chat.ts"

export interface AgentCheck {
  /** How long agy may take to list a session's slash commands before the chat is refused. */
  readonly timeoutMs?: number
}

export type Launch = Pick<ClientOptions, "command" | "args" | "launcher" | "frame" | "graceMs"> & {
  /** agy's whole environment, in place of the one described at `source`. */
  readonly env?: NodeJS.ProcessEnv
  /** The environment agy's own is picked from, with this chat's ID added. This process's unless given. */
  readonly source?: NodeJS.ProcessEnv
  /** Observes loopback MCP `tools/call` arrivals and responses at the provider boundary. */
  readonly mcpFrame?: (frame: McpFrame) => void
  /** When set, requires an initial `available_commands_update` matching `EXPECTED_LEAD_SLASH_COMMANDS` before the
   * session opens and rejects any later slash-command drift. Passing `--agent` in `args` enforces the same check even
   * when this option is omitted. */
  readonly agentCheck?: AgentCheck
  /** File access and commands go through OpenCode on platforms without native tool parity. */
  readonly openCodeToolsOnly?: boolean
  /** For a check whose only prompt is the role question (`auth-role`): opens a new session without OpenCode's tool
   * endpoint and waits this long for agy to list its slash commands before the first prompt. */
  readonly roleQuestionOnly?: { readonly commandsTimeoutMs: number }
  /** Run after each ACP session is opened and configured, including the one that only checks the role, before its first
   * prompt (e.g. session tier or log verification). */
  readonly onSessionOpen?: (session: AgyAcpSession) => void | Promise<void>
  /** Removes what was written for this launch only. Called once agy has exited, possibly more than once. */
  readonly dispose?: () => void
}

export type OpenMode =
  | { readonly kind: "new" }
  | { readonly kind: "resume"; readonly sessionId: string; readonly fallbackToNew?: boolean }
  | { readonly kind: "fork"; readonly sessionId: string; readonly messageId: string; readonly fallbackToNew?: boolean }

/** A manual compaction that did not happen. `logged` says why without any text from agy or the chat. */
export class CompactionError extends Error {
  readonly logged: string
  constructor(message: string, logged: string) {
    super(message)
    this.logged = logged
  }
}

export interface ChatOptions {
  /** The OpenCode chat. agy's commands inherit it, so process ownership finds what they leave running outside agy. */
  readonly sessionID?: string
  readonly directory: string
  readonly launch: Launch
  /** Names the MCP server as this chat's earlier agy processes did. Random for this process alone unless given. */
  readonly identity?: ChatIdentity
  /** How to open the ACP session: fresh, resumed from saved state, or forked at a settled `messageId`. */
  readonly mode?: OpenMode
  /** agy settings confirmed before the first prompt. */
  readonly settings: Readonly<Record<string, string>>
  /** Initial OpenCode tools to advertise on the session MCP server when `session/new`, `session/resume`, or
   * `session/fork` connects. agy calls `tools/list` at session open and caches the list. */
  readonly tools?: readonly LeadTool[]
  /** How long an OpenCode tool may keep agy waiting before it gets a receipt instead of the result. */
  readonly receiptMs: number
  /** Receipted OpenCode tool calls restored from before a service restart whose results have not arrived yet. */
  readonly receipted?: readonly ReceiptedCall[]
  /** Calls a Stop cut off, restored from before the process was retired. Their successes go with the next real input. */
  readonly unheard?: readonly ReceiptedCall[]
  /** Input admitted to this chat that no step has received. The owner keeps it, because input also arrives before the chat is open. */
  readonly waiting?: Set<string>
  /** Ends an opening that is no longer wanted. It has no effect once the chat is open. */
  readonly signal?: AbortSignal
  /** Standing instructions delivered via `_meta.antigravity.systemPrompt.append` on every session open (`new`/`resume`/`fork`). */
  readonly systemPrompt?: string
  /** Tokens Antigravity works within, which bound one input (defaults to `ANTIGRAVITY_WINDOW`). */
  readonly contextLimit?: number
  /** Override per-prompt UTF-8 byte ceiling (defaults to `MAX_PROMPT_STEP_BYTES`). */
  readonly maxStepBytes?: number
  /** Override per-prompt base64 media byte ceiling (defaults to `MAX_ATTACHMENTS`). */
  readonly maxStepAttachments?: number
  /** Override total staged base64 media byte ceiling for one turn (defaults to `MAX_STAGED_ATTACHMENTS`). */
  readonly maxStagedAttachments?: number
  /** Override inline MCP tool-result UTF-8 byte ceiling (defaults to `MAX_TOOL_RESULT_BYTES`). */
  readonly maxToolResultBytes?: number
  /** Per-part timeout in ms for intermediate staged delivery turns (defaults to `STAGING_PART_TIMEOUT_MS`, or `STAGING_MEDIA_PART_TIMEOUT_MS` for parts carrying media). */
  readonly stagingTimeoutMs?: number
  /** How long a tool result waits for agy to read the steer sent ahead of it. */
  readonly steerReadMs?: number
  /** How long an approved file edit can hold a step open when agy does not report its end. */
  readonly editMs?: number
  /** agy got a receipt and its turn has ended; the OpenCode tools in `receiptedCalls` run on. */
  readonly released?: (chat: LeadChat) => void
  /** Notified when background turn/cancel/daemon/failure state settles outside a step, so the owner can re-check idleness. */
  readonly stateChanged?: (chat: LeadChat) => void
  /** Called if `open()` fails and shutdown finishes without confirming process exit, so the owner can block reopen until exit. */
  readonly onUnconfirmedExit?: (exited: Promise<void>) => void
  /** Whether agy may run one of its own tools. The signal aborts when the answer no longer matters. */
  readonly approve: (request: PermissionRequest, signal: AbortSignal) => Promise<boolean>
  /** Puts agy's question to the user. Without it, agy asks in its reply. The signal aborts when the answer no longer matters. */
  readonly elicit?: (request: Elicitation, signal: AbortSignal) => Promise<ElicitationAnswer>
  /** Antigravity compacted this chat during a turn, as requested or by itself. */
  readonly onCompacted?: (event: Omit<HarnessCompactionEvent, "sessionID" | "afterID">) => void
  /** A requested compaction could not be sent, or its turn ended without one. */
  readonly onCompactionFailed?: (reason: string) => void
}

export interface Step {
  readonly fresh: Fresh
  readonly tools: readonly LeadTool[]
  /** One-time boundary catch-up checkpoint, delivered ahead of `fresh.inputs` only when reconciling history. */
  readonly prefix?: { readonly text: string; /** Calls whose results `text` holds. */ readonly results: ReadonlySet<string> }
  /** Called right before sending a prompt/steer to agy so the durable record marks the turn in flight first. */
  readonly beforeSend?: () => Promise<void>
  /** Sent into the open turn as `/compact <focus>`: agy knows the command only at the start of a prompt. */
  readonly compact?: HarnessCompactionRequest
}

export interface StepOutcome {
  readonly outcome: "idle" | "parked" | "quiet" | "interrupted"
  readonly emitted: readonly EmittedPart[]
  readonly messageId: string | undefined
  readonly receipted: readonly ReceiptedCall[]
  readonly unheard: readonly ReceiptedCall[]
  /** True once this step actually submitted a prompt or steer to agy. */
  readonly sent: boolean
  /** True when multi-part delivery (idle staging or split parked steer) failed, timed out, or was stopped mid-sequence.
   * The caller must retire the process and keep the pre-send `running` record so recovery forks or starts fresh. */
  readonly incompleteStaging?: boolean
  /** True when oversized user/notice inputs were deferred and remain undelivered at the end of this step.
   * Checkpoints must stay before those inputs so they remain due on subsequent steps. */
  readonly deferred?: boolean
}

/** The requests since `/compact` was sent: the latest one, and whether it is the first, which is the one that summarizes. */
export interface CompactWatch {
  before?: UsageSample
  first?: boolean
}

export interface Parked {
  readonly id: string
  readonly name: string
  readonly input: Params
  /** OpenCode was told to run it. */
  dispatched: boolean
  /** OpenCode has its result. */
  ended: boolean
  /** Its result is here and only waits for agy to read a steer. */
  collected: boolean
  /** agy no longer listens for the answer. */
  dropped: boolean
  /** Absolute wall-clock deadline (`Date.now() + receiptMs`) before this parked MCP call must fall back to a receipt. */
  readonly deadline: number
  timer?: NodeJS.Timeout
  readonly delivered: Promise<void>
  readonly settle: (result: Resolution) => void
}

export interface McpCall {
  name: string
  ownServer: boolean
  foreign: boolean
}

export type ChatEvent =
  | { type: "text" | "reasoning"; text: string }
  | { type: "builtin"; call: BuiltinCall }
  | { type: "native" }
  | { type: "end"; stopReason: string }

export type ToolOutcome = Pick<NativeResult, "text" | "isError" | "media">
