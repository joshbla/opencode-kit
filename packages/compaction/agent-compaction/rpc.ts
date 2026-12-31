import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"

/** `child` marks a sub-agent, which gets one compaction without the user turning it on. `used` counts compactions that used the allowance (agent and automatic); `remaining` is what it may still do before handing off. */
export type CompactionState = { enabled: boolean; used: number; remaining: number; latest?: string; child?: boolean }

/** The chat instruction entry present in every chat where compaction was ever turned on. */
export const instructionKey = "agent-compaction"

const session = { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false } as const

export const AgentCompaction = Rpc.define({
  id: "agent-compaction",
  methods: {
    command: {
      input: { type: "object", properties: { sessionID: { type: "string" }, argument: { type: "string" } }, required: ["sessionID", "argument"], additionalProperties: false },
      output: { type: "string" },
      errors: { refused: { type: "object", additionalProperties: false } },
    },
    /** Structured status record as JSON for the Desktop status dialog, or a plain sentence when compaction is off with no history. */
    record: {
      input: session,
      output: { type: "string" },
    },
    /** Read by the context checkpoint, which words its notes for compaction when it is on. */
    state: {
      input: session,
      output: { type: "object", properties: { enabled: { type: "boolean" }, used: { type: "number" }, remaining: { type: "number" }, latest: { type: "string" }, child: { type: "boolean" } },
        required: ["enabled", "used", "remaining"], additionalProperties: false },
    },
    /** Called by the context checkpoint after a tool call in a long overdue sub-agent. True when a compaction is on its way. */
    compactOverdue: {
      input: { type: "object", properties: { sessionID: { type: "string" }, messageID: { type: "string" } }, required: ["sessionID", "messageID"], additionalProperties: false },
      output: { type: "boolean" },
    },
    /** Called by session handoff before a successor's first prompt. */
    inherit: {
      input: { type: "object", properties: { previousSessionID: { type: "string" }, sessionID: { type: "string" } },
        required: ["previousSessionID", "sessionID"], additionalProperties: false },
      output: { type: "string" },
    },
  },
  events: {},
})

function unavailable(error: unknown): boolean {
  return error !== null && typeof error === "object" && "type" in error && error.type === "rpc.unavailable"
}

/** The chat's compaction setting; undefined when this plugin is not loaded. */
export async function compactionState(ctx: Plugin.Context, sessionID: string): Promise<CompactionState | undefined> {
  try { return await ctx.rpc(AgentCompaction).state({ sessionID }) as CompactionState }
  catch (error) { if (unavailable(error)) return undefined; throw error }
}

/** Compacts a sub-agent that let its own compaction become long overdue; false when there is nothing to do. */
export async function compactOverdue(ctx: Plugin.Context, sessionID: string, messageID: string): Promise<boolean> {
  try { return await ctx.rpc(AgentCompaction).compactOverdue({ sessionID, messageID }) as boolean }
  catch (error) { if (unavailable(error)) return false; throw error }
}

/** Gives a handoff successor its predecessor's setting; nothing to do when this plugin is not loaded. */
export async function inheritCompaction(ctx: Plugin.Context, previousSessionID: string, sessionID: string): Promise<void> {
  try { await ctx.rpc(AgentCompaction).inherit({ previousSessionID, sessionID }) }
  catch (error) { if (!unavailable(error)) throw error }
}
