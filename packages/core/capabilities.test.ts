import assert from "node:assert/strict"
import { join, relative } from "node:path"
import { afterEach, test, type TestContext } from "node:test"
import type { Plugin } from "@opencode/plugin"
import * as attention from "./user-attention.ts"
import * as peers from "./capabilities.ts"

const at = (directory: string) => ({ location: { directory } }) as Plugin.Context
const ctx = at("/a")
const failure = new Error("provider failed")
const fail = async (): Promise<never> => { throw failure }

const disposers: peers.Dispose[] = []
/** Withdraws the registration after the test, whatever the test did with it. */
const use = (dispose: peers.Dispose) => { disposers.push(dispose); return dispose }
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })
const quiet = (t: TestContext) => t.mock.method(console, "warn", () => {})

const page: peers.UserPage = { sessionID: "ses_1", level: "soon", text: "hello" }
const guardInput: peers.CompletionGuardInput = { ctx, tool: "orchestration", input: { action: "complete" }, sessionID: "ses_1" }
const item = (ref: string): peers.HarnessItem =>
  ({ ref, machine: { id: "antigravity" }, pid: 1, started: 0, owner: "ses_1", kind: "task", executable: "npm", stop: { method: "harness" } })
const runtime = (overrides: Partial<peers.HarnessRuntime> = {}): peers.HarnessRuntime =>
  ({ background: () => [], stop: async () => "stopped", hold: () => undefined, handoffBlockers: () => [], settle: async () => false, ...overrides })
const compactNow: peers.HarnessCompactionNow =
  { messages: [], system: [], agent: "build", tools: {}, focus: "", midTurn: { by: "user", covers: "all", focus: "" } } as unknown as peers.HarnessCompactionNow
const compacted: peers.HarnessCompactionEvent = { sessionID: "ses_1", by: "auto", covers: "all", tokensBefore: 10, tokensAfter: 1, at: 0 }
const compactionState: peers.CompactionState = { enabled: true, used: 1, remaining: 2 }
const adviceInput: peers.CheckpointAdviceInput = { ctx, sessionID: "ses_1", tokens: 1, state: compactionState, model: undefined, harness: false }
const compaction = (overrides: Partial<peers.CompactionProvider> = {}): peers.CompactionProvider =>
  ({ state: async () => compactionState, checkpointAdvice: () => undefined, compactOverdue: async () => true, inherit: async () => {}, ...overrides })
const report: peers.ReportInput = { ctx, sessionID: "ses_child", parentID: "ses_1", agent: "worker-a", content: "done" }
const part = (path: string) => ({ type: "tool", name: "edit", state: { status: "completed", input: { path } } }) as unknown as peers.ToolPart

test("standalone: every slot degrades cleanly with nothing registered", async () => {
  assert.equal(await peers.isUserAway("/a", "ses_1"), undefined)
  await assert.rejects(peers.sendUserPage("/a", page), peers.UserPageUnavailableError)
  assert.deepEqual(await peers.runCompletionGuards(guardInput), [])
  assert.deepEqual(await peers.collectProcessDecisions(), new Map())
  assert.deepEqual(peers.harnessRuntimes(), [])
  assert.equal(peers.hasHarnessRuntime(), false)
  assert.equal(peers.hasHarnessForSession("ses_1"), false)
  assert.deepEqual(peers.harnessBackground(), [])
  assert.equal(await peers.stopHarnessItem(item("p1")), "already gone")
  assert.equal(peers.holdHarnessForSession("ses_1"), undefined)
  assert.deepEqual(peers.harnessHandoffBlockers("ses_1"), [])
  assert.equal(await peers.settleHarnessForSession("ses_1"), false)
  assert.equal(peers.requestHarnessCompaction("ses_1", compactNow.midTurn), false)
  assert.equal(await peers.compactHarnessSession("ses_1", compactNow), undefined)
  assert.deepEqual(await peers.compactHarnessLive("ses_1", { focus: "summary" }), { status: "skipped", reason: "no-live-runtime" })
  await peers.notifyHarnessCompaction(compacted)
  await peers.notifyHarnessCompactionFailed("ses_1")
  assert.equal(peers.compactionProvider("/a"), undefined)
  assert.equal(await peers.compactionState(ctx, "ses_1"), undefined)
  assert.equal(await peers.checkpointAdvice(adviceInput), undefined)
  assert.equal(await peers.compactOverdue(ctx, "ses_1", "msg_1"), false)
  await peers.inheritCompaction(ctx, "ses_0", "ses_1")
  assert.deepEqual(await peers.collectWrapUpContributions({ ctx, sessionID: "ses_1" }), [])
  assert.equal(await peers.warmAllowed("ses_1"), true)
  await peers.notifyWarmFailed("ses_1")
  await peers.runResumePreflights({ id: "ses_1" })
  assert.equal(await peers.resolveGenerateRoute(ctx, "ses_1"), undefined)
  assert.equal(await peers.enrichReport(report), "done")
  assert.deepEqual(peers.extractEditedPaths(part("a.ts")), [])
  assert.equal(peers.registeredOpenRouterProviders("/a"), undefined)
  assert.equal(await peers.hasActiveBranchWork("/a", "ses_1"), false)
  assert.equal(await peers.isHandedOffSession("/a", "ses_1"), false)
})

