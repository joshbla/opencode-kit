import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

export const threshold = 333_333
export const interval = 25_000
export const label = "Context checkpoint (OpenCode local plugin)"
export type Checkpoint = { version: 1; afterID: string; text: string; delivered: boolean }

export function contextTokens(tokens: { input: number; cache: { read: number; write: number } }): number | undefined {
  const values = [tokens.input, tokens.cache.read, tokens.cache.write]
  if (!values.every(value => Number.isSafeInteger(value) && value >= 0)) return undefined
  const total = values.reduce((sum, value) => sum + value, 0)
  return total > 0 && Number.isSafeInteger(total) ? total : undefined
}

// Conversations should typically end near a third of the model's context
// window, so sizes are reported against that target first.
export const targetShare = 1 / 3

function capacity(tokens: number, limit: number | undefined): number | undefined {
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0 && tokens <= limit ? limit : undefined
}

export function share(tokens: number, limit: number | undefined): number | undefined {
  const value = capacity(tokens, limit)
  return value === undefined ? undefined : Math.round(tokens / value * 100)
}

export function targetPercent(tokens: number, limit: number | undefined): number | undefined {
  const value = capacity(tokens, limit)
  return value === undefined ? undefined : Math.round(tokens / (value * targetShare) * 100)
}

/** The size at which the handoff advisory is due: the target when capacity is known, otherwise the fixed threshold. */
export function advisoryAt(tokens: number, limit: number | undefined): number {
  const value = capacity(tokens, limit)
  return value === undefined ? threshold : value * targetShare
}

function percentage(tokens: number, limit: number | undefined): string {
  const target = targetPercent(tokens, limit)
  return target === undefined ? ""
    : ` (${target}% of a typical conversation length, about a third of the model's context window; ${share(tokens, limit)}% of the full window)`
}

function subject(audience: "conversation" | "subagent"): string {
  return audience === "subagent" ? "This subagent session" : "This conversation"
}

export function reminder(tokens: number, limit: number | undefined, audience: "conversation" | "subagent"): string {
  const advice = audience === "subagent"
    ? "When a natural handoff point arrives, use your next report to the parent agent to briefly state what is complete, what remains, and whether continuing here or handing off to a fresh subagent session makes more sense. Do not abandon an operation midway."
    : "When a natural handoff point arrives, briefly tell the user whether finishing here or starting a fresh session makes more sense."
  return `${label}: ${subject(audience)} has reached approximately ${tokens.toLocaleString("en-US")} tokens of context${percentage(tokens, limit)}, around where conversations typically end. This is a strong suggestion, not a limit: about half of conversations run somewhat past it, so finish the work in progress normally. Larger context increases usage and cost. ${advice}`
}

export function milestoneNote(tokens: number, limit: number | undefined, audience: "conversation" | "subagent"): string {
  return `${label}: ${subject(audience)} is at approximately ${tokens.toLocaleString("en-US")} tokens of context${percentage(tokens, limit)}.`
}

export async function readCheckpoint(path: string): Promise<Checkpoint | undefined> {
  let text: string
  try { text = await readFile(path, "utf8") } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  const value = JSON.parse(text) as Checkpoint
  if (value.version !== 1 || typeof value.afterID !== "string" || typeof value.text !== "string" || typeof value.delivered !== "boolean") {
    throw new Error("Invalid context checkpoint state")
  }
  return value
}

export async function saveCheckpoint(path: string, value: Checkpoint): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${crypto.randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(value), { mode: 0o600 })
  await rename(temp, path)
}
