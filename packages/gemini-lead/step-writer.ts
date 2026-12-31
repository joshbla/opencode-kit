// Turns what agy reports during one OpenCode step into the events OpenCode records for that step.
import { StreamEvent, Usage } from "@opencode/ai/effect"
import { randomUUID } from "node:crypto"
import type { Json, Params } from "./acp/connection.ts"
import type { EmittedPart } from "./sync/fingerprint.ts"

/** One of agy's own tool calls as of one update. It runs inside agy; OpenCode only shows it. Snapshots wait in a queue,
 * so they never change; `id`, which agy assigned, says which belong to the same call. */
export interface BuiltinCall { readonly id: string; readonly name: string; readonly input: Readonly<Record<string, unknown>>; readonly status: string; readonly output: string; readonly startedAt: number }

/** Mark agy's own calls in OpenCode's history, where `foreign-history.ts` finds them. */
export const BUILTIN_ID_PREFIX = "agy_"
export const BUILTIN_NAME_PREFIX = "antigravity_"

const isObject = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value)

/** agy adds the tool's `name` to ACP's required human-readable `title`. */
export const toolName = (call: Params) => String(call.name === undefined ? call.title : call.name)

function outputOf(content: Json[]): string {
  return content.filter(isObject).map(item => {
    if (item.type === "diff") return `Changed ${String(item.path)}`
    return isObject(item.content) && item.content.type === "text" ? String(item.content.text) : ""
  }).filter(text => text !== "").join("\n")
}

/** Applies an ACP `tool_call` or `tool_call_update`, whose fields are all optional after the first. */
export function mergeCall(known: BuiltinCall | undefined, update: Params): BuiltinCall {
  const call = known === undefined ? { id: String(update.toolCallId), name: toolName(update), input: {}, status: "pending", output: "", startedAt: Date.now() } : known
  return {
    ...call,
    ...(update.name !== undefined ? { name: String(update.name) } : {}),
    ...(isObject(update.rawInput) ? { input: update.rawInput } : {}),
    ...(typeof update.status === "string" ? { status: update.status } : {}),
    ...(Array.isArray(update.content) ? { output: outputOf(update.content) } : {}),
  }
}
export const settled = (call: BuiltinCall) => call.status === "completed" || call.status === "failed"
/** agy ends a turn while a daemon runs on, and sends no last update for it then. */
export const isDaemon = (call: BuiltinCall) => call.input.IsDaemon === true

interface Counts { readonly fresh: number; readonly cached: number; readonly written: number; readonly output: number; readonly thinking: number }
const NONE: Counts = { fresh: 0, cached: 0, written: 0, output: 0, thinking: 0 }
const combine = (left: Counts, right: Counts, sign: 1 | -1): Counts => ({ fresh: left.fresh + sign * right.fresh, cached: left.cached + sign * right.cached,
  written: left.written + sign * right.written, output: left.output + sign * right.output, thinking: left.thinking + sign * right.thinking })
const inputOf = ({ fresh, cached, written }: Counts) => fresh + cached + written
const totalOf = (counts: Counts) => inputOf(counts) + counts.output
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

/** `turnUsage` of a `usage_update`; undefined unless every number is there and they add up. Thinking is part of the output. */
function turnUsage(meta: unknown): Counts | undefined {
  const usage = isObject(meta) && isObject(meta.antigravity) ? meta.antigravity.turnUsage : undefined
  if (!isObject(usage)) return undefined
  const { inputTokens: fresh, cachedReadTokens: cached, cachedWriteTokens: written, outputTokens: output, thoughtTokens: thinking, totalTokens } = usage
  if (!isCount(fresh) || !isCount(cached) || !isCount(written) || !isCount(output) || !isCount(thinking) || thinking > output) return undefined
  const counts = { fresh, cached, written, output, thinking }
  return totalOf(counts) === totalTokens ? counts : undefined
}

export interface UsageSample {
  readonly used: number
  readonly context: number
  readonly cached: number | undefined
}

/** Splits agy's usage, which adds up over a turn, into what each OpenCode step used. agy sends one update after each model
 * request: `used` is that request's own total, `turnUsage` the sum of the turn so far. A steer starts the sum anew. */
export class UsageMeter {
  /** The turn's sum as last reported. Undefined after an update that cannot be read, because the next sum includes its tokens. */
  private seen: Counts | undefined = NONE
  /** Since the last `take()`: the sum of the requests and the input of the latest one, or only a total without a split. */
  private pending: { readonly counts: Counts; readonly context: number } | { readonly total: number } | undefined

  /** A new prompt was sent, whose sum starts at zero. */
  begin() { this.seen = NONE }

  record(used: unknown, meta: unknown): UsageSample | undefined {
    if (!isCount(used)) { // Not even a total to report, and the next sum includes this request.
      this.seen = undefined
      return undefined
    }
    const sum = turnUsage(meta)
    // Only the first request of a sum equals it.
    const before = sum !== undefined && totalOf(sum) === used ? NONE : this.seen
    const request = sum === undefined || before === undefined ? undefined : combine(sum, before, -1)
    if (sum === undefined || request === undefined || Object.values(request).some(count => count < 0)
      || request.thinking > request.output || totalOf(request) !== used) {
      this.seen = undefined
      this.pending = { total: used }
      return { used, context: used, cached: undefined }
    }
    this.seen = sum
    const known = this.pending !== undefined && "counts" in this.pending ? this.pending.counts : NONE
    const context = inputOf(request)
    this.pending = { counts: combine(known, request, 1), context }
    return { used, context, cached: request.cached }
  }