// Each slot reports which of its registrations ("A", "B") are live.
const slots: Record<string, { add(name: string): peers.Dispose; live(): Promise<string[]>; newestOnly?: true }> = {
  isAway: (() => {
    const asked: string[] = []
    return { newestOnly: true as const, add: (name: string) => peers.provideIsAway("/a", async () => { asked.push(name); return true }),
      live: async () => { asked.length = 0; await peers.isUserAway("/a", "ses_1"); return [...asked] } }
  })(),
  sendPage: (() => {
    const asked: string[] = []
    return { newestOnly: true as const, add: (name: string) => peers.provideSendPage("/a", async () => { asked.push(name) }),
      live: async () => {
        asked.length = 0
        await peers.sendUserPage("/a", page).catch(error => { if (!(error instanceof peers.UserPageUnavailableError)) throw error })
        return [...asked]
      } }
  })(),
  completionGuards: { add: name => peers.registerCompletionGuard({ check: async () => name }), live: () => peers.runCompletionGuards(guardInput) },
  processDecisions: { add: name => peers.registerProcessDecisions({ decisions: async () => new Map([[name, { state: "open" }]]) }),
    live: async () => [...(await peers.collectProcessDecisions()).keys()] },
  harnessRuntimes: { add: name => peers.registerHarnessRuntime(runtime({ handoffBlockers: () => [name] })), live: async () => peers.harnessHandoffBlockers("ses_1") },
  harnessCompactionObservers: (() => {
    const told: string[] = []
    return { newestOnly: true as const, add: (name: string) => peers.registerHarnessCompactionObserver({ onCompacted: () => { told.push(name) }, onFailed: () => {} }),
      live: async () => { told.length = 0; await peers.notifyHarnessCompaction(compacted); return [...told] } }
  })(),
  compaction: { newestOnly: true, add: name => peers.registerCompactionProvider("/a", compaction({ state: async () => ({ ...compactionState, latest: name }) })),
    live: async () => { const state = await peers.compactionState(ctx, "ses_1"); return state?.latest === undefined ? [] : [state.latest] } },
  wrapUpContributors: { add: name => peers.registerWrapUpContributor({ id: name, order: 0, contribute: async () => name }),
    live: () => peers.collectWrapUpContributions({ ctx, sessionID: "ses_1" }) },
  warmGates: (() => {
    const told: string[] = []
    return { add: (name: string) => peers.registerWarmGate({ allowed: async () => true, failed: async () => { told.push(name) } }),
      live: async () => { told.length = 0; await peers.notifyWarmFailed("ses_1"); return [...told] } }
  })(),
  resumePreflights: (() => {
    const ran: string[] = []
    return { add: (name: string) => peers.registerResumePreflight(async () => { ran.push(name) }),
      live: async () => { ran.length = 0; await peers.runResumePreflights({ id: "ses_1" }); return [...ran] } }
  })(),
  generateRoutes: (() => {
    const asked: string[] = []
    return { add: (name: string) => peers.registerGenerateRoute(async () => { asked.push(name); return undefined }),
      live: async () => { asked.length = 0; await peers.resolveGenerateRoute(ctx, "ses_1"); return [...asked] } }
  })(),
  reportEnrichers: { add: name => peers.registerReportEnricher({ id: name, order: 0, enrich: async input => `${input.content} ${name}` }),
    live: async () => (await peers.enrichReport(report)).split(" ").slice(1) },
  editExtractors: { add: name => peers.registerEditExtractor({ extract: () => [name] }), live: async () => peers.extractEditedPaths(part("x")) },
  openRouterProviders: { newestOnly: true, add: name => peers.registerOpenRouterProviders("/a", [name]), live: async () => [...(peers.registeredOpenRouterProviders("/a") ?? [])] },
  activeBranchWork: (() => {
    const asked: string[] = []
    return { newestOnly: true as const, add: (name: string) => peers.registerActiveBranchWork("/a", async () => { asked.push(name); return true }),
      live: async () => { asked.length = 0; await peers.hasActiveBranchWork("/a", "ses_1"); return [...asked] } }
  })(),
  handedOffSessions: (() => {
    const asked: string[] = []
    return { newestOnly: true as const, add: (name: string) => peers.registerHandedOffSession("/a", async () => { asked.push(name); return true }),
      live: async () => { asked.length = 0; await peers.isHandedOffSession("/a", "ses_1"); return [...asked] } }
  })(),
}

