import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { cachePolicy } from "@opencode-kit/core/model-policy"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { contextTokens, createMessageID, formatDuration, type MessageID } from "@opencode-kit/core/runtime"

export const label = "Cache miss (OpenCode local plugin)"
export const CACHE_MISS_PREFIX = "cache-miss/"
/** Smallest uncached share of the previous request worth a note. */
export const minimum = 20000
/** A Gemini lead's context that shrinks below this share of the previous one was compacted by Antigravity. */
const compactedShare = 0.9
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type Entry = History[number]
type Assistant = Extract<Entry, { type: "assistant" }>
type SessionID = SessionContext["sessionID"]
export type Note = { id: string; text: string; description: string }
// `checked` is the latest request already compared with its predecessor;
// `pending` holds notes waiting for the next step boundary.
export type CacheMissState = { version: 2; checked: string; pending: Note[] }
/** `text` goes in the note the model sees; `brief` in the label the user sees. */
export type Cause = { text: string; brief: string }
export type Miss = { uncached: number; causes: Cause[] }
/** Label of notes saved before labels described the miss. */
const legacyDescription = "Cache miss"
const writes = new Map<string, Promise<void>>()

export function cacheMissState(value: unknown): CacheMissState | undefined {
  if (value === undefined) return undefined
  const item = value as { version?: unknown; checked?: unknown; pending?: unknown } | null
  if (item === null || typeof item !== "object" || (item.version !== 1 && item.version !== 2) || typeof item.checked !== "string" ||
    !Array.isArray(item.pending) || !item.pending.every(note => note !== null && typeof note === "object" && typeof note.id === "string" &&
      typeof note.text === "string" && (item.version === 1 || typeof note.description === "string")))
    throw new Error("Invalid cache-miss state")
  if (item.version === 2) return item as CacheMissState
  // Version 1 notes predate per-note labels and keep the label they were created with.
  return { version: 2, checked: item.checked, pending: item.pending.map(note => ({ id: note.id, text: note.text, description: legacyDescription })) }
}

/** A finished step that sent a model request. Gemini lead steps without one record all-zero usage. */
function completed(entry: Entry): entry is Assistant {
  return entry.type === "assistant" && entry.time.completed !== undefined && contextTokens(entry.tokens) !== undefined
}

/** Whether the step's usage says how much came from the cache. On providers whose unsplit totals carry zero output,
 * the whole prompt is recorded as uncached input and would otherwise look like a complete miss. */
function measured(entry: Entry): entry is Assistant {
  return completed(entry) && (!providerCapabilities(entry.model.providerID).usage.unsplitHasZeroOutput || entry.tokens!.output + entry.tokens!.reasoning > 0)
}

/** Some harnesses compact a chat without an entry in OpenCode's history; only the smaller context shows it. */
function compactedImplicitly(previous: Assistant, latest: Assistant): boolean {
  return previous.model.providerID === latest.model.providerID &&
    providerCapabilities(latest.model.providerID).usage.detectsImplicitCompactionDrop &&
    contextTokens(latest.tokens)! < contextTokens(previous.tokens)! * compactedShare
}

function model(entry: Assistant): string {
  const name = `${entry.model.providerID}/${entry.model.id}`
  return entry.model.variant === undefined ? name : `${name} (${entry.model.variant})`
}

function sentence(text: string): string {
  const first = text.trim().split(/\n|(?<=\.)\s/)[0]
  return first.length > 80 ? `${first.slice(0, 77)}...` : first
}

/** `between` can hold requests without a usable cache split; the pause counts from the last of them. */
export function causes(previous: Assistant, latest: Assistant, between: History): Cause[] {
  const updates = [...new Set(between.flatMap(entry => entry.type === "system" ? [sentence(entry.text)] : []))]
  const result = updates.map(update => ({ text: `a system update was added ("${update}")`, brief: "system update" }))
  if (model(previous) !== model(latest)) result.push({ text: `the model changed from ${model(previous)} to ${model(latest)}`, brief: "model change" })
  if (previous.agent !== latest.agent) result.push({ text: `the agent changed from ${previous.agent} to ${latest.agent}`, brief: "agent change" })
  const skipped = between.findLast(completed)
  const last = skipped === undefined ? previous : skipped
  const gap = latest.time.created - last.time.completed!
  if (gap >= cachePolicy(last.model).missPauseSeconds * 1000) {
    const elapsed = formatDuration(gap, "compact-hm")
    result.push({ text: `${elapsed} passed since the previous request`, brief: `${elapsed} pause` })
  }
  return result
}

/** Compares the latest completed request since the last compaction with the
 * one before it. A miss is a request that read less than half of the
 * previous request's prompt from the cache, leaving at least `minimum` tokens
 * uncached. */
