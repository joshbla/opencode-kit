import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, test, type TestContext } from "node:test"
import { Message, type TextRequest } from "@opencode/ai/effect"
import * as peers from "@opencode-kit/core/capabilities"
import { GEMINI_LEAD_PROVIDER } from "@opencode-kit/core/provider-capabilities"
import type { AccountMonitor, AccountState } from "./account-watch.ts"
import { createGeminiLeadPlugin } from "./plugin.ts"
import { SESSION_HEADER, type StepHandler } from "./provider-package.ts"
import type { SessionRecord } from "./sync/record.ts"

const FAKE_AGY_SCRIPT = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
let msgSeq = 0;
let currentTokens = 120000;
let held = null;
const prompts = [];
rl.on("line", line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, _meta: { antigravity: { systemPrompt: { append: true } } } } } });
  }
  const configOptions = [
    { id: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }] },
    { id: "thought_level", currentValue: "high", options: [{ value: "high" }] },
    { id: "mode", currentValue: "default", options: [{ value: "default" }] },
  ];
  if (method === "session/new") {
    return send({ jsonrpc: "2.0", id, result: { sessionId: "acp_1", configOptions } });
  }
  if (method === "session/set_config_option") {
    return send({ jsonrpc: "2.0", id, result: { configOptions } });
  }
  if (method === "session/cancel") {
    if (held !== null) {
      const done = held;
      held = null;
      send({ jsonrpc: "2.0", id: done.id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (method === "session/prompt") {
    const text = (params.prompt || []).map(b => b.text || "").join("\\n");
    prompts.push(text);
    const sid = params.sessionId;
    if (text.startsWith("/compact")) {
      if (text.includes("[FAIL_COMPACT]")) {
        return send({ jsonrpc: "2.0", id, error: { code: -32000, message: "compact boom" } });
      }
      if (text.includes("[NO_SHRINK]")) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: currentTokens + 500, _meta: { antigravity: { turnUsage: { inputTokens: 1000, cachedReadTokens: currentTokens - 1000, cachedWriteTokens: 0, outputTokens: 500, thoughtTokens: 0, totalTokens: currentTokens + 500 } } } } } });
        return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      }
      const finish = () => {
        const before = currentTokens;
        const after = 20000;
        currentTokens = after;
        const mid = "acp_msg_compacted_" + (++msgSeq);
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: before + 500, _meta: { antigravity: { turnUsage: { inputTokens: 1000, cachedReadTokens: before - 1000, cachedWriteTokens: 0, outputTokens: 500, thoughtTokens: 0, totalTokens: before + 500 } } } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: after + 500, _meta: { antigravity: { turnUsage: { inputTokens: after + 1000, cachedReadTokens: before - 1000, cachedWriteTokens: 0, outputTokens: 1000, thoughtTokens: 0, totalTokens: before + after + 1000 } } } } } });
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: mid, content: { type: "text", text: "Compacted." } } } });
        send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      };
      if (text.includes("[DELAY_COMPACT]")) {
        setTimeout(finish, 80);
        return;
      }
      return finish();
    }
    if (text.includes("[HOLD_TURN]")) {
      held = { id, sid };
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: "acp_msg_hold", content: { type: "text", text: "Working..." } } } });
      return;
    }
    const tokenMatch = /\\[TOKENS=(\\d+)\\]/.exec(text);
    if (tokenMatch) currentTokens = Number(tokenMatch[1]);
    const mid = "acp_msg_" + (++msgSeq);
    if (!text.includes("[NO_USAGE]")) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: currentTokens + 500, _meta: { antigravity: { turnUsage: { inputTokens: currentTokens, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 500, thoughtTokens: 0, totalTokens: currentTokens + 500 } } } } } });
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", messageId: mid, content: { type: "text", text: "Reply:" + prompts.length + ":" + text } } } });
    return send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
});
`

const cleanups: Array<() => Promise<void> | void> = []
const track = <T extends () => Promise<void> | void>(fn: T) => { cleanups.push(fn); return fn }
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

interface HarnessEvent {
  type: string
  data: Record<string, unknown>
}

async function setupPlugin(options: {
  initialAccount?: AccountState
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gemini-compact-live-"))
  track(() => rmSync(dir, { recursive: true, force: true }))

  const storage = new Map<string, unknown>()
  const histories = new Map<string, unknown[]>()
  const sessionModels = new Map<string, { providerID: string; id: string }>()
  const sessionDirs = new Map<string, string>()
  const subscribers: Array<{ push: (ev: HarnessEvent) => void; close: () => void }> = []
  let contextHook: ((event: { sessionID: string; agent: string; system: unknown[]; model: { providerID: string } }) => Promise<void>) | undefined
  let providerSettings: Record<string, unknown> | undefined
  let launches = 0

  let accountState: AccountState = options.initialAccount ?? { kind: "signed-in", account: "alice@example.com" }
  const accountListeners = new Set<(state: AccountState) => void>()
  const monitor: AccountMonitor = {
    current: async () => accountState,
    subscribe: listener => {
      accountListeners.add(listener)
      return () => { accountListeners.delete(listener) }
    },
    close: () => { accountListeners.clear() },
  }

  const plugin = createGeminiLeadPlugin({
    idleMs: 60_000,
    maxProcesses: 4,
    successorMs: 200,
    launch: () => {
      launches++
      return {
        command: "fake-agy",
        launcher: [process.execPath, "-e", FAKE_AGY_SCRIPT],
        graceMs: 500,
      }
    },
    createAccountMonitor: () => monitor,
  })

  const ctx = {
    location: { directory: dir },
    options: {},
    storage: {
      get: async (key: string) => structuredClone(storage.get(key)),
      set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) },
      remove: async (key: string) => { storage.delete(key) },
    },
    provider: {
      transform: async (fn: (editor: { add: (entry: { info: { settings: Record<string, unknown> } }) => void }) => void) => {
        fn({ add: entry => { providerSettings = entry.info.settings } })
      },
    },
    agent: {
      get: async () => ({ data: { system: "" } }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        location: { directory: sessionDirs.get(sessionID) ?? dir },
        model: sessionModels.get(sessionID) ?? { providerID: GEMINI_LEAD_PROVIDER, id: "gemini-4-neon" },
      }),
      context: async ({ sessionID }: { sessionID: string }) => structuredClone(histories.get(sessionID) ?? []),
      hook: async (kind: string, fn: unknown, filter?: { providerID?: string }) => {
        if (kind === "context" && filter?.providerID === GEMINI_LEAD_PROVIDER) {
          contextHook = fn as typeof contextHook
        }
      },
      synthetic: async () => {},
      form: { get: async () => ({ state: { status: "pending" } }) },
    },
    tool: { hook: async () => {} },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal }) => {
        const queue: HarnessEvent[] = []
        let wake: (() => void) | undefined
        let closed = false
        const close = () => { closed = true; wake?.() }
        signal?.addEventListener("abort", close, { once: true })
        subscribers.push({ push: ev => { queue.push(ev); wake?.() }, close })
        return {
          [Symbol.asyncIterator]() {
            return {
              async next() {
                while (queue.length === 0 && !closed) {
                  await new Promise<void>(resolve => { wake = resolve })
                  wake = undefined
                }
                if (queue.length > 0) return { value: queue.shift()!, done: false }
                return { value: undefined, done: true }
              },
            }
          },
        }
      },
    },
  } as never

  const dispose = await plugin.setup!(ctx)
  assert.ok(dispose)
  track(async () => { await dispose() })
  assert.ok(providerSettings)
  const handlers = (globalThis as Record<symbol, Map<string, StepHandler> | undefined>)[Symbol.for("local.gemini-lead.handlers")]
  const stepHandler = handlers?.get(String(providerSettings.instance))
  assert.ok(stepHandler)

  const emitEvent = async (ev: HarnessEvent) => {
    for (const sub of subscribers) sub.push(ev)
    await new Promise(resolve => setTimeout(resolve, 10))
  }

  let msgCounter = 0
  async function runTurn(sessionID: string, userText: string, extra?: { appendAssistant?: boolean; messages?: Message[]; signal?: AbortSignal }) {
    await contextHook!({ sessionID, agent: "build", system: [{ type: "text", text: "base" }, { type: "text", text: "standing rules" }], model: { providerID: GEMINI_LEAD_PROVIDER } })
    const userId = `msg_u_${++msgCounter}`
    const prior = histories.get(sessionID) ?? []
    const nextHistory = [...prior, { id: userId, type: "user", text: userText, time: { created: Date.now() } }]
    histories.set(sessionID, nextHistory)
    const requestMessages = extra?.messages ?? [
      ...prior.flatMap(entry => {
        const item = entry as { id: string; type: string; text?: string; content?: Array<{ type: string; text?: string }> }
        if (item.type === "user") return [Message.make({ id: item.id, role: "user", content: [{ type: "text", text: item.text ?? "" }] })]
        if (item.type === "assistant") {
          const text = (item.content ?? []).filter(p => p.type === "text").map(p => p.text ?? "").join("")
          return [Message.make({ id: item.id, role: "assistant", content: [{ type: "text", text }] })]
        }
        return []
      }),
      Message.make({ id: userId, role: "user", content: [{ type: "text", text: userText }] }),
    ]
    const request = {
      messages: requestMessages,
      tools: [],
      http: { headers: { [SESSION_HEADER]: sessionID } },
    } as unknown as TextRequest
    const controller = new AbortController()
    const signal = extra?.signal ?? controller.signal
    let text = ""
    for await (const ev of stepHandler!(request, signal)) {
      if (ev.type === "text-delta") text += ev.text
    }
    if (extra?.appendAssistant !== false) {
      const assistantId = `msg_a_${++msgCounter}`
      histories.set(sessionID, [
        ...(histories.get(sessionID) ?? []),
        {
          id: assistantId,
          type: "assistant",
          model: { providerID: GEMINI_LEAD_PROVIDER, id: "gemini-4-neon" },
          finish: "stop",
          content: [{ type: "text", text }],
          time: { created: Date.now(), completed: Date.now() },
        },
        { id: `msg_idle_${++msgCounter}`, type: "idle", outcome: "completed", time: { created: Date.now() } },
      ])
    }
    return { userId, text }
  }

  return {
    dir,
    storage,
    histories,
    sessionModels,
    sessionDirs,
    launches: () => launches,
    runTurn,
    emitEvent,
    setAccount: (next: AccountState, notify = false) => {
      accountState = next
      if (notify) for (const listener of accountListeners) listener(next)
    },
    recordOf: (sessionID: string) => storage.get(`sessions/${sessionID}`) as SessionRecord | undefined,
  }
}

test("compactLive: skips without spawning when no live chat exists (including for retired sessions with saved records)", async () => {
  const env = await setupPlugin()
  // Seed a saved SessionRecord for a retired chat (no live LeadChat in memory).
  env.storage.set("sessions/ses_retired", {
    version: 1,
    acpSessionID: "acp_old",
    directory: env.dir,
    instructionsSent: true,
    checkpoints: [{ hash: "h1" }, { hash: "h2", messageId: "m1" }],
    handled: ["u1"],
    status: "idle",
    lastSettledMessageId: "m1",
  } satisfies SessionRecord)

  assert.deepEqual(
    await peers.compactHarnessLive("ses_missing", { focus: "keep facts" }),
    { status: "skipped", reason: "no-live-runtime" },
  )
  assert.deepEqual(
    await peers.compactHarnessLive("ses_retired", { focus: "keep facts" }),
    { status: "skipped", reason: "no-live-runtime" },
  )
  assert.equal(env.launches(), 0)
})

test("compactLive: compacts live idle session, updates latest checkpoint messageId, and serializes concurrent user prompt via manualCompactions", async () => {
  const env = await setupPlugin()
  await env.runTurn("ses_live", "First turn [TOKENS=120000]")
  const beforeRecord = env.recordOf("ses_live")
  assert.ok(beforeRecord)
  assert.equal(beforeRecord.lastSettledMessageId, "acp_msg_1")
  assert.equal(beforeRecord.checkpoints.at(-1)?.messageId, "acp_msg_1")

  // Start delayed idle compaction and immediately send a concurrent user turn.
  const compactPromise = peers.compactHarnessLive("ses_live", { focus: "[DELAY_COMPACT] Keep active plan", minTokens: 50_000 })
  await new Promise(resolve => setTimeout(resolve, 20))
  // A second concurrent compactLive while the first is in flight skips cleanly.
  assert.deepEqual(
    await peers.compactHarnessLive("ses_live", { focus: "duplicate" }),
    { status: "skipped", reason: "compaction-in-progress" },
  )

  const turnPromise = env.runTurn("ses_live", "Follow-up right after compaction")
  const compactResult = await compactPromise
  assert.deepEqual(compactResult, { status: "compacted", tokensBefore: 120_000, tokensAfter: 20_000 })

  const followUp = await turnPromise
  // Fake agy received prompts in order: (1) First turn, (2) /compact, (3) Follow-up.
  assert.match(followUp.text, /^Reply:3:Follow-up right after compaction/)

  // Verify the pre-followup checkpoint got updated to the compacted messageId (and preserved earlier checkpoints).
  const afterRecord = env.recordOf("ses_live")
  assert.ok(afterRecord)
  assert.ok(afterRecord.checkpoints.some(cp => cp.messageId === "acp_msg_compacted_2"))
  assert.equal(afterRecord.lastSettledMessageId, "acp_msg_3")
})

test("compactLive: updates latest checkpoint messageId and lastSettledMessageId cleanly without follow-up turns", async () => {
  const env = await setupPlugin()
  await env.runTurn("ses_cp", "Turn one [TOKENS=110000]")
  const before = env.recordOf("ses_cp")!
  const beforeCount = before.checkpoints.length
  assert.equal(before.checkpoints.at(-1)?.messageId, "acp_msg_1")

  const result = await peers.compactHarnessLive("ses_cp", { focus: "Keep plan", minTokens: 50_000 })
  assert.deepEqual(result, { status: "compacted", tokensBefore: 110_000, tokensAfter: 20_000 })

  const after = env.recordOf("ses_cp")!
  assert.equal(after.checkpoints.length, beforeCount)
  assert.equal(after.checkpoints.at(-1)?.messageId, "acp_msg_compacted_2")
  assert.equal(after.lastSettledMessageId, "acp_msg_compacted_2")
  // Post-compaction context is now 20,000, so a repeat check with minTokens 50,000 skips.
  assert.deepEqual(
    await peers.compactHarnessLive("ses_cp", { focus: "Keep plan", minTokens: 50_000 }),
    { status: "skipped", reason: "below-threshold" },
  )
})

test("compactLive: skips on below-threshold, no-usage, unseen-history, busy, account-switched, and compaction failure", async (t: TestContext) => {
  const warn = t.mock.method(console, "warn", () => {})
  const env = await setupPlugin()

  // Below minTokens threshold.
  await env.runTurn("ses_small", "Small chat [TOKENS=10000]")
  assert.deepEqual(
    await peers.compactHarnessLive("ses_small", { focus: "Keep facts", minTokens: 50_000 }),
    { status: "skipped", reason: "below-threshold" },
  )

  // No usage observed on live chat.
  await env.runTurn("ses_nousage", "No usage [NO_USAGE]")
  assert.deepEqual(
    await peers.compactHarnessLive("ses_nousage", { focus: "Keep facts" }),
    { status: "skipped", reason: "no-usage" },
  )

  // Unseen history after last settled Gemini reply (e.g. non-waking synthetic notice).
  await env.runTurn("ses_unseen", "Normal turn [TOKENS=100000]")
  env.histories.set("ses_unseen", [
    ...(env.histories.get("ses_unseen") ?? []),
    { id: "msg_syn_new", type: "synthetic", text: "Unseen notice", time: { created: Date.now() } },
  ])
  assert.deepEqual(
    await peers.compactHarnessLive("ses_unseen", { focus: "Keep facts", minTokens: 50_000 }),
    { status: "skipped", reason: "unseen-history" },
  )

  // Busy (active step/turn in progress on an already-live session).
  await env.runTurn("ses_busy", "Warm up [TOKENS=100000]")
  const busyController = new AbortController()
  const heldTurn = env.runTurn("ses_busy", "Busy turn [HOLD_TURN]", { appendAssistant: false, signal: busyController.signal })
  try {
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.deepEqual(
      await peers.compactHarnessLive("ses_busy", { focus: "Keep facts" }),
      { status: "skipped", reason: "busy" },
    )
  } finally {
    busyController.abort()
    await heldTurn.catch(() => {})
  }

  // Account switched (detected via monitor.current() even before subscription fires).
  await env.runTurn("ses_acct", "Before switch [TOKENS=100000]")
  env.setAccount({ kind: "signed-in", account: "bob@example.com" }, false)
  assert.deepEqual(
    await peers.compactHarnessLive("ses_acct", { focus: "Keep facts", minTokens: 50_000 }),
    { status: "skipped", reason: "account-switched" },
  )

  // Restore account for failure tests.
  env.setAccount({ kind: "signed-in", account: "alice@example.com" }, false)
  await env.runTurn("ses_fail", "Will fail compact [TOKENS=100000]")
  assert.deepEqual(
    await peers.compactHarnessLive("ses_fail", { focus: "[FAIL_COMPACT]", minTokens: 50_000 }),
    { status: "skipped", reason: "compaction-failed" },
  )
  assert.deepEqual(
    await peers.compactHarnessLive("ses_fail", { focus: "[NO_SHRINK]", minTokens: 50_000 }),
    { status: "skipped", reason: "compaction-failed" },
  )
  assert.ok(warn.mock.callCount() >= 2)
})
