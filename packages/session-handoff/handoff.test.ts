import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import * as peers from "@opencode-kit/core/capabilities"
import { AgentCompaction } from "@opencode-kit/compaction/rpc"
import { HandoffCompletion } from "@opencode-kit/orchestration/handoff-rpc"
import { service, stopPrefix, type Chain } from "./handoff.ts"

const disposers: peers.Dispose[] = []
const use = (dispose: peers.Dispose) => { disposers.push(dispose); return dispose }
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

function makeHarness(options: {
  directory?: string
  rpcHandlers?: {
    compactionState?: (input: { sessionID: string }) => Promise<unknown>
    compactionInherit?: (input: { previousSessionID: string; sessionID: string }) => Promise<unknown>
  }
} = {}) {
  const directory = options.directory ?? "/handoff-test"
  const store = new Map<string, unknown>()
  const created: string[] = []
  const prompts: Array<{ sessionID: string; text: string }> = []
  const completed: string[] = []
  let nextSuccessor = 1

  const unavailable = () => Object.assign(new Error("unavailable"), { type: "rpc.unavailable" })

  const ctx = {
    location: { directory },
    storage: {
      get: async (key: string) => structuredClone(store.get(key)),
      set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)) },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        title: "Work chat",
        agent: "build",
        model: { providerID: "anthropic", id: "claude-opus" },
        location: { directory },
      }),
      create: async () => {
        const id = `ses_succ_${nextSuccessor++}`
        created.push(id)
        return { id }
      },
      prompt: async (input: { sessionID: string; text: string }) => { prompts.push(input) },
      context: async () => [],
      instructions: {
        entry: {
          list: async () => [],
          put: async () => {},
        },
      },
    },
    rpc: (def: unknown) => {
      if (def === HandoffCompletion) {
        return {
          complete: async ({ sessionID }: { sessionID: string }) => {
            completed.push(sessionID)
            return `complete: ${sessionID}.`
          },
        }
      }
      if (def === AgentCompaction) {
        return {
          state: async (input: { sessionID: string }) => {
            if (options.rpcHandlers?.compactionState === undefined) throw unavailable()
            return await options.rpcHandlers.compactionState(input)
          },
          inherit: async (input: { previousSessionID: string; sessionID: string }) => {
            if (options.rpcHandlers?.compactionInherit === undefined) throw unavailable()
            return await options.rpcHandlers.compactionInherit(input)
          },
        }
      }
      throw unavailable()
    },
  } as never

  const api = service(ctx, async () => {})
  return { directory, store, created, prompts, completed, ctx, api }
}

test("isHandedOff: tracks completed predecessors, reopened chats, legacy chains, and failed handoffs", async () => {
  const { directory, store, api } = makeHarness()
  use(peers.registerHandedOffSession(directory, id => api.isHandedOff(id)))

  // Unrelated chat and newly enabled active chat are not handed off.
  assert.equal(await peers.isHandedOffSession(directory, "ses_plain"), false)
  await api.command("ses_a", "2")
  assert.equal(await peers.isHandedOffSession(directory, "ses_a"), false)

  // After handoff: predecessor is handed off, active successor is not.
  await api.transfer("ses_a", "Continue from plan.", { sessionID: "ses_a" } as never)
  assert.equal(await peers.isHandedOffSession(directory, "ses_a"), true)
  assert.equal(await peers.isHandedOffSession(directory, "ses_succ_1"), false)

  // Reopening the predecessor with a user prompt clears the stop record, making it active again.
  await api.prompted("ses_a")
  assert.equal(await peers.isHandedOffSession(directory, "ses_a"), false)

  // Legacy handed-off predecessor without a stop/<id> record falls back to chain state === "completed".
  const entry = { children: [], running: [], peakConcurrency: 0 }
  const legacyChain: Chain = {
    version: 1,
    enabled: true,
    remaining: 1,
    used: 1,
    sessions: [
      { ...entry, sessionID: "ses_legacy_old", state: "completed", successor: "ses_legacy_new" },
      { ...entry, sessionID: "ses_legacy_new", state: "active" },
    ],
  }
  store.set("chain/ses_legacy_old", legacyChain)
  store.set("member/ses_legacy_old", "chain/ses_legacy_old")
  store.set("member/ses_legacy_new", "chain/ses_legacy_old")
  assert.equal(store.get(`${stopPrefix}ses_legacy_old`), undefined)
  assert.equal(await peers.isHandedOffSession(directory, "ses_legacy_old"), true)
  assert.equal(await peers.isHandedOffSession(directory, "ses_legacy_new"), false)

  // Reopening a legacy predecessor records stopped: false and makes it eligible again.
  await api.prompted("ses_legacy_old")
  assert.equal(await peers.isHandedOffSession(directory, "ses_legacy_old"), false)

  // A failed handoff is not treated as a completed handed-off predecessor.
  const failedChain: Chain = {
    version: 1,
    enabled: false,
    remaining: 1,
    used: 0,
    sessions: [{ ...entry, sessionID: "ses_failed", state: "failed", note: "oops" }],
  }
  store.set("chain/ses_failed", failedChain)
  store.set("member/ses_failed", "chain/ses_failed")
  assert.equal(await peers.isHandedOffSession(directory, "ses_failed"), false)
})