export function latestMiss(messages: History): { checked: string; miss: Miss | undefined } | undefined {
  const compacted = messages.findLastIndex(entry => entry.type === "compaction" && entry.status === "completed")
  const recent = messages.slice(compacted + 1)
  const index = recent.findLastIndex(measured)
  if (index < 0) return undefined
  const latest = recent[index] as Assistant
  const before = recent.slice(0, index)
  const previousIndex = before.findLastIndex(measured)
  if (previousIndex < 0) return { checked: latest.id, miss: undefined }
  const previous = before[previousIndex] as Assistant
  if (compactedImplicitly(previous, latest)) return { checked: latest.id, miss: undefined }
  const sent = contextTokens(previous.tokens)!
  const read = latest.tokens!.cache.read
  if (sent - read < minimum || read * 2 >= sent) return { checked: latest.id, miss: undefined }
  return { checked: latest.id, miss: { uncached: sent - read, causes: causes(previous, latest, before.slice(previousIndex + 1)) } }
}

export function note(miss: Miss): string {
  const amount = (Math.round(miss.uncached / 1000) * 1000).toLocaleString("en-US")
  const cause = miss.causes.length === 0 ? "Cause unknown." :
    `Likely cause${miss.causes.length === 1 ? "" : "s"}: ${miss.causes.map(item => item.text).join("; ")}.`
  return `${label}: A model request re-sent about ${amount} tokens of this conversation without using the prompt cache. ${cause} ` +
    "This note is for the user; no action is needed."
}

/** The label Desktop shows for the note; the note text itself stays collapsed. */
export function description(miss: Miss): string {
  const brief = [...new Set(miss.causes.map(item => item.brief))]
  return `Cache miss on reply above · ${Math.round(miss.uncached / 1000)}k tokens · ${brief.length === 0 ? "cause unknown" : brief.join(", ")}`
}

async function serialized(key: string, action: () => Promise<void>) {
  const previous = writes.get(key)
  const run = (async () => {
    if (previous !== undefined) await previous.catch(() => {})
    await action()
  })()
  writes.set(key, run)
  try { await run } finally { if (writes.get(key) === run) writes.delete(key) }
}

export function createCacheMissPlugin(): Plugin.Plugin {
  return {
    id: "local.cache-miss",
    async setup(ctx) {
      const warned = new Set<string>()
      async function guarded(sessionID: string, action: (key: string) => Promise<void>) {
        const key = `${CACHE_MISS_PREFIX}${sessionID}`
        try {
          await serialized(key, () => action(key))
        } catch {
          if (warned.has(sessionID)) return
          warned.add(sessionID)
          console.warn(`Cache-miss note unavailable for ${sessionID}; work continues.`)
        }
      }

      // Only main conversations are tracked. A session first seen by the plugin
      // records a baseline without a note, so history from before it was
      // installed is never reported.
      async function detect(sessionID: SessionID, key: string) {
        const session = await ctx.session.get({ sessionID })
        if (session.parentID !== undefined) return
        const state = cacheMissState(await ctx.storage.get(key))
        const result = latestMiss(await ctx.session.context({ sessionID }))
        if (result === undefined || result.checked === state?.checked) return
        const pending = state === undefined ? [] : state.pending
        if (state !== undefined && result.miss !== undefined)
          pending.push({ id: createMessageID(), text: note(result.miss), description: description(result.miss) })
        await ctx.storage.set(key, { version: 2, checked: result.checked, pending } satisfies CacheMissState)
      }

      // Same delivery points as the context checkpoint: only where another model
      // request is already certain, so a note never starts an extra turn.
      // Native admission is idempotent per message ID, so a retry never
      // duplicates a note.
      async function deliver(sessionID: SessionID, key: string) {
        const state = cacheMissState(await ctx.storage.get(key))
        if (state === undefined) return
        for (const [index, item] of state.pending.entries()) {
          await ctx.session.synthetic({ sessionID, id: item.id as MessageID, text: item.text, description: item.description, resume: false })
          await ctx.storage.set(key, { ...state, pending: state.pending.slice(index + 1) } satisfies CacheMissState)
        }
      }

      await ctx.session.hook("context", event => guarded(event.sessionID, key => detect(event.sessionID, key)))
      await ctx.tool.hook("execute.after", event => guarded(event.sessionID, key => deliver(event.sessionID, key)))
      // A request that ended its turn is first compared here, when the next
      // prompt arrives, so its note lands just ahead of that prompt.
      await ctx.session.hook("prompt", event => event.delivery === "steer" ? guarded(event.sessionID, async key => {
        await detect(event.sessionID, key)
        await deliver(event.sessionID, key)
      }) : undefined)
    },
  }
}