for (const [name, slot] of Object.entries(slots)) test(`${name}: disposal is exact and idempotent`, async () => {
  const disposeA = use(slot.add("A"))
  assert.deepEqual(await slot.live(), ["A"])
  const disposeB = use(slot.add("B"))
  assert.deepEqual(await slot.live(), slot.newestOnly ? ["B"] : ["A", "B"])
  disposeA()
  disposeA()
  assert.deepEqual(await slot.live(), ["B"])
  use(slot.add("A"))
  disposeA()
  assert.deepEqual((await slot.live()).sort(), slot.newestOnly ? ["A"] : ["A", "B"])
  disposeB()
  assert.deepEqual(await slot.live(), ["A"])
})

test("the same value registered twice is two registrations", async () => {
  let runs = 0
  const check = async () => { runs++ }
  const first = use(peers.registerResumePreflight(check))
  use(peers.registerResumePreflight(check))
  first()
  first()
  await peers.runResumePreflights({ id: "ses_1" })
  assert.equal(runs, 1)
})

test("separately loaded copies of the module share one registry", async () => {
  const copy = await import(/* workspace-dynamic: distinct module copy for globalThis registry test */ `./capabilities.ts?copy=${"second"}`) as typeof peers
  assert.notEqual(copy.registerWarmGate, peers.registerWarmGate)
  const dispose = use(copy.registerWarmGate({ allowed: async () => false }))
  assert.equal(await peers.warmAllowed("ses_1"), false)
  dispose()
  assert.equal(await peers.warmAllowed("ses_1"), true)
})

test("userAttention: scoped to the resolved directory, and errors reach the caller", async () => {
  use(peers.provideIsAway("/a/b", async sessionID => sessionID === "ses_1"))
  const sent: peers.UserPage[] = []
  use(peers.provideSendPage("/a/b", async request => { sent.push(request) }))
  assert.equal(await peers.isUserAway("/a/x/../b/", "ses_1"), true)
  assert.equal(await peers.isUserAway("/a/b", "ses_2"), false)
  assert.equal(await peers.isUserAway(relative(process.cwd(), "/a/b"), "ses_1"), true)
  for (const other of ["/a", join("/a/b", "c")]) {
    assert.equal(await peers.isUserAway(other, "ses_1"), undefined)
    await assert.rejects(peers.sendUserPage(other, page), { code: "user-page-unavailable" })
  }
  await peers.sendUserPage("/a/b/", page)
  assert.deepEqual(sent, [page])

  use(peers.provideIsAway("/broken", fail))
  use(peers.provideSendPage("/broken", fail))
  await assert.rejects(peers.isUserAway("/broken", "ses_1"), failure)
  await assert.rejects(peers.sendUserPage("/broken", page), failure)
})

test("userAttention: the plugins' adapter and core see the same registrations, and an unloaded page provider never looks sent", async () => {
  let sent = 0
  const withdraw = use(peers.provideSendPage("/a", async () => { sent++ }))
  use(peers.provideIsAway("/a", async () => true))
  const send = attention.sendPage("/a")
  assert.ok(send)
  await send(page)
  assert.equal(await attention.isAway("/a")?.("ses_1"), true)
  withdraw()
  await assert.rejects(send(page), peers.UserPageUnavailableError)
  await assert.rejects(peers.sendUserPage("/a", page), peers.UserPageUnavailableError)
  assert.equal(attention.sendPage("/a"), undefined)
  assert.equal(sent, 1)

  use(attention.provideSendPage("/a", async () => { sent++ }))
  await peers.sendUserPage("/a", page)
  assert.equal(sent, 2)
})

test("completionGuards: collects distinct reasons and fails closed", async () => {
  use(peers.registerCompletionGuard({ check: async input => `${input.tool} blocked` }))
  use(peers.registerCompletionGuard({ check: async () => undefined }))
  use(peers.registerCompletionGuard({ check: async input => `${input.tool} blocked` }))
  use(peers.registerCompletionGuard({ check: async () => "children running" }))
  assert.deepEqual(await peers.runCompletionGuards(guardInput), ["orchestration blocked", "children running"])
  use(peers.registerCompletionGuard({ check: fail }))
  await assert.rejects(peers.runCompletionGuards(guardInput), failure)
})