test("transfer calls peer CompactionProvider.inherit even when agent compaction is disabled", async () => {
  const { directory, api } = makeHarness()
  const inherited: Array<{ from: string; to: string }> = []
  use(peers.registerCompactionProvider(directory, {
    state: async () => ({ enabled: false, used: 0, remaining: 0 }),
    checkpointAdvice: () => undefined,
    compactOverdue: async () => false,
    inherit: async (_ctx, from, to) => { inherited.push({ from, to }) },
  }))

  await api.command("ses_a", "2")
  await api.transfer("ses_a", "Carry on.", { sessionID: "ses_a" } as never)
  assert.deepEqual(inherited, [{ from: "ses_a", to: "ses_succ_1" }])
})

test("transfer calls AgentCompaction RPC inherit unconditionally when no peer provider is registered", async () => {
  const inherited: Array<{ previousSessionID: string; sessionID: string }> = []
  const { api } = makeHarness({
    rpcHandlers: {
      compactionState: async () => ({ enabled: false, used: 0, remaining: 0 }),
      compactionInherit: async input => { inherited.push(input); return "ok" },
    },
  })

  await api.command("ses_a", "2")
  await api.transfer("ses_a", "Carry on.", { sessionID: "ses_a" } as never)
  assert.deepEqual(inherited, [{ previousSessionID: "ses_a", sessionID: "ses_succ_1" }])
})

test("transfer succeeds when no compaction plugin is loaded (rpc.unavailable) and fails on real compaction errors", async () => {
  // No peer provider and rpc.unavailable -> succeeds cleanly.
  const absent = makeHarness()
  await absent.api.command("ses_a", "2")
  await absent.api.transfer("ses_a", "No compaction plugin.", { sessionID: "ses_a" } as never)
  assert.deepEqual(absent.created, ["ses_succ_1"])

  // State read failure blocks handoff BEFORE irreversible completion.
  const badRead = makeHarness({
    directory: "/handoff-bad-read",
    rpcHandlers: {
      compactionState: async () => { throw new Error("storage offline") },
    },
  })
  await badRead.api.command("ses_b", "2")
  await assert.rejects(
    badRead.api.transfer("ses_b", "Try handoff.", { sessionID: "ses_b" } as never),
    /Nothing was handed off.*storage offline/,
  )
  assert.deepEqual(badRead.completed, [])
  assert.deepEqual(badRead.created, [])

  // Real error during inherit fails the handoff cleanly.
  const badInherit = makeHarness({
    directory: "/handoff-bad-inherit",
    rpcHandlers: {
      compactionState: async () => ({ enabled: false, used: 0, remaining: 0 }),
      compactionInherit: async () => { throw new Error("inherit disk full") },
    },
  })
  await badInherit.api.command("ses_c", "2")
  await assert.rejects(
    badInherit.api.transfer("ses_c", "Try handoff.", { sessionID: "ses_c" } as never),
    /Handoff stopped after completion.*inherit disk full/,
  )
})
