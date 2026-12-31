// The model package OpenCode loads for the Gemini lead. It hands each model request to the plugin instance that
// registered the provider, in the same process, without HTTP.
import { AIError, Api, ModelID, ProviderID, type TextRequest, type Model, type StreamEvent } from "@opencode/ai/effect"
import { Effect, Stream } from "effect"
import { setTimeout as delay } from "node:timers/promises"

export type StepHandler = (request: TextRequest, signal: AbortSignal) => AsyncGenerator<StreamEvent>

const key = Symbol.for("local.gemini-lead.handlers")
const host = globalThis as Record<symbol, Map<string, StepHandler> | undefined>
if (host[key] === undefined) host[key] = new Map()
const handlers = host[key]

/** The request header that names the chat. */
export const SESSION_HEADER = "x-gemini-lead-session"
/** The request header that says what the request is for, unless it is a step of the chat. */
export const KIND_HEADER = "x-gemini-lead-kind"
const unsentKey = Symbol.for("local.gemini-lead.unsent")
const unsentHost = globalThis as Record<symbol, Set<string> | undefined>
if (unsentHost[unsentKey] === undefined) unsentHost[unsentKey] = new Set()
/** Chats whose last step was prepared for an instance that was unloaded before the step began, so nothing reached agy. OpenCode runs
 * one step of a chat at a time and asks the `retry` hook about steps only. A `session.generate` can run beside a step, so it
 * neither sets nor clears this. */
export const unsent = unsentHost[unsentKey]

/** `instance` is unique per plugin instance: OpenCode loads a global plugin once per project folder, and each must
 * answer only for the provider it registered. */
export function registerSteps(instance: string, handler: StepHandler): () => void {
  handlers.set(instance, handler)
  return () => { handlers.delete(instance) }
}

/** How long a stopped step waits for agy to stop. OpenCode gives its own tools as long. */
const STOP_MS = 5000

/** An async generator cannot process return() while it awaits, so an interrupted step aborts first and then cleans up.
 * Effect does not wait for that, so `stopped` does: OpenCode must not take the step's last snapshot while agy still works. */
export function abortable(start: (signal: AbortSignal) => AsyncGenerator<StreamEvent>): {
  events: AsyncIterable<StreamEvent>
  stopped: () => Promise<void>
} {
  const controller = new AbortController()
  const generator = start(controller.signal)
  let ended = false
  const next = async () => {
    try {
      const item = await generator.next()
      if (item.done === true) ended = true
      return item
    } catch (error) {
      ended = true
      throw error
    }
  }
  const stop = () => {
    controller.abort(new Error("OpenCode stopped this step"))
    return generator.return(undefined)
  }
  const events: AsyncIterable<StreamEvent> = { [Symbol.asyncIterator]: () => ({ next, return: stop }) }
  const stopped = async () => {
    const cleaned = stop().catch(() => {})
    if (!ended) await Promise.race([cleaned, delay(STOP_MS, undefined, { ref: false })])
  }
  return { events, stopped }
}

const failure = (error: unknown) => error instanceof AIError ? error : new AIError({
  reason: new AIError.Provider({ message: error instanceof Error ? error.message : String(error), problem: "internal", cause: error }),
})

export function model(modelID: string, settings: Record<string, unknown>): Model<"language"> {
  const { provider, instance } = settings
  if (typeof provider !== "string" || typeof instance !== "string") throw new Error("The Gemini lead provider was not registered by its plugin")
  // OpenCode 2.6.7's `model-request.ts` allows audio and video media only for known API names (`generate-content` /
  // `interactions`). `metadataKey: provider` below still keeps `gemini-lead` separate from built-in Google metadata.
  const api = Api.make({ name: "generate-content", kind: "language", stream: request => {
    const handler = handlers.get(instance)
    if (handler === undefined) {
      // OpenCode bundles its own copy of the error classes and repeats no step for one of these. It takes a stream without
      // an end for an interrupted answer, which it does repeat unless the `retry` hook says no.
      const headers = request.http?.headers
      const sessionID = headers?.[SESSION_HEADER]
      if (sessionID !== undefined && headers?.[KIND_HEADER] !== "generate") unsent.add(sessionID)
      return Stream.empty
    }
    return Stream.suspend(() => {
      const { events, stopped } = abortable(signal => handler(request, signal))
      return Stream.fromAsyncIterable(events, failure).pipe(Stream.ensuring(Effect.promise(stopped)))
    })
  } })
  return { kind: "language", id: ModelID.make(modelID), provider: ProviderID.make(provider), auth: { type: "none" },
    // OpenCode bundles its own copy of this library, whose nominal types differ.
    api: api.with({ metadataKey: provider }) as unknown as Model<"language">["api"], capabilities: { tools: { supported: true } } }
}