test("processDecisions: merges instances, newest first in a conflict, and leaves out a failing one", async t => {
  const warn = quiet(t)
  const kept: peers.Decision = { state: "kept", reason: "server", by: "ses_1", at: 1 }
  use(peers.registerProcessDecisions({ decisions: async () => new Map<string, peers.Decision>([["p1", { state: "open" }], ["p2", { state: "open" }]]) }))
  use(peers.registerProcessDecisions({ decisions: async () => new Map([["p1", kept]]) }))
  use(peers.registerProcessDecisions({ decisions: fail }))
  assert.deepEqual(await peers.collectProcessDecisions(), new Map<string, peers.Decision>([["p1", kept], ["p2", { state: "open" }]]))
  assert.equal(warn.mock.callCount(), 1)
})

test("harnessRuntime: delegates to the runtime that has the work", async () => {
  const calls: string[] = []
  use(peers.registerHarnessRuntime(runtime({ background: () => [item("p1")], stop: async () => { calls.push("stop A"); return "failed" } })))
  use(peers.registerHarnessRuntime(runtime({
    owns: (sessionID, session) => sessionID === "ses_1" || session?.model?.providerID === "gemini-lead",
    background: () => [item("p2")],
    stop: async found => { calls.push(`stop B ${found.ref}`); return "stopped" },
    settle: async () => true,
    requestCompaction: () => true,
    compactNow: async () => ({ tokensBefore: 10, tokensAfter: 1 }),
  })))
  assert.equal(peers.hasHarnessRuntime(), true)
  assert.equal(peers.hasHarnessForSession("ses_1"), true)
  assert.equal(peers.hasHarnessForSession("ses_2"), false)
  assert.equal(peers.hasHarnessForSession("ses_2", { model: { providerID: "gemini-lead" } }), true)
  assert.deepEqual(peers.harnessBackground().map(found => found.ref), ["p1", "p2"])
  assert.equal(await peers.stopHarnessItem(item("p2")), "stopped")
  assert.equal(await peers.stopHarnessItem(item("p3")), "already gone")
  assert.deepEqual(calls, ["stop B p2"])
  assert.equal(await peers.settleHarnessForSession("ses_1"), true)
  assert.equal(peers.requestHarnessCompaction("ses_1", compactNow.midTurn), true)
  assert.deepEqual(await peers.compactHarnessSession("ses_1", compactNow), { tokensBefore: 10, tokensAfter: 1 })
  use(peers.registerHarnessRuntime(runtime({ settle: fail })))
  await assert.rejects(peers.settleHarnessForSession("ses_1"), failure)
})

test("compactHarnessLive: delegates to the runtime holding a live session and skips when none does", async () => {
  const seen: Array<{ sessionID: string; input: peers.HarnessCompactionLive }> = []
  use(peers.registerHarnessRuntime(runtime()))
  use(peers.registerHarnessRuntime(runtime({
    compactLive: async (sessionID, input) => {
      seen.push({ sessionID, input })
      if (sessionID === "ses_live") return { status: "compacted", tokensBefore: 120_000, tokensAfter: 25_000 }
      if (sessionID === "ses_small") return { status: "skipped", reason: "below-threshold" }
      return undefined
    },
  })))
  use(peers.registerHarnessRuntime(runtime({
    compactLive: async sessionID => sessionID === "ses_second" ? { status: "compacted", tokensBefore: 80_000, tokensAfter: 18_000 } : undefined,
  })))

  assert.deepEqual(
    await peers.compactHarnessLive("ses_live", { focus: "preserve plan", minTokens: 50_000 }),
    { status: "compacted", tokensBefore: 120_000, tokensAfter: 25_000 },
  )
  assert.deepEqual(seen, [{ sessionID: "ses_live", input: { focus: "preserve plan", minTokens: 50_000 } }])
  assert.deepEqual(
    await peers.compactHarnessLive("ses_small", { focus: "preserve plan", minTokens: 50_000 }),
    { status: "skipped", reason: "below-threshold" },
  )
  assert.deepEqual(
    await peers.compactHarnessLive("ses_second", { focus: "keep facts" }),
    { status: "compacted", tokensBefore: 80_000, tokensAfter: 18_000 },
  )
  assert.deepEqual(
    await peers.compactHarnessLive("ses_missing", { focus: "keep facts" }),
    { status: "skipped", reason: "no-live-runtime" },
  )
})

