// Pure types, formatting helpers, tool normalization, and daemon item projection for the Gemini lead plugin.
import { Usage, type Message, type SystemPart, type TextRequest } from "@opencode/ai/effect"
import type { Plugin } from "@opencode/plugin"
import { createHash } from "node:crypto"
import { HARNESS_MACHINE, type HarnessItem } from "@opencode-kit/core/capabilities"
import type { AccountMonitor } from "./account-watch.ts"
import { AcpRpcError, AcpUncertainError } from "./acp/client.ts"
import type { Params } from "./acp/connection.ts"
import { omitted } from "./attachments.ts"
import { CompactionError, type ChatOptions, type Launch, type LeadChat } from "./chat.ts"
import { nativeResult } from "./inputs.ts"
import { isDaemon, type BuiltinCall } from "./step-writer.ts"
import type { LeadTool } from "./tool-server.ts"

export type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
export type SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>

export interface ProcessLifetimePolicy {
  /** How long a quiet, idle agy process stays alive before retiring. */
  readonly idleMs: number
  /** Soft cap on live agy processes: opening beyond it retires the oldest idle chats first without interrupting busy ones. */
  readonly maxProcesses: number
}

export interface GeminiLeadOptions extends ProcessLifetimePolicy {
  /** Resolved for each chat directory, so a missing agy or workspace conflict fails that chat instead of the plugin.
   * `profile` names the chat's own profile folder and is the same for each of its launches. */
  readonly launch: (directory: string, profile: string) => Launch
  /** agy 1.6.4 abandons a call to a session MCP server after 180 seconds. */
  readonly receiptMs?: number
  /** How long an unloaded instance waits for the next one before it gives up the turns it still holds (tests only). */
  readonly successorMs?: number
  /** Optional overrides for prompt budgeting and staged delivery (tests only; production uses defaults). */
  readonly contextLimit?: number
  readonly maxStepBytes?: number
  readonly maxToolResultBytes?: number
  readonly stagingTimeoutMs?: number
  readonly steerReadMs?: number
  /** Explicit model selector for `kind: "generate"` requests (such as `/goal`'s reviewer). When omitted, uses `account-routing`. */
  readonly generateModel?: (sessionID: string) => Promise<{ readonly providerID: string; readonly id: string } | undefined>
  /** Optional Antigravity account monitor used to retire idle processes and start fresh sessions on account switches. */
  readonly createAccountMonitor?: () => AccountMonitor
}

/** Calls from before this agy process whose results it may still have to hear. */
export type DueCalls = Pick<ChatOptions, "receipted" | "unheard">

export const NOT_SEEN = "Antigravity has not seen everything in this chat yet, and compacting now would lose that part. Send a message, let it answer, then compact again"
export const notSeen = () => new CompactionError(NOT_SEEN, "Antigravity had not seen everything in the chat")

/** For the log: other errors can carry text from agy or the chat, so only their kind and code are named. */
export const acpFailure = (error: unknown) => {
  if (error instanceof AcpRpcError) return `Antigravity answered with error ${error.code}`
  if (error instanceof AcpUncertainError) return "Antigravity did not answer"
  return "an unexpected error"
}

export const compactionFailure = (error: unknown) =>
  error instanceof CompactionError ? error.logged : acpFailure(error)

export const ZERO_USAGE = Usage.make({ inputTokens: 0, nonCachedInputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 })

/** agy describes these itself. */
const SUPPLIED_BY_AGY = new Set(["core/date", "core/environment"])
const COMMAND_SHOWN = 200

export function formatGenerateMessage(message: Message): string {
  const parts: string[] = []
  for (const part of message.content) {
    if (part.type === "text") {
      if (part.text.trim() !== "") parts.push(part.text)
    } else if (part.type === "tool-call") {
      parts.push(`[Tool call ${part.name}: ${JSON.stringify(part.input)}]`)
    } else if (part.type === "tool-result") {
      parts.push(`[Tool result ${part.name}: ${nativeResult(part.result).text}]`)
    } else if (part.type === "media") {
      parts.push(omitted(part, "media omitted in text-only generation"))
    }
  }
  return parts.join("\n")
}

export function formatGeneratePrompt(messages: readonly Message[]): string {
  if (messages.length === 0) return ""
  const prior = messages.slice(0, -1).map(message => {
    const body = formatGenerateMessage(message)
    return body === "" ? "" : `[${message.role}]\n${body}`
  }).filter(Boolean)
  const request = formatGenerateMessage(messages.at(-1)!)
  if (prior.length === 0) return request
  return `<conversation_transcript>\n${prior.join("\n\n")}\n</conversation_transcript>\n\n${request}`
}

/** OpenCode's instructions without its own system prompt, which is the first part. agy keeps the one Google gave it. An
 * agent with a prompt of its own has that in the first part instead, and it does reach agy. */
export function instructionsOf(system: readonly SystemPart[], agentPrompt?: string): string {
  const texts = (agentPrompt === undefined || agentPrompt === "" ? system.slice(1) : system).flatMap(part => {
    const listed = (part.metadata as { experimental?: { instructions?: { key: string; text: string }[] } } | undefined)?.experimental?.instructions
    return listed === undefined ? [part.text] : listed.filter(item => !SUPPLIED_BY_AGY.has(item.key)).map(item => item.text)
  })
  return texts.length === 0 ? "" : `<opencode-instructions>\nThe user's standing instructions for this chat, from OpenCode.\n\n${texts.join("\n\n")}\n</opencode-instructions>\n\n`
}

export function leadTools(entries: TextRequest["tools"]): LeadTool[] {
  return entries.map(entry => {
    if (!("inputSchema" in entry)) throw new Error(`The tool group ${entry.name} cannot be offered over MCP`)
    return { name: entry.name, description: entry.description, inputSchema: entry.inputSchema as Params }
  })
}

export const originOf = ({ id, input }: BuiltinCall): Pick<HarnessItem, "origin"> => typeof input.CommandLine !== "string" ? {}
  : { origin: { callID: id, command: input.CommandLine.replace(/\s+/g, " ").trim().slice(0, COMMAND_SHOWN) } }

/** agy's daemons as process ownership lists them. agy reports no process ID for a daemon, so an item carries agy's own. */
export const daemonItems = (sessionID: string, chat: LeadChat): HarnessItem[] => chat.pid === undefined ? [] : chat.running.filter(isDaemon).map(call => ({
  ref: `agy:${createHash("sha256").update(JSON.stringify([chat.pid, chat.sessionId, call.id])).digest("hex").slice(0, 12)}`,
  machine: { id: HARNESS_MACHINE }, pid: chat.pid!, started: call.startedAt, owner: sessionID, kind: "daemon", executable: call.name, stop: { method: "antigravity-process" }, ...originOf(call),
}))