  /** Usage of the step that ends now. Undefined if no model request ended in it, as when it only holds a call that waited its turn. */
  take(): Usage | undefined {
    const { pending } = this
    this.pending = undefined
    if (pending === undefined) return undefined
    // Without a split only the size is known. OpenCode still needs it to show how full the context is.
    if ("total" in pending) return Usage.make({ contextTokens: pending.total, inputTokens: pending.total, nonCachedInputTokens: pending.total, totalTokens: pending.total })
    const { counts, context } = pending
    return Usage.make({
      // OpenCode scales a step's input to this, so several requests in one step do not look like a larger context.
      contextTokens: context,
      inputTokens: inputOf(counts), nonCachedInputTokens: counts.fresh, cacheReadInputTokens: counts.cached, cacheWriteInputTokens: counts.written,
      outputTokens: counts.output, reasoningTokens: counts.thinking, totalTokens: totalOf(counts),
    })
  }
}

export class StepWriter {
  /** OpenCode treats a finished step that shows nothing as a failed answer and asks the model again. */
  visible = false
  /** Visible assistant parts emitted in this step, in order, for checkpoint hashing. */
  readonly emitted: EmittedPart[] = []
  private block: { kind: "text" | "reasoning"; id: string; text: string } | undefined
  private readonly unsettled = new Map<string, { id: string; name: string }>()
  private readonly shown: Set<string>

  /** `shown` holds the agy calls that some step has shown and none has seen end. The steps of one chat share it. */
  constructor(shown: Set<string>) { this.shown = shown }

  *write(kind: "text" | "reasoning", text: string): Generator<StreamEvent> {
    if (text === "") return
    if (this.block?.kind !== kind) {
      yield* this.close()
      this.block = { kind, id: randomUUID(), text: "" }
      yield kind === "text" ? StreamEvent.textStart({ id: this.block.id }) : StreamEvent.reasoningStart({ id: this.block.id })
    }
    this.block.text += text
    if (kind === "text" && text.trim() !== "") this.visible = true
    yield kind === "text" ? StreamEvent.textDelta({ id: this.block.id, text }) : StreamEvent.reasoningDelta({ id: this.block.id, text })
  }

  /** A line from the adapter itself, apart from anything agy says. */
  *note(text: string): Generator<StreamEvent> {
    yield* this.close()
    yield* this.write("text", text)
    yield* this.close()
  }

  /** Shows a call when it starts and when it ends. One that outlives its step appears again in the step that sees it end. */
  *builtin(call: BuiltinCall): Generator<StreamEvent> {
    let entry = this.unsettled.get(call.id)
    if (entry === undefined) {
      if (this.shown.has(call.id) && !settled(call)) return
      yield* this.close()
      entry = { id: `${BUILTIN_ID_PREFIX}${randomUUID()}`, name: `${BUILTIN_NAME_PREFIX}${call.name}` }
      this.unsettled.set(call.id, entry)
      this.shown.add(call.id)
      this.visible = true
      this.emitted.push({ type: "tool-call", ...entry, input: call.input, providerExecuted: true })
      yield StreamEvent.toolCall({ ...entry, input: call.input, providerExecuted: true })
    }
    if (!settled(call)) return
    this.unsettled.delete(call.id)
    this.shown.delete(call.id)
    const result = call.status === "failed"
      ? { type: "error" as const, value: call.output === "" ? "Failed or refused" : call.output }
      : { type: "text" as const, value: call.output === "" ? "Completed" : call.output }
    this.emitted.push({ type: "tool-result", ...entry, providerExecuted: true, result })
    yield StreamEvent.toolResult({ ...entry, providerExecuted: true, result })
  }

  /** The call is the first thing this yields once `close()` has run, so nothing can come between a check and the call. */
  *native(call: { id: string; name: string; input: unknown }): Generator<StreamEvent> {
    yield* this.close()
    this.visible = true
    this.emitted.push({ type: "tool-call", id: call.id, name: call.name, input: call.input, providerExecuted: false })
    yield StreamEvent.toolCall({ id: call.id, name: call.name, input: call.input })
  }

  *finish(reason: "stop" | "tool-calls", raw: string, usage: Usage | undefined): Generator<StreamEvent> {
    yield* this.close()
    for (const entry of this.unsettled.values()) {
      const result = { type: "text" as const, value: "Still running inside Antigravity." }
      this.emitted.push({ type: "tool-result", ...entry, providerExecuted: true, result })
      yield StreamEvent.toolResult({ ...entry, providerExecuted: true, result })
    }
    this.unsettled.clear()
    yield StreamEvent.finish({ reason, raw, ...(usage === undefined ? {} : { usage }) })
  }

  *close(): Generator<StreamEvent> {
    const { block } = this
    if (block === undefined) return
    this.block = undefined
    if (block.kind === "text" && block.text !== "") this.emitted.push({ type: "text", text: block.text })
    yield block.kind === "text" ? StreamEvent.textEnd({ id: block.id, text: block.text }) : StreamEvent.reasoningEnd({ id: block.id, text: block.text })
  }
}