test("harnessRuntime: a hold releases each runtime once, also when a later one fails", () => {
  let held = 0
  let released = 0
  const holding = runtime({ hold: () => { held++; return () => { released++ } } })
  use(peers.registerHarnessRuntime(holding))
  use(peers.registerHarnessRuntime(runtime()))
  use(peers.registerHarnessRuntime(holding))
  const release = peers.holdHarnessForSession("ses_1")
  assert.ok(release)
  assert.deepEqual([held, released], [2, 0])
  release()
  release()
  assert.equal(released, 2)
  use(peers.registerHarnessRuntime(runtime({ hold: () => { throw failure } })))
  assert.throws(() => peers.holdHarnessForSession("ses_1"), failure)
  assert.deepEqual([held, released], [4, 4])
})

test("harnessCompactionObservers: falls back to an older observer when the newest fails", async t => {
  const warn = quiet(t)
  const told: string[] = []
  use(peers.registerHarnessCompactionObserver({ onCompacted: event => { told.push(event.covers) }, onFailed: sessionID => { told.push(sessionID) } }))
  use(peers.registerHarnessCompactionObserver({ onCompacted: fail, onFailed: fail }))
  await peers.notifyHarnessCompaction(compacted)
  await peers.notifyHarnessCompactionFailed("ses_1")
  assert.deepEqual(told, ["all", "ses_1"])
  assert.equal(warn.mock.callCount(), 2)
})

test("compaction: passes calls through, and a provider's error is not mistaken for absence", async () => {
  const inherited: string[][] = []
  const advice: peers.CheckpointAdvice = { stage: 2, critical: false, text: "note", description: "label" }
  use(peers.registerCompactionProvider("/a", compaction({ checkpointAdvice: () => advice, inherit: async (_ctx, from, to) => { inherited.push([from, to]) } })))
  assert.deepEqual(await peers.compactionState(ctx, "ses_1"), compactionState)
  assert.deepEqual(await peers.checkpointAdvice(adviceInput), advice)
  assert.equal(await peers.compactOverdue(ctx, "ses_1", "msg_1"), true)
  await peers.inheritCompaction(ctx, "ses_0", "ses_1")
  assert.deepEqual(inherited, [["ses_0", "ses_1"]])

  const broken = use(peers.registerCompactionProvider("/a", { state: fail, checkpointAdvice: () => { throw failure }, compactOverdue: fail, inherit: fail }))
  await assert.rejects(peers.compactionState(ctx, "ses_1"), failure)
  await assert.rejects(peers.checkpointAdvice(adviceInput), failure)
  await assert.rejects(peers.compactOverdue(ctx, "ses_1", "msg_1"), failure)
  await assert.rejects(peers.inheritCompaction(ctx, "ses_0", "ses_1"), failure)
  broken()
  assert.deepEqual(await peers.compactionState(ctx, "ses_1"), compactionState)
})

test("compaction: a location without the plugin does not find another location's provider", async () => {
  const asked: string[] = []
  const settings = (name: string) => compaction({
    state: async () => { asked.push(name); return { ...compactionState, latest: name } },
    checkpointAdvice: () => { asked.push(name); return { stage: 1, critical: false, text: name, description: name } },
    compactOverdue: async () => { asked.push(name); return true },
    inherit: async () => { asked.push(name) },
  })
  use(peers.registerCompactionProvider("/a", settings("A")))
  const b = at("/b")
  assert.equal(peers.compactionProvider("/b"), undefined)
  assert.equal(await peers.compactionState(b, "ses_1"), undefined)
  assert.equal(await peers.checkpointAdvice({ ...adviceInput, ctx: b }), undefined)
  assert.equal(await peers.compactOverdue(b, "ses_1", "msg_1"), false)
  await peers.inheritCompaction(b, "ses_0", "ses_1")
  assert.deepEqual(asked, [])
  assert.equal((await peers.compactionState(at("/a/x/.."), "ses_1"))?.latest, "A")

  const withdraw = use(peers.registerCompactionProvider("/b", settings("B")))
  assert.equal((await peers.compactionState(ctx, "ses_1"))?.latest, "A", "A newer registration elsewhere took over")
  assert.equal((await peers.compactionState(b, "ses_1"))?.latest, "B")
  withdraw()
  assert.equal(await peers.compactionState(b, "ses_1"), undefined)
})

