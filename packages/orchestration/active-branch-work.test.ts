import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import * as peers from "@opencode-kit/core/capabilities"
import { LEAD_OUTBOX_PREFIX } from "./lead-reporting.ts"
import { AUTO_REPORT_PREFIX, EXECUTION_PREFIX, REPORT_PREFIX, setupOrchestration } from "./orchestration.ts"
import { createSubagentKeepPlugin } from "./subagent-keep.ts"
import { BACKGROUND_PREFIX } from "./orchestration-work.ts"

const disposers: Array<() => void | Promise<void>> = []
const use = (dispose: () => void | Promise<void>) => { disposers.push(dispose); return dispose }
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose()
})

type SessionData = {
  id: string
  parentID?: string
  agent?: string
  title?: string
  time: { created: number; updated: number; busy?: number; idle?: number }
  model?: { providerID: string; id: string }
}

type ExecutionEvent = {
  id: string
  type: "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted"
  created: number
  durable: { seq: number }
  data: { sessionID: string }
}

function makeMockCtx(options: { directory: string; orchestration: boolean }) {
  const storage = new Map<string, unknown>()
  const sessions = new Map<string, SessionData>()
  const histories = new Map<string, unknown[]>()
  const subscribers: Array<{ push: (event: ExecutionEvent) => void; close: () => void }> = []

  const setSession = (session: SessionData) => { sessions.set(session.id, session) }
  const setHistory = (id: string, history: unknown[]) => { histories.set(id, history) }

  const ctx = {
    location: { directory: options.directory },
    options: {
      agents: ["expert-a"],
      providers: {},
      tick: 3600,
      ...(options.orchestration ? { orchestration: true, leadReports: "explicit" as const } : {}),
    },
    storage: {
      get: async (key: string) => structuredClone(storage.get(key)),
      set: async (key: string, value: unknown) => { storage.set(key, structuredClone(value)) },
      remove: async (key: string) => { storage.delete(key) },
      scan: async ({ prefix }: { prefix: string }) => ({
        entries: [...storage.entries()]
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, value]) => ({ key, value: structuredClone(value) })),
      }),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        const found = sessions.get(sessionID)
        if (found === undefined) throw Object.assign(new Error(`missing ${sessionID}`), { _tag: "SessionNotFoundError" })
        return structuredClone(found)
      },
      context: async ({ sessionID }: { sessionID: string }) => structuredClone(histories.get(sessionID) ?? []),
      hook: async () => {},
      synthetic: async () => {},
      interrupt: async () => {},
      generate: async () => ({ tokens: { cache: { read: 0, write: 0 } } }),
    },
    tool: {
      transform: async () => {},
      hook: async () => {},
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal }) => {
        const queue: ExecutionEvent[] = []
        let wake: (() => void) | undefined
        let closed = false
        const close = () => { closed = true; wake?.() }
        signal?.addEventListener("abort", close, { once: true })
        subscribers.push({
          push: event => { queue.push(event); wake?.() },
          close,
        })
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

  const emit = async (event: ExecutionEvent) => {
    for (const sub of subscribers) sub.push(event)
    await new Promise(resolve => setTimeout(resolve, 15))
  }

  return { ctx, storage, setSession, setHistory, emit }
}

