import type { Plugin } from "@opencode/plugin"
import { cachePolicy, unlisted } from "@opencode-kit/core/model-policy"
import { createMessageID, formatDuration } from "@opencode-kit/core/runtime"

export const label = "Elapsed time (OpenCode local plugin)"
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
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
    },
  }
}