test("wrapUpContributors: stable order, one note per id, and failures left out", async t => {
  const warn = quiet(t)
  const note = (id: string, order: number, text: string | undefined) =>
    use(peers.registerWrapUpContributor({ id, order, contribute: async () => text }))
  note("title", 20, "title")
  note("b", 10, "b")
  note("a", 10, "a")
  note("silent", 0, undefined)
  const reloaded = note("title", 20, "title from the newest instance")
  use(peers.registerWrapUpContributor({ id: "broken", order: 0, contribute: fail }))
  assert.deepEqual(await peers.collectWrapUpContributions({ ctx, sessionID: "ses_1" }), ["a", "b", "title from the newest instance"])
  reloaded()
  assert.deepEqual(await peers.collectWrapUpContributions({ ctx, sessionID: "ses_1" }), ["a", "b", "title"])
  assert.equal(warn.mock.callCount(), 2)
})

test("warmGates: any denial or failure denies", async () => {
  use(peers.registerWarmGate({ allowed: async () => true }))
  assert.equal(await peers.warmAllowed("ses_1"), true)
  const deny = use(peers.registerWarmGate({ allowed: async sessionID => sessionID !== "ses_1" }))
  assert.equal(await peers.warmAllowed("ses_1"), false)
  assert.equal(await peers.warmAllowed("ses_2"), true)
  deny()
  use(peers.registerWarmGate({ allowed: fail, failed: fail }))
  assert.equal(await peers.warmAllowed("ses_1"), false)
  await assert.rejects(peers.notifyWarmFailed("ses_1"), failure)
})

test("resumePreflights: the first refusal stops the resume", async () => {
  const ran: string[] = []
  use(peers.registerResumePreflight(async target => { ran.push(target.id) }))
  use(peers.registerResumePreflight(fail))
  use(peers.registerResumePreflight(async () => { ran.push("later") }))
  await assert.rejects(peers.runResumePreflights({ id: "ses_1", agent: "worker-a" }), failure)
  assert.deepEqual(ran, ["ses_1"])
})

test("generateRoutes: the first route that knows the session decides", async () => {
  use(peers.registerGenerateRoute(async () => undefined))
  use(peers.registerGenerateRoute(async (given, sessionID) => given === ctx ? { providerID: "one", id: sessionID } : undefined))
  use(peers.registerGenerateRoute(fail))
  assert.deepEqual(await peers.resolveGenerateRoute(ctx, "ses_1"), { providerID: "one", id: "ses_1" })
})

test("generateRoutes: a route's error is not skipped", async () => {
  use(peers.registerGenerateRoute(fail))
  use(peers.registerGenerateRoute(async () => ({ providerID: "two", id: "model" })))
  await assert.rejects(peers.resolveGenerateRoute(ctx, "ses_1"), failure)
})

test("reportEnrichment: composes in order, once per id, and survives a failure", async t => {
  const warn = quiet(t)
  const add = (id: string, order: number, text: string) =>
    use(peers.registerReportEnricher({ id, order, enrich: async input => `${input.content}+${text}` }))
  add("last", 2, "last")
  add("edits", 1, "edits")
  add("edits", 1, "edits")
  use(peers.registerReportEnricher({ id: "broken", order: 1, enrich: fail }))
  assert.equal(await peers.enrichReport(report), "done+edits+last")
  assert.equal(warn.mock.callCount(), 1)
})

test("editExtractors: composes, keeps order and removes duplicates", () => {
  const own = (call: peers.ToolPart) => typeof call.state.input === "object" && typeof call.state.input.path === "string" ? [call.state.input.path] : []
  use(peers.registerEditExtractor({ extract: own }))
  use(peers.registerEditExtractor({ extract: () => ["b.ts", "a.ts", "c.ts", "b.ts"] }))
  assert.deepEqual(peers.extractEditedPaths(part("a.ts")), ["a.ts", "b.ts", "c.ts"])
})

test("editExtractors: only the newest instance of one id is asked, and a caller can leave its own out", () => {
  const asked: string[] = []
  const add = (id: string | undefined, name: string) =>
    use(peers.registerEditExtractor({ ...(id === undefined ? {} : { id }), extract: () => { asked.push(name); return [name] } }))
  for (const name of ["old", "older copy"]) add("edits", name)
  const newest = add("edits", "new")
  add(undefined, "x")
  add(undefined, "y")
  assert.deepEqual(peers.extractEditedPaths(part("a.ts")), ["new", "x", "y"])
  assert.deepEqual(asked.splice(0), ["new", "x", "y"])
  assert.deepEqual(peers.extractEditedPaths(part("a.ts"), "edits"), ["x", "y"])
  assert.deepEqual(asked, ["x", "y"])
  newest()
  assert.deepEqual(peers.extractEditedPaths(part("a.ts")), ["older copy", "x", "y"])
})

