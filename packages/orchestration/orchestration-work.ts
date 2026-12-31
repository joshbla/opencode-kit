import type { Plugin } from "@opencode/plugin"
import type { SessionIdleBackground } from "@opencode/plugin/promise/session"

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
export const BACKGROUND_PREFIX = "orchestration/background/"

/** `startedAt` is the requesting message's creation time; null when the job is known only from an idle snapshot. */
export type BackgroundWork =
  | { kind: "shell"; sessionID: string; shellID: string; command: string; startedAt: number | null }
  | { kind: "subagent"; sessionID: string; childSessionID: string }
  | { kind: "image"; sessionID: string; path: string }

/** Native shell results survive reload and precede the next model/tool call.
 * A completed tool may still own a running background process. Its terminal
 * synthetic must enter history before that process ceases to block completion. */
export function backgroundWork(sessionID: string, history: History, idle: readonly SessionIdleBackground[], completed: ReadonlySet<string>): BackgroundWork[] {
  const shells = new Map<string, { command: string; startedAt: number | null }>()
  const ended = new Set<string>()
  const children = new Set<string>()
  const delivered = new Set<string>()
  for (const message of history) {
    if (message.type === "synthetic" && message.metadata?.source === "shell" && typeof message.metadata.shellID === "string")
      ended.add(message.metadata.shellID)
    if (message.type === "synthetic" && message.metadata?.source === "subagent" && typeof message.metadata.childID === "string") {
      children.delete(message.metadata.childID)
      delivered.add(message.metadata.childID)
    }
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type !== "tool" || part.state.status !== "completed") continue
      const metadata = part.state.metadata
      if (part.name === "subagent" && typeof metadata?.sessionID === "string") {
        if (metadata.status === "running") { children.add(metadata.sessionID); delivered.delete(metadata.sessionID) }
        if (metadata.status === "completed" || metadata.status === "cancelled" || metadata.status === "error") {
          children.delete(metadata.sessionID); delivered.add(metadata.sessionID)
        }
      }
      if (part.name !== "shell") continue
      if (metadata?.status !== "running" || typeof metadata.shellID !== "string") continue
      const command = (part.state.input as { command?: unknown }).command
      shells.set(metadata.shellID, { command: typeof command === "string" ? command : "background shell", startedAt: message.time.created })
    }
  }
  const other: BackgroundWork[] = []
  for (const job of idle) {
    // Descendants each have their own history and execution checks. Aggregated
    // ancestor snapshots are deliberately not treated as live child status.
    if (job.sessionID !== sessionID) continue
    if (job.kind === "shell" && !shells.has(job.shellID)) shells.set(job.shellID, { command: job.command, startedAt: null })
    if (job.kind === "subagent" && !delivered.has(job.childSessionID)) children.add(job.childSessionID)
    if (job.kind === "image") other.push({ kind: "image", sessionID, path: job.path })
  }
  return [
    ...[...shells].filter(([id]) => !ended.has(id)).map(([shellID, shell]): BackgroundWork => ({ kind: "shell", sessionID, shellID, ...shell })),
    ...[...children].filter(id => !completed.has(id)).map((childSessionID): BackgroundWork => ({ kind: "subagent", sessionID, childSessionID })),
    ...other]
}

/** Work as an idle snapshot, so it stays known once a compaction hides the calls that started it. */
export function snapshot(work: readonly BackgroundWork[]): SessionIdleBackground[] {
  return work.map(item => ({ ...item, ...(item.kind === "subagent" ? { agent: "", description: "" } : item.kind === "image" ? { model: "" } : {}) }) as SessionIdleBackground)
}

const PREVIEW = 160

/** A long command as one short line with its full length; a short one unchanged. */
function preview(command: string): { command: string; commandLength?: number } {
  if (command.length <= PREVIEW) return { command }
  // Never end on half of a surrogate pair.
  const text = command.slice(0, PREVIEW).replace(/[\uD800-\uDBFF]$/, "").replace(/\s+/g, " ").trimEnd()
  return { command: `${text}...`, commandLength: command.length }
}

/** Work for a compact status. `listed` drops the command, because the owner's own entry in the same output shows it. */
export function compactWork(work: BackgroundWork, listed: boolean) {
  if (work.kind !== "shell") return work
  const { command, ...job } = work
  return listed ? job : { ...job, ...preview(command) }
}

export function describeBackground(work: BackgroundWork): string {
  if (work.kind === "shell") return `${work.sessionID}: background shell ${work.shellID} (${preview(work.command).command})`
  if (work.kind === "subagent") return `${work.sessionID}: background subagent ${work.childSessionID} is running or its result is awaiting delivery`
  return `${work.sessionID}: background image ${work.path}`
}
