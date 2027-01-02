import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { cachePolicy, unlisted } from "@opencode-kit/core/model-policy"
import { GEMINI_LEAD_PROVIDER } from "@opencode-kit/core/provider-capabilities"
import { createMessageID, formatDuration } from "@opencode-kit/core/runtime"

export const label = "Elapsed time (OpenCode local plugin)"
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type RequestMessages = SessionContext["messages"]
const timestampOpening = "<ADDITIONAL_METADATA>\nThe current local time is: "
/** `threshold` (milliseconds) replaces the per-model thresholds in core's model-policy.ts. */
export type ElapsedTimeOptions = { threshold?: number; timeZone: string }

export function duration(milliseconds: number): string {
  return formatDuration(milliseconds, "compact-hm")
}

export function moment(epoch: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, weekday: "long", year: "numeric", month: "long", day: "numeric",
    hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(epoch)
}

export function note(previous: number, now: number, timeZone: string): string {
  return `${label}: It has been ${duration(now - previous)} since the last response in this conversation (${moment(previous, timeZone)}). ` +
    `The current local time is ${moment(now, timeZone)}.`
}

/** The label Desktop shows for the collapsed note, so the pause is visible without expanding it. */
export function description(previous: number, now: number): string {
  return `Elapsed time · ${duration(now - previous)} since last response`
}

/** When the agent's last run ended. V2 closes every run with an idle entry, and
 * the history omits an unfinished response, so anything after the latest idle
 * entry means work is still in progress and is never reported as a gap. */
export function lastActivity(messages: History): number | undefined {
  const last = messages.at(-1)
  return last?.type === "idle" ? last.time.created : undefined
}

/** The threshold in milliseconds for the model that gave the last response, whose cache is the one that may still be warm.
 * The session's selected model can already be a different one. */
export function thresholdFor(messages: History): number {
  const last = messages.findLast(entry => entry.type === "assistant")
  return (last?.type === "assistant" ? cachePolicy(last.model) : unlisted).elapsedSeconds * 1000
}

const isoFormatters = new Map<string, Intl.DateTimeFormat>()

function isoFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = isoFormatters.get(timeZone)
  if (formatter !== undefined) return formatter
  if (isoFormatters.size >= 32) isoFormatters.clear()
  formatter = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset" })
  isoFormatters.set(timeZone, formatter)
  return formatter
}

/** `YYYY-MM-DDTHH:mm:ss±HH:MM`, with the offset that applied in `timeZone` at `epoch`. */
export function isoLocalMoment(epoch: number, timeZone: string): string {
  const parts = Object.fromEntries(isoFormatter(timeZone).formatToParts(epoch).map(part => [part.type, part.value]))
  const hour = parts.hour === "24" ? "00" : parts.hour
  const offset = parts.timeZoneName === "GMT" || parts.timeZoneName === "UTC"
    ? "+00:00"
    : parts.timeZoneName.replace(/^(?:GMT|UTC)/, "").replace("\u2212", "-")
  return `${parts.year}-${parts.month}-${parts.day}T${hour}:${parts.minute}:${parts.second}${offset}`
}

/** The same block Antigravity adds to each user turn. */
export function messageTimestampBlock(created: number, timeZone: string): string {
  return `${timestampOpening}${isoLocalMoment(created, timeZone)}.\n</ADDITIONAL_METADATA>`
}

/** Creation times of the messages the user sent, by ID. Synthetic messages are left out. */
export function userMessageTimes(history: History): Map<string, number> {
  return new Map(history.flatMap(entry => entry.type === "user" && Number.isFinite(entry.time.created)
    ? [[entry.id, entry.time.created] as const] : []))
}

/** Returns the request messages with a timestamp on each one listed in `times`, leaving the input unchanged. */
export function attachMessageTimestamps(messages: RequestMessages, times: ReadonlyMap<string, number>, timeZone: string): RequestMessages {
  return messages.map(message => {
    if (message.role !== "user" || message.id === undefined) return message
    const created = times.get(message.id)
    if (created === undefined) return message
    const block = messageTimestampBlock(created, timeZone)
    const last = message.content.at(-1)
    if (last?.type === "text" && last.text.trimEnd().endsWith(block)) return message
    // Extending the last text part keeps the blank line: some providers join adjacent text parts with no separator.
    if (last?.type === "text")
      return { ...message, content: [...message.content.slice(0, -1),
        { ...last, text: last.text.trim() === "" ? block : `${last.text}\n\n${block}` }] }
    return { ...message, content: [...message.content, { type: "text", text: block }] }
  })
}

export function createElapsedTimePlugin(options: ElapsedTimeOptions): Plugin.Plugin {
  return {
    id: "local.elapsed-time",
    async setup(ctx) {
      const warned = new Set<string>()
      // The note is saved just ahead of the new prompt and delivered with it. A
      // queued prompt is skipped: V2 promotes queued input one item at a time, so
      // the note would get a model step of its own.
      await ctx.session.hook("prompt", async event => {
        if (event.delivery !== "steer") return
        try {
          const history = await ctx.session.context({ sessionID: event.sessionID })
          const previous = lastActivity(history)
          const now = Date.now()
          const threshold = options.threshold === undefined ? thresholdFor(history) : options.threshold
          if (previous === undefined || now - previous < threshold) return
          await ctx.session.synthetic({ sessionID: event.sessionID, id: createMessageID(),
            text: note(previous, now, options.timeZone), description: description(previous, now), resume: false })
        } catch {
          // Never block or fail the user's prompt over a missing time note.
          if (warned.has(event.sessionID)) return
          warned.add(event.sessionID)
          console.warn(`Elapsed-time note unavailable for ${event.sessionID}; work continues.`)
        }
      })

      const timestampWarned = new Set<string>()
      const attach = async (event: Pick<SessionContext, "sessionID" | "model" | "messages">) => {
        // Antigravity adds its own timestamp to every turn.
        if (event.model.providerID === GEMINI_LEAD_PROVIDER) return
        try {
          if (!event.messages.some(message => message.role === "user" && message.id !== undefined)) return
          const history = await ctx.session.context({ sessionID: event.sessionID })
          event.messages = attachMessageTimestamps(event.messages, userMessageTimes(history), options.timeZone)
        } catch {
          if (timestampWarned.has(event.sessionID)) return
          timestampWarned.add(event.sessionID)
          console.warn(`Message timestamps unavailable for ${event.sessionID}; work continues.`)
        }
      }
      // Every request kind that replays the conversation must send the same bytes, or it misses the prompt cache.
      await ctx.session.hook("context", attach)
      await ctx.session.hook("generate", attach)
      await ctx.session.hook("compaction", attach)
    },
  }
}