test("openRouterProviders: scoped by resolved directory, supersedes on overlapping reload, distinguishes empty from absent, and shares across module copies", async () => {
  assert.equal(peers.registeredOpenRouterProviders("/a"), undefined)
  assert.equal(peers.registeredOpenRouterProviders("/b"), undefined)

  // Empty active registration is distinct from absent.
  const empty = use(peers.registerOpenRouterProviders("/a", ["", "   "]))
  assert.deepEqual(peers.registeredOpenRouterProviders("/a"), [])
  assert.equal(peers.registeredOpenRouterProviders("/b"), undefined)

  // Normalizes, deduplicates, and matches resolved path variants without leaking to another directory.
  const first = use(peers.registerOpenRouterProviders("/a", [" openrouter-primary ", "openrouter-custom", "", "openrouter-primary"]))
  assert.deepEqual(peers.registeredOpenRouterProviders("/a"), ["openrouter-primary", "openrouter-custom"])
  assert.deepEqual(peers.registeredOpenRouterProviders("/a/sub/.."), ["openrouter-primary", "openrouter-custom"])
  assert.deepEqual(peers.registeredOpenRouterProviders(relative(process.cwd(), "/a")), ["openrouter-primary", "openrouter-custom"])
  assert.equal(peers.registeredOpenRouterProviders("/b"), undefined)

  // Another location keeps its own independent registration.
  const otherLoc = use(peers.registerOpenRouterProviders("/b", ["openrouter-b"]))
  assert.deepEqual(peers.registeredOpenRouterProviders("/a"), ["openrouter-primary", "openrouter-custom"])
  assert.deepEqual(peers.registeredOpenRouterProviders("/b"), ["openrouter-b"])

  // Overlapping reload in the same location (even across module copies) immediately supersedes older IDs without retaining obsolete ones.
  const copy = await import(/* workspace-dynamic: distinct module copy for reload superseding test */ `./capabilities.ts?copy=${"openrouter"}`) as typeof peers
  const reloaded = use(copy.registerOpenRouterProviders("/a", ["openrouter-eu"]))
  assert.deepEqual(peers.registeredOpenRouterProviders("/a"), ["openrouter-eu"])
  assert.deepEqual(copy.registeredOpenRouterProviders("/a"), ["openrouter-eu"])
  assert.deepEqual(peers.registeredOpenRouterProviders("/b"), ["openrouter-b"])

  // Disposing the older registration does not clear the newer one (and is idempotent).
  first()
  first()
  assert.deepEqual(peers.registeredOpenRouterProviders("/a"), ["openrouter-eu"])

  reloaded()
  assert.deepEqual(peers.registeredOpenRouterProviders("/a"), [])
  empty()
  assert.equal(peers.registeredOpenRouterProviders("/a"), undefined)
  assert.deepEqual(peers.registeredOpenRouterProviders("/b"), ["openrouter-b"])
  otherLoc()
  assert.equal(peers.registeredOpenRouterProviders("/b"), undefined)
})

test("hot-upgrade: attaches to an older pre-existing global registry missing newer slots", async () => {
  const key = Symbol.for("opencode-kit.capabilities.v1")
  const host = globalThis as unknown as Record<symbol, Record<string, unknown> | undefined>
  const original = host[key]
  const legacyWarmGates = new Set<unknown>()
  // Simulate an older loaded module that created the global registry before openRouterProviders existed.
  host[key] = {
    isAway: new Set(),
    sendPage: new Set(),
    completionGuards: new Set(),
    harnessRuntimes: new Set(),
    harnessCompactionObservers: new Set(),
    processDecisions: new Set(),
    compaction: new Set(),
    wrapUpContributors: new Set(),
    warmGates: legacyWarmGates,
    resumePreflights: new Set(),
    generateRoutes: new Set(),
    reportEnrichers: new Set(),
    editExtractors: new Set(),
  }
  try {
    const upgraded = await import(/* workspace-dynamic: distinct module copy for hot-upgrade registry test */ `./capabilities.ts?copy=${"hot-upgrade"}`) as typeof peers
    assert.equal(upgraded.registeredOpenRouterProviders("/legacy"), undefined)
    const dispose = upgraded.registerOpenRouterProviders("/legacy", ["openrouter-hot"])
    assert.deepEqual(upgraded.registeredOpenRouterProviders("/legacy"), ["openrouter-hot"])
    assert.deepEqual(peers.registeredOpenRouterProviders("/legacy"), ["openrouter-hot"])

    assert.equal(await upgraded.hasActiveBranchWork("/legacy", "ses_1"), false)
    const disposeBranch = upgraded.registerActiveBranchWork("/legacy", async sessionID => sessionID === "ses_1")
    assert.equal(await upgraded.hasActiveBranchWork("/legacy", "ses_1"), true)
    assert.equal(await peers.hasActiveBranchWork("/legacy", "ses_1"), true)
    assert.equal(await peers.hasActiveBranchWork("/legacy", "ses_2"), false)
    disposeBranch()
    assert.equal(await upgraded.hasActiveBranchWork("/legacy", "ses_1"), false)

    assert.equal(await upgraded.isHandedOffSession("/legacy", "ses_1"), false)
    const disposeHandoff = upgraded.registerHandedOffSession("/legacy", async sessionID => sessionID === "ses_1")
    assert.equal(await upgraded.isHandedOffSession("/legacy", "ses_1"), true)
    assert.equal(await peers.isHandedOffSession("/legacy", "ses_1"), true)
    assert.equal(await peers.isHandedOffSession("/legacy", "ses_2"), false)
    disposeHandoff()
    assert.equal(await upgraded.isHandedOffSession("/legacy", "ses_1"), false)

    // Existing slots created by the older version are preserved in place.
    assert.equal(host[key]?.warmGates, legacyWarmGates)
    dispose()
    assert.equal(upgraded.registeredOpenRouterProviders("/legacy"), undefined)
  } finally {
    host[key] = original
  }
})