test("ActiveBranchWork (orchestration mode): idle non-delegating chat is false; active execution, descendants, background work, and reports are true", async () => {
  const dir = "/orch-active-branch-test"
  const { ctx, storage, setSession, setHistory, emit } = makeMockCtx({ directory: dir, orchestration: true })
  let storeRef: Parameters<typeof setupOrchestration>[1] | undefined
  let controlsRef: Awaited<ReturnType<typeof setupOrchestration>> | undefined

  const plugin = createSubagentKeepPlugin(() => 10_000, [async runtime => {
    storeRef = runtime.store
    controlsRef = await setupOrchestration(runtime.ctx, runtime.store, runtime.isMaintenance, "owner-live", {
      isRunning: runtime.isRunning,
      isObserved: runtime.isObserved,
    })
    return { dispose: controlsRef.dispose, drop: controlsRef.drop, activeBranchWork: controlsRef.hasActiveBranchWork }
  }])

  const cleanup = await plugin.setup!(ctx)
  assert.ok(cleanup)
  use(cleanup)

  // 1. Normal idle root chat that has never delegated: must be false.
  setSession({ id: "ses_root_plain", time: { created: 100, updated: 200, busy: 150, idle: 200 } })
  setHistory("ses_root_plain", [])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_root_plain"), false)

  // 2. Running execution on self -> true; after terminal event -> false.
  await emit({ id: "ev_1", type: "session.execution.started", created: 300, durable: { seq: 1 }, data: { sessionID: "ses_root_plain" } })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_root_plain"), true)
  setSession({ id: "ses_root_plain", time: { created: 100, updated: 400, busy: 300, idle: 400 } })
  await emit({ id: "ev_2", type: "session.execution.succeeded", created: 400, durable: { seq: 2 }, data: { sessionID: "ses_root_plain" } })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_root_plain"), false)

  // 3. Uncertain post-restart busy state (busy > idle and never observed in this process) -> true.
  setSession({ id: "ses_uncertain", time: { created: 100, updated: 500, busy: 500, idle: 400 } })
  setHistory("ses_uncertain", [])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_uncertain"), true)

  // Stale running execution record from a previous process with no later idle -> true.
  setSession({ id: "ses_stale_run", time: { created: 100, updated: 500 } })
  setHistory("ses_stale_run", [])
  storage.set(`${EXECUTION_PREFIX}ses_stale_run`, { version: 1, state: "running", at: 450, seq: 1, owner: "owner-old" })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_stale_run"), true)
  // Once native session records idle >= fact.at, it is no longer uncertain.
  setSession({ id: "ses_stale_run", time: { created: 100, updated: 600, busy: 450, idle: 600 } })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_stale_run"), false)

  // 4. Active descendant (including resumed child) -> true; once completed and idle -> false.
  setSession({ id: "ses_lead", time: { created: 100, updated: 200, busy: 150, idle: 200 } })
  setSession({ id: "ses_child", parentID: "ses_lead", time: { created: 110, updated: 200, busy: 150, idle: 200 } })
  setHistory("ses_lead", [])
  setHistory("ses_child", [])
  await storeRef!.registerRoot({ sessionID: "ses_lead", agent: "build", title: "Root" })
  await storeRef!.registerChild({ sessionID: "ses_child", parentID: "ses_lead", rootID: "ses_lead", agent: "expert-a", title: "Worker" })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)

  await storeRef!.completeTask("ses_child")
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  // Reopening the child (as orchestration resume does) marks it active again -> true.
  await storeRef!.reopenTask("ses_child")
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  await storeRef!.completeTask("ses_child")
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  // 5. Uncollected background work on self (shell) -> true; once shell notice arrives -> false.
  setHistory("ses_lead", [{
    id: "msg_a1",
    type: "assistant",
    time: { created: 200 },
    content: [{ type: "tool", id: "call_sh", name: "shell", state: { status: "completed", input: { command: "npm run dev" }, metadata: { status: "running", shellID: "sh_1" } } }],
  }])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  setHistory("ses_lead", [
    {
      id: "msg_a1",
      type: "assistant",
      time: { created: 200 },
      content: [{ type: "tool", id: "call_sh", name: "shell", state: { status: "completed", input: { command: "npm run dev" }, metadata: { status: "running", shellID: "sh_1" } } }],
    },
    { id: "msg_s1", type: "synthetic", text: "done", metadata: { source: "shell", shellID: "sh_1" } },
  ])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  // Background work saved on a descendant -> true.
  storage.set(`${BACKGROUND_PREFIX}ses_child`, [{ kind: "shell", sessionID: "ses_child", shellID: "sh_c1", command: "sleep 60" }])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  storage.delete(`${BACKGROUND_PREFIX}ses_child`)
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  // 6. Harness background daemon owned by self or descendant -> true.
  const disposeHarness = use(peers.registerHarnessRuntime({
    background: () => [{
      ref: "agy:daemon1",
      machine: { id: peers.HARNESS_MACHINE },
      pid: 42,
      started: 100,
      owner: "ses_child",
      kind: "daemon",
      executable: "run_command",
      stop: { method: "antigravity-process" },
    }],
    stop: async () => "stopped",
    hold: () => undefined,
    handoffBlockers: () => [],
    settle: async () => false,
  }))
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  disposeHarness()
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  // 7. Pending reports: resume report, explicit parent report, automatic report -> all true.
  storage.set(`${REPORT_PREFIX}ses_child`, { version: 1, sessionID: "ses_child", inputID: "m1", text: "go", recipients: [], result: null })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  storage.delete(`${REPORT_PREFIX}ses_child`)
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  storage.set(`${LEAD_OUTBOX_PREFIX}ses_child/abc`, { version: 1, sender: "ses_child", parent: "ses_lead", id: "m2", kind: "deliverable", text: "ready" })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  storage.delete(`${LEAD_OUTBOX_PREFIX}ses_child/abc`)
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  storage.set(`${AUTO_REPORT_PREFIX}ses_child/m3`, { version: 1, sessionID: "ses_child", inputID: "m3", text: "auto", recipients: [], result: null, automatic: true })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), true)
  storage.delete(`${AUTO_REPORT_PREFIX}ses_child/m3`)
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_lead"), false)

  // 8. Plugin disposal removes the ActiveBranchWork registration.
  await cleanup()
  setSession({ id: "ses_uncertain", time: { created: 100, updated: 500, busy: 500, idle: 400 } })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_uncertain"), false)
})

test("ActiveBranchWork (non-orchestration mode): detects running self, uncertain busy, and background work, and disposes cleanly", async () => {
  const dir = "/keep-only-active-branch-test"
  const { ctx, setSession, setHistory, emit } = makeMockCtx({ directory: dir, orchestration: false })
  const plugin = createSubagentKeepPlugin(() => 10_000)
  const cleanup = await plugin.setup!(ctx)
  assert.ok(cleanup)
  use(cleanup)

  setSession({ id: "ses_simple", time: { created: 100, updated: 200, busy: 150, idle: 200 } })
  setHistory("ses_simple", [])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_simple"), false)

  await emit({ id: "ev_10", type: "session.execution.started", created: 300, durable: { seq: 1 }, data: { sessionID: "ses_simple" } })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_simple"), true)
  setSession({ id: "ses_simple", time: { created: 100, updated: 350, busy: 300, idle: 350 } })
  await emit({ id: "ev_11", type: "session.execution.succeeded", created: 350, durable: { seq: 2 }, data: { sessionID: "ses_simple" } })
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_simple"), false)

  setHistory("ses_simple", [{
    id: "msg_a2",
    type: "assistant",
    time: { created: 350 },
    content: [{ type: "tool", id: "call_sub", name: "subagent", state: { status: "completed", input: { agent: "expert-a" }, metadata: { status: "running", sessionID: "ses_bg_child" } } }],
  }])
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_simple"), true)

  await cleanup()
  assert.equal(await peers.hasActiveBranchWork(dir, "ses_simple"), false)
})