test("activeBranchWork and handedOffSessions: scoped by resolved directory, false when unregistered, fail closed on throw", async () => {
  assert.equal(await peers.hasActiveBranchWork("/a/b", "ses_1"), false)
  assert.equal(await peers.isHandedOffSession("/a/b", "ses_1"), false)

  use(peers.registerActiveBranchWork("/a/b", async sessionID => sessionID === "ses_busy"))
  use(peers.registerHandedOffSession("/a/b", async sessionID => sessionID === "ses_old"))

  assert.equal(await peers.hasActiveBranchWork("/a/x/../b/", "ses_busy"), true)
  assert.equal(await peers.hasActiveBranchWork(relative(process.cwd(), "/a/b"), "ses_busy"), true)
  assert.equal(await peers.hasActiveBranchWork("/a/b", "ses_idle"), false)
  assert.equal(await peers.hasActiveBranchWork("/other", "ses_busy"), false)

  assert.equal(await peers.isHandedOffSession("/a/x/../b/", "ses_old"), true)
  assert.equal(await peers.isHandedOffSession(relative(process.cwd(), "/a/b"), "ses_old"), true)
  assert.equal(await peers.isHandedOffSession("/a/b", "ses_active"), false)
  assert.equal(await peers.isHandedOffSession("/other", "ses_old"), false)

  const brokenBranch = use(peers.registerActiveBranchWork("/a/b", fail))
  const brokenHandoff = use(peers.registerHandedOffSession("/a/b", fail))
  assert.equal(await peers.hasActiveBranchWork("/a/b", "ses_idle"), true)
  assert.equal(await peers.isHandedOffSession("/a/b", "ses_active"), true)
  brokenBranch()
  brokenHandoff()
  assert.equal(await peers.hasActiveBranchWork("/a/b", "ses_idle"), false)
  assert.equal(await peers.isHandedOffSession("/a/b", "ses_active"), false)
})

// Compile-time: what the plugins have today fits the slots without conversion.
type Fits<Slot, _Existing extends Slot> = true
export type ExistingContracts = [
  Fits<peers.IsAway, import("./user-attention.ts").IsAway>,
  Fits<peers.SendPage, import("./user-attention.ts").SendPage>,
  Fits<peers.HarnessRuntime, import("./harness-runtime.ts").HarnessRuntime>,
  Fits<import("./harness-runtime.ts").HarnessRuntime, peers.HarnessRuntime>,
  Fits<peers.HarnessCompactionObserver, import("./harness-runtime.ts").HarnessCompactionObserver>,
]

test("directory keys ignore case and separators on Windows only", () => {
  assert.equal(peers.directoryKey("C:\\Repo\\App", "win32"), peers.directoryKey("c:/repo/app/", "win32"))
  assert.notEqual(peers.directoryKey("C:\\Repo", "win32"), peers.directoryKey("D:\\Repo", "win32"))
  assert.notEqual(peers.directoryKey("/Repo", "linux"), peers.directoryKey("/repo", "linux"))
  assert.equal(peers.directoryKey("/repo/", "linux"), "/repo")
})
