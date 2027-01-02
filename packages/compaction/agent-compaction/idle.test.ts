import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { mock, type TestContext } from "node:test"
import { registerActiveBranchWork, registerHandedOffSession, registerHarnessRuntime, type HarnessLiveCompactionResult } from "@opencode-kit/core/capabilities"
import { cachePolicy, CLAUDE_OPUS, CLAUDE_OPUS_55, CODEX_ASTRA, DEEPSEEK_FLASH, registerProviderCachePolicy, CLAUDE_CACHE_POLICY } from "@opencode-kit/core/model-policy"
import { createCheckpointPlugin } from "../context-checkpoint.ts"
import { chatKey, known, ManualCompactionError, service } from "./compaction.ts"
import { cancelIdleIntent, createIdleScheduler, createIdleState, idleOption, idlePolicy, idleState, idleThreshold, idleTiming, intentTtlMs, isColdCacheGenerate, sweepIdleIntents, type IdleEntry, type IdleState, type IdleVerdict } from "./idle.ts"
import plugin from "./index.ts"
import { compactionPoint } from "./point.ts"
import { extractFinalReply, sections } from "./summary.ts"

const minute = 60_000
const summary = sections.map(([title]) => `## ${title}\nDetail for ${title}`).join("\n\n")
const CLAUDE = { providerID: "anthropic", id: CLAUDE_OPUS }
const LEAD = { providerID: "gemini-lead", id: "gemini-4-neon" }
const models = [CLAUDE, LEAD, { providerID: "openai", id: CODEX_ASTRA }, { providerID: "openrouter", id: DEEPSEEK_FLASH }]
  .map(ref => ({ ...ref, name: ref.id, limit: { context: 1_000_000, output: 1 } }))
const usage = (read: number, input = 0) => ({ input, output: 1, reasoning: 0, cache: { read, write: 0 } })
const user = (id: string, text = "Build it") => ({ id, type: "user", text, time: { created: 1_000 } })
const reply = (id: string, tokens: object = usage(200_000), model = CLAUDE) => ({ id, type: "assistant", model, finish: "stop", tokens,
  content: [{ type: "text", text: `Reply ${id}` }], time: { created: 2_000, completed: 0, updated: 99 * minute } })

/** A clock whose timers run as it advances, and the microtasks each one starts. */
function fakeClock() {
  let time = 0
  const timers = new Map<object, { at: number; run: () => void }>()
  const flush = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); await new Promise(resolve => setImmediate(resolve)) }
  return {
    now: () => time, flush,
    setTimer: (run: () => void, ms: number) => { const id = {}; timers.set(id, { at: time + ms, run }); return id },
    clearTimer: (id: unknown) => { timers.delete(id as object) },
    /** Time passes without timers, as in a sleeping computer. */
    sleep: (ms: number) => { time += ms },
    async to(target: number) {
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
        if (due === undefined) break
        timers.delete(due[0])
        time = Math.max(time, due[1].at)
        due[1].run()
        await flush()
      }
      time = Math.max(time, target)
    },
    get size() { return timers.size },
  }
}

const entryFor = (sessionID: string, directory: string): IdleEntry => ({ sessionID, directory, providerID: "anthropic", modelID: CLAUDE_OPUS,
  expectedAssistantID: "a1", minTokens: 1, harness: false, fireAt: 50 * minute, latestStartAt: 57 * minute })

function scheduling(options: { state?: IdleState; directory?: string; clock?: ReturnType<typeof fakeClock>; qualify?: (id: string) => Promise<IdleEntry | undefined> } = {}) {
  const { state = createIdleState(), directory = "/work", clock = fakeClock() } = options
  const ran: { at: number; id: string }[] = []
  const control = { verdict: "go" as IdleVerdict | Error, checks: 0 }
  const scheduler = createIdleScheduler({
    directory, state, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    qualify: options.qualify === undefined ? async id => entryFor(id, directory) : options.qualify,
    check: async () => { control.checks++; if (control.verdict instanceof Error) throw control.verdict; return control.verdict },
    compact: async entry => { ran.push({ at: clock.now() / minute, id: entry.sessionID }) },
  })
  const finish = async (id = "s", background: any[] = []) => { scheduler.onIdle({ sessionID: id, background }); await scheduler.onExecutionSucceeded(id) }
  return { state, clock, scheduler, ran, control, finish }
}

test("timing leaves room before the cache expires and skips short or unknown caches", () => {
  const minutes = (seconds: number | undefined) => { const timing = idleTiming(seconds); return timing === undefined ? undefined : [timing.fireMs / minute, timing.latestStartMs / minute] }
  assert.deepEqual(minutes(cachePolicy(CLAUDE).lifetime), [50, 57])
  assert.deepEqual(minutes(30 * 60), [20, 27])
  assert.deepEqual(minutes(cachePolicy(LEAD).lifetime), [12, 17])
  assert.deepEqual(minutes(15 * 60), [9, 12])
  assert.equal(minutes(cachePolicy({ providerID: "openrouter", id: DEEPSEEK_FLASH }).lifetime), undefined)
  for (const value of [undefined, 300, 899, Number.NaN]) assert.equal(minutes(value), undefined)
})

test("the size bar is half the compaction point", () => {
  const bar = (ref: { providerID: string; id: string }) => idleThreshold(compactionPoint(models.find(model => model.providerID === ref.providerID && model.id === ref.id) as never)!)
  assert.deepEqual([bar(CLAUDE), bar({ providerID: "openai", id: CODEX_ASTRA }), bar(LEAD)], [183_600, 115_600, 230_000])
})

test("only a large, mostly uncached request counts as cold", () => {
  assert.equal(isColdCacheGenerate(usage(10_000, 190_000)), true)
  assert.equal(isColdCacheGenerate(usage(100_000, 100_000)), false)
  assert.equal(isColdCacheGenerate(usage(0, 49_999)), false)
  assert.equal(isColdCacheGenerate(undefined), false)
})

test("the option must be a boolean", () => {
  assert.deepEqual([idleOption({}), idleOption({ idle: true }), idleOption({ idle: false })], [false, true, false])
  assert.throws(() => idleOption({ idle: "yes" }))
})

test("an idle chat is compacted once, at its time", async () => {
  const h = scheduling()
  await h.finish()
  await h.clock.to(49 * minute)
  assert.deepEqual(h.ran, [])
  await h.clock.to(200 * minute)
  assert.deepEqual(h.ran, [{ at: 50, id: "s" }])
  assert.equal(h.clock.size, 0)
  // The compaction's own run reports success without an idle chat.
  h.scheduler.onExecutionStarted("s")
  await h.scheduler.onExecutionSucceeded("s")
  assert.equal(h.clock.size, 0, "A run that only compacted was scheduled again")
})

test("background work, a new run, a prompt and a compaction each prevent it", async () => {
  const h = scheduling()
  await h.finish("s", [{ kind: "shell" }])
  assert.equal(h.clock.size, 0)
  for (const stop of [h.scheduler.onExecutionStarted, h.scheduler.onPrompt, h.scheduler.onCompacting]) {
    await h.finish()
    assert.equal(h.clock.size, 1)
    stop("s")
    assert.equal(h.clock.size, 0)
  }
  let release = () => {}
  const slow = scheduling({ qualify: async id => { await new Promise<void>(resolve => { release = resolve }); return entryFor(id, "/work") } })
  const arming = slow.finish()
  slow.scheduler.onPrompt("s")
  release()
  await arming
  assert.equal(slow.clock.size, 0, "A prompt during scheduling was missed")
})

test("waking past the deadline drops it without looking at the chat", async () => {
  const h = scheduling()
  await h.finish()
  h.clock.sleep(58 * minute)
  await h.clock.to(59 * minute)
  assert.deepEqual([h.ran, h.control.checks, h.clock.size], [[], 0, 0])
})

test("a temporary blocker is looked at every minute until the deadline; a permanent one ends it", async () => {
  const h = scheduling()
  h.control.verdict = "wait"
  await h.finish()
  await h.clock.to(52 * minute)
  assert.equal(h.control.checks, 3)
  h.control.verdict = "go"
  await h.clock.to(53 * minute)
  assert.deepEqual(h.ran, [{ at: 53, id: "s" }])

  const blocked = scheduling()
  blocked.control.verdict = new Error("unreadable")
  await blocked.finish()
  await blocked.clock.to(90 * minute)
  assert.deepEqual([blocked.ran, blocked.control.checks, blocked.clock.size], [[], 8, 0])

  const dropped = scheduling()
  dropped.control.verdict = "drop"
  await dropped.finish()
  await dropped.clock.to(90 * minute)
  assert.deepEqual([dropped.ran, dropped.control.checks], [[], 1])
})

test("a user who returns during the last check is not compacted", async () => {
  const clock = fakeClock()
  const ran: string[] = []
  const scheduler = createIdleScheduler({ directory: "/work", state: createIdleState(), now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    qualify: async id => entryFor(id, "/work"), check: async () => { scheduler.onPrompt("s"); return "go" }, compact: async () => { ran.push("s") } })
  scheduler.onIdle({ sessionID: "s", background: [] })
  await scheduler.onExecutionSucceeded("s")
  await clock.to(90 * minute)
  assert.deepEqual(ran, [])
})

test("a suspended provider is skipped, also when suspended after scheduling", async () => {
  const h = scheduling()
  await h.finish()
  h.state.suspendedProviders.add("anthropic")
  await h.clock.to(90 * minute)
  await h.finish("other")
  assert.deepEqual([h.ran, h.clock.size], [[], 0])
})

test("with several folders loaded, only the chat's own one acts", async () => {
  const state = createIdleState()
  const clock = fakeClock()
  const a = scheduling({ state, clock, directory: "/a" })
  const b = scheduling({ state, clock, directory: "/b" })
  a.scheduler.onIdle({ sessionID: "s", background: [] })
  // Every location hears of the run's end.
  await Promise.all([b.scheduler.onExecutionSucceeded("s"), a.scheduler.onExecutionSucceeded("s")])
  await clock.to(90 * minute)
  assert.deepEqual([a.ran.length, b.ran.length], [1, 0])
})

test("a schedule survives a plugin reload through the process-wide state", async t => {
  const clock = fakeClock()
  const old = scheduling({ state: idleState, clock, directory: "/reload" })
  t.after(() => idleState.scheduled.delete("reloaded"))
  await old.finish("reloaded")
  old.scheduler.dispose()
  await clock.to(51 * minute)
  assert.deepEqual(old.ran, [], "A disposed instance acted")
  const replacement = scheduling({ state: idleState, clock, directory: "/reload" })
  await clock.to(90 * minute)
  assert.deepEqual([old.ran.length, replacement.ran], [0, [{ at: 52, id: "reloaded" }]])
  replacement.scheduler.dispose()
  assert.equal(idleState.runners.has("/reload"), false)
})

let sessions = 0
/** The service and policy against one chat in memory. */
async function chat(t: TestContext, { idle = true, model = CLAUDE }: { idle?: boolean; model?: { providerID: string; id: string } } = {}) {
  const id = `ses_idle_${++sessions}`
  const directory = `/work/${id}`
  const transcripts = await mkdtemp(join(tmpdir(), "idle-compaction-"))
  t.after(() => { idleState.intents.delete(id); return rm(transcripts, { recursive: true, force: true }) })
  const store = new Map<string, any>()
  const instructions: any[] = []
  const queued: any[] = []
  const forms: { id: string; status: string }[] = []
  const chats = new Map<string, any>([[id, { id, location: { directory }, model, time: { created: 0 } }]])
  const c = {
    id, directory, store, instructions, queued, forms, chats, session: chats.get(id), time: 50 * minute,
    history: [user("u1"), reply("a1", usage(200_000), model)] as any[], generateTokens: usage(200_000) as object | undefined, generated: summary, prompts: 0, failForms: false, failSave: false,
  }
  const ctx = {
    location: { directory }, model: { list: async () => ({ data: models }) },
    storage: { get: async (key: string) => structuredClone(store.get(key)), set: async (key: string, value: any) => { if (c.failSave && value.capture != null) throw new Error("storage unavailable"); store.set(key, structuredClone(value)) } },
    session: {
      get: async ({ sessionID }: any) => { const found = chats.get(sessionID); if (found === undefined) throw new Error("no session"); return found },
      context: async () => c.history,
      compact: async (input: any) => { queued.push(input) },
      generate: async () => { c.prompts++; return { text: c.generated, tokens: c.generateTokens } },
      instructions: { entry: { put: async (input: any) => { instructions.push(input) } } },
      form: {
        list: async () => { if (c.failForms) throw new Error("forms unavailable"); return forms },
        get: async ({ formID }: any) => ({ state: { status: forms.find(form => form.id === formID)!.status } }),
      },
    },
  } as any
  const api = service(ctx, transcripts, new Set(["expert"]), idle, () => c.time)
  const policy = idlePolicy(ctx, api.idleEnabled)
  /** OpenCode runs a compaction under `checkpointID`. */
  async function run(checkpointID: string, ref = model) {
    c.history = [...c.history, { id: checkpointID, type: "compaction", status: "running", reason: "manual", summary: "", time: { created: 3_000 } }]
    const event: any = { sessionID: id, agent: "build", model: ref, system: [], messages: [], tools: {} }
    try { await api.compacting(event) }
    catch (error) { c.history = c.history.map(entry => entry.id === checkpointID ? { ...entry, status: "failed" } : entry); throw error }
    if (event.result !== undefined) c.history = [{ id: checkpointID, type: "compaction", status: "completed", summary: event.result.summary, metadata: event.result.metadata, time: { created: 3_000 } }]
    return event.result
  }
  async function step() { const event: any = { sessionID: id, messages: [] }; await api.stepping(event); return event.messages as { text: string; description: string }[] }
  return Object.assign(c, { api, policy, ctx, run, step, record: () => store.get(chatKey(id)) })
}

test("a large idle root chat qualifies, timed from the end of its last reply", async t => {
  const c = await chat(t)
  assert.deepEqual(await c.policy.qualify(c.id), { sessionID: c.id, directory: c.directory, providerID: "anthropic", modelID: CLAUDE_OPUS, expectedAssistantID: "a1",
    minTokens: 183_600, harness: false, finalReply: "Reply a1", fireAt: 50 * minute, latestStartAt: 57 * minute })
  delete c.session.model
  assert.notEqual(await c.policy.qualify(c.id), undefined, "A chat that never had its model picked stays on the one that answered")
})

test("chats that idle compaction must leave alone do not qualify", async t => {
  const refused = async (change: (c: Awaited<ReturnType<typeof chat>>) => unknown, options?: Parameters<typeof chat>[1]) => {
    const c = await chat(t, options)
    await change(c)
    assert.equal(await c.policy.qualify(c.id), undefined, String(change))
  }
  await refused(() => {}, { idle: false })
  await refused(c => c.api.command(c.id, "idle off"))
  await refused(c => { c.session.parentID = "parent"; c.session.agent = "expert" })
  await refused(c => { c.session.time.archived = 5 })
  await refused(c => { c.session.location = { directory: "/elsewhere" } })
  await refused(c => { c.session.revert = { messageID: "u1" } })
  await refused(c => { c.session.model = { providerID: "openai", id: CODEX_ASTRA } })
  await refused(c => { c.history = [user("u1"), reply("a1", usage(183_599))] })
  await refused(c => { c.history = [user("u1"), { ...reply("a1"), error: { message: "stopped" } }] })
  await refused(c => { c.history = [] })
  await refused(c => { t.after(registerHandedOffSession(c.directory, async () => true)) })
  await refused(() => {}, { model: { providerID: "openrouter", id: DEEPSEEK_FLASH } })
  await refused(() => {}, { model: { providerID: "anthropic", id: "unlisted" } })
})

test("a harness chat is judged by its latest known size, and left to the harness without one", async t => {
  const c = await chat(t, { model: LEAD })
  const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
  c.history = [reply("a1", usage(240_000), LEAD), reply("a2", zero, LEAD)]
  const entry = await c.policy.qualify(c.id)
  assert.deepEqual([entry?.harness, entry?.minTokens, entry?.expectedAssistantID], [true, 230_000, "a2"])
  c.history = [reply("a1", usage(100_000), LEAD), reply("a2", zero, LEAD)]
  assert.equal(await c.policy.qualify(c.id), undefined)
  c.history = [reply("a1", usage(100_000), LEAD), { ...reply("a2", undefined, LEAD), tokens: undefined }]
  assert.equal(await c.policy.qualify(c.id), undefined)
  c.history = [reply("a1", zero, LEAD)]
  assert.notEqual(await c.policy.qualify(c.id), undefined)
})

test("the check before compacting tells temporary blockers from permanent ones", async t => {
  const c = await chat(t)
  const entry = (await c.policy.qualify(c.id))!
  const verdict = () => c.policy.check(entry)
  assert.equal(await verdict(), "go")
  c.session.revert = { messageID: "u1" }
  assert.equal(await verdict(), "wait")
  delete c.session.revert
  c.forms.push({ id: "f1", status: "answered" }, { id: "f2", status: "pending" })
  assert.equal(await verdict(), "wait")
  c.forms[1].status = "cancelled"
  assert.equal(await verdict(), "go")
  c.failForms = true
  assert.equal(await verdict(), "wait")
  c.failForms = false
  const workDone = registerActiveBranchWork(c.directory, async () => true)
  assert.equal(await verdict(), "wait")
  workDone()
  const withdraw = registerHandedOffSession(c.directory, async () => true)
  assert.equal(await verdict(), "drop")
  withdraw()
  c.session.time.archived = 1
  assert.equal(await verdict(), "drop")
  delete c.session.time.archived
  c.session.model = LEAD
  assert.equal(await verdict(), "drop")
  c.session.model = CLAUDE
  await c.api.command(c.id, "idle off")
  assert.equal(await verdict(), "drop")
  await c.api.command(c.id, "idle on")
  assert.equal(await verdict(), "go")
  c.history.push(user("u2"), reply("a2"))
  assert.equal(await verdict(), "drop")
})

test("an idle compaction is recorded with the last reply and costs no allowance", async t => {
  const c = await chat(t)
  await c.api.command(c.id, "2")
  await c.api.compactIdle((await c.policy.qualify(c.id))!)
  const { id: inboxID, ...input } = c.queued[0]
  assert.deepEqual(input, { sessionID: c.id, delivery: "queue" })
  const result = await c.run(inboxID)
  assert.deepEqual(result, { summary, metadata: { keepID: null } })
  const [note] = await c.step()
  assert.equal(note.description, "Compacted while idle · 0 of 2 used · 1 user messages kept")
  assert.match(note.text, /automatically while idle, at about 200k tokens, covering 1 user message: compacted automatically while idle/)
  assert.match(note.text, /nothing went wrong/)
  assert.match(note.text, /<final-reply-before-compaction>\nReply a1\n<\/final-reply-before-compaction>$/)
  const { enabled, used, remaining } = await c.api.state(c.id)
  assert.deepEqual([enabled, used, remaining], [true, 0, 2])
  assert.match(await c.api.command(c.id, "status"), /by the plugin while idle/)
  assert.equal(idleState.intents.has(c.id), false)

  // The user's own compaction afterwards says nothing of idling.
  c.history.push(user("u2"), reply("a2"))
  await c.run("msg_user")
  const later = (await c.step())[0].text
  assert.doesNotMatch(later, /final-reply-before-compaction|nothing went wrong/)
  assert.match(later, /requested by the user/)
})

test("an idle compaction overtaken by the user is abandoned, while the user's own goes ahead", async t => {
  const c = await chat(t)
  await c.api.compactIdle((await c.policy.qualify(c.id))!)
  c.history.push(user("u2"), reply("a2"))
  assert.notEqual(await c.run("msg_user"), undefined, "The user's /compact was blocked")
  assert.equal((await c.step())[0].text.includes("requested by the user"), true)
  c.history.push(user("u3"), reply("a3"))
  await assert.rejects(c.run(c.queued[0].id), ManualCompactionError)
  assert.equal(c.prompts, 1, "An abandoned compaction paid for a summary")
  assert.equal(c.record().spans.length, 1)
  assert.equal(c.record().capture, null)
})

test("a failed idle compaction leaves the chat as it was, without a note", async t => {
  const c = await chat(t)
  const entry = (await c.policy.qualify(c.id))!
  await c.api.compactIdle(entry)
  c.generated = "no sections"
  await assert.rejects(c.run(c.queued[0].id), ManualCompactionError)
  assert.deepEqual(await c.step(), [])
  c.generated = summary
  c.failSave = true
  await c.api.compactIdle(entry)
  await assert.rejects(c.run(c.queued[1].id), ManualCompactionError, "OpenCode would write its own summary")
  c.ctx.session.compact = async () => { throw new Error("refused") }
  await assert.rejects(c.api.compactIdle(entry), /refused/)
  assert.equal(idleState.intents.has(c.id), false)
})

test("a cold cache keeps the summary already paid for and suspends the provider", async t => {
  const warn = t.mock.method(console, "warn", () => {})
  t.after(() => idleState.suspendedProviders.clear())
  const c = await chat(t)
  c.generateTokens = usage(0, 200_000)
  assert.notEqual(await c.run("msg_user"), undefined)
  assert.equal(idleState.suspendedProviders.size, 0, "The user's own /compact says nothing about idling")
  await c.step()
  c.history.push(user("u2"), reply("a2"))
  await c.api.compactIdle((await c.policy.qualify(c.id))!)
  assert.equal((await c.run(c.queued[0].id)).summary, summary)
  await c.step()
  assert.deepEqual([...idleState.suspendedProviders], ["anthropic"])
  assert.equal(warn.mock.callCount(), 1)
  // Once suspended, any further queued idle compaction for that provider aborts before generating.
  c.history.push(user("u3"), reply("a3"))
  await c.api.compactIdle((await c.policy.qualify(c.id))!)
  await assert.rejects(c.run(c.queued[1].id), ManualCompactionError)
  assert.equal(warn.mock.callCount(), 1)
})

test("a Gemini chat is compacted in Antigravity, without OpenCode's own compaction", async t => {
  const c = await chat(t, { model: LEAD })
  c.history = [user("u1"), reply("a1", usage(240_000), LEAD)]
  let outcome: HarnessLiveCompactionResult = { status: "skipped", reason: "below-minimum" }
  const asked: any[] = []
  t.after(registerHarnessRuntime({ background: () => [], stop: async () => "stopped", hold: () => undefined, handoffBlockers: () => [], settle: async () => false,
    compactLive: async (sessionID, input) => { asked.push({ sessionID, ...input }); return outcome } }))
  const entry = (await c.policy.qualify(c.id))!
  await c.api.compactIdle(entry)
  assert.equal(c.record(), undefined, "A skipped compaction was recorded")
  assert.equal(asked[0].minTokens, 230_000)
  assert.match(asked[0].focus, /wait for the user/)
  outcome = { status: "compacted", tokensBefore: 240_000, tokensAfter: 30_000 }
  await c.api.compactIdle(entry)
  await c.api.harnessCompacted({ sessionID: c.id, by: "idle", covers: "x", tokensBefore: 240_000, tokensAfter: 30_000, at: 1 })
  assert.deepEqual(c.queued, [])
  const [span, ...rest] = c.record().spans
  assert.deepEqual([rest.length, span.by, span.cost, span.anchorID, span.finalReply], [0, "idle", 0, "a1", "Reply a1"])
  const [note] = await c.step()
  assert.equal(note.description, "Compacted while idle")
  assert.match(note.text, /automatically while idle, 240k -> 30k tokens/)
  assert.match(note.text, /<final-reply-before-compaction>\nReply a1\n/)
  assert.doesNotMatch(note.text, /missed the point|over your allowance/)
})

test("the last reply preserves literal formatting, omits tool calls, and shortens when very long", () => {
  const indented = "  if (ok) {\n    return true\n  }  \n"
  const history = [
    { ...reply("a1"), content: [{ type: "text", text: " One " }, { type: "tool", name: "x" }, { type: "text", text: " \n\t " }, { type: "text", text: "Two" }] },
    { ...reply("a2"), content: [{ type: "tool", name: "x" }] },
    { ...reply("a3"), content: [{ type: "text", text: "x".repeat(30_000) }] },
    { ...reply("a4"), content: [{ type: "text", text: indented }] },
    { ...reply("a5"), content: [{ type: "text", text: "   \n\t  " }] },
  ] as any
  assert.equal(extractFinalReply(history, "a1"), " One \nTwo")
  assert.equal(extractFinalReply(history, "a2"), undefined)
  assert.equal(extractFinalReply(history, "a4"), indented)
  assert.equal(extractFinalReply(history, "a5"), undefined)
  assert.equal(extractFinalReply(history, "gone"), undefined)
  const long = extractFinalReply(history, "a3")!
  assert.ok(long.length < 24_200 && long.includes("6000 characters left out"))
})

test("forks and handoff successors keep the idle setting, also with agent compaction off", async t => {
  const c = await chat(t)
  c.chats.set("fork", { id: "fork", location: { directory: c.directory }, model: CLAUDE, fork: { sessionID: c.id } })
  for (const successor of ["next", "last"]) c.chats.set(successor, { id: successor, location: { directory: c.directory }, model: CLAUDE })
  await c.api.command(c.id, "idle off")
  assert.equal(await c.api.inherit(c.id, "next"), "off")
  await c.api.forked("fork")
  for (const id of ["next", "fork"]) {
    const { enabled, idle } = c.store.get(chatKey(id))
    assert.deepEqual([enabled, idle], [false, false])
    assert.equal(await c.api.idleEnabled(id), false)
  }
  assert.deepEqual(c.instructions, [], "Idle compaction alone needs no instruction")
  await c.api.command(c.id, "3")
  assert.equal(c.record().idle, false, "An allowance changed the idle setting")
  assert.equal(await c.api.inherit(c.id, "last"), "on")
  assert.equal(c.store.get(chatKey("last")).idle, false)
})

test("the command sets idle compaction per chat, and off turns both off", async t => {
  const c = await chat(t, { idle: false })
  assert.equal(await c.api.command(c.id, "status"), "Compaction is off.")
  assert.match(await c.api.command(c.id, " idle  on "), /^Idle compaction is on/)
  assert.equal(await c.api.command(c.id, "status"), "Compaction is off. Idle compaction is on.")
  assert.equal(JSON.parse(await c.api.statusRecord(c.id)).idleEnabled, true)
  assert.deepEqual(c.instructions, [])
  await c.api.command(c.id, "2")
  assert.match((await c.api.overview(c.id)).text, /^Compaction is on\..* Idle compaction is on\. With /)
  await c.api.command(c.id, "off")
  assert.deepEqual([c.record().enabled, c.record().idle, (await c.api.overview(c.id)).idle], [false, false, false])

  const inherited = await chat(t)
  assert.equal(await inherited.api.command(inherited.id, "status"), "Compaction is off. Idle compaction is on.")
  assert.match(await inherited.api.command(inherited.id, "off"), /^Compaction stopped/)
  assert.equal(await inherited.api.idleEnabled(inherited.id), false)
  inherited.chats.set("child", { id: "child", parentID: inherited.id, location: { directory: inherited.directory } })
  await assert.rejects(inherited.api.command("child", "idle on"), /top-level/)
  assert.equal(await inherited.api.idleEnabled("child"), false)
})

test("the plugin compacts a chat left idle, and stops listening once unloaded", async t => {
  t.after(registerProviderCachePolicy("anthropic", CLAUDE_CACHE_POLICY))
  const c = await chat(t)
  const hooks = new Map<string, ((event: any) => any)[]>()
  const events: any[] = []
  let wake = () => {}
  let signal: AbortSignal | undefined
  const dispose = await plugin.setup({
    ...c.ctx, options: { transcripts: tmpdir(), idle: true },
    rpc: { register: async () => {} }, command: { transform: async () => {} }, tool: { transform: async () => {} }, experimental: { push: { hook: async () => {} } },
    event: { async *subscribe(input: any) {
      signal = input.signal
      input.signal.addEventListener("abort", () => wake())
      while (!input.signal.aborted) { while (events.length > 0) yield events.shift(); await new Promise<void>(resolve => { wake = resolve }) }
    } },
    session: { ...c.ctx.session, hook: async (name: string, hook: any) => { hooks.set(name, [...(hooks.get(name) ?? []), hook]) } },
  } as never) as () => Promise<void>
  const settle = async () => { for (let index = 0; index < 5; index++) await new Promise(resolve => setImmediate(resolve)) }
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
  try {
    const trigger = async (name: string, event: object) => { for (const hook of hooks.get(name)!) await hook(event) }
    const emit = async (type: string) => { events.push({ type, data: { sessionID: c.id } }); wake(); await settle() }
    const turn = async () => { await emit("session.execution.started"); await trigger("experimental.idle", { sessionID: c.id, background: [] }); await emit("session.execution.succeeded") }
    await turn()
    await trigger("prompt", { sessionID: c.id })
    mock.timers.tick(50 * minute)
    await settle()
    assert.deepEqual(c.queued, [], "A prompt did not cancel it")
    mock.timers.setTime(0)
    c.history = [user("u1"), { ...reply("a1"), time: { created: Date.now(), completed: Date.now() } }]
    await turn()
    mock.timers.tick(50 * minute)
    await settle()
    assert.equal(c.queued.length, 1)
  } finally {
    await dispose()
    mock.timers.reset()
  }
  assert.equal(signal?.aborted, true)
  assert.equal(idleState.runners.has(c.directory), false)
})

test("size notes start over after a compaction in a root chat without agent compaction", async () => {
  const hooks = new Map<string, (event: any) => Promise<void>>()
  const store = new Map<string, any>()
  const saved: string[] = []
  let history: any[] = []
  await createCheckpointPlugin().setup({
    options: {}, location: { directory: "/checkpoint" }, model: { list: async () => ({ data: models }) },
    rpc: () => ({ state: async () => { throw Object.assign(new Error("none"), { type: "rpc.unavailable" }) } }),
    storage: { get: async (key: string) => store.get(key), set: async (key: string, value: any) => { store.set(key, value) } },
    tool: { hook: async (_: string, hook: any) => { hooks.set("tool", hook) } },
    session: { hook: async (name: string, hook: any) => { hooks.set(name, hook) }, get: async () => ({ id: "root" }), context: async () => history,
      synthetic: async ({ description }: any) => { saved.push(description) } },
  } as never)
  const step = async (...messages: any[]) => {
    history = messages
    await hooks.get("context")!({ sessionID: "root", agent: "build", model: CLAUDE, messages: [] })
    await hooks.get("tool")!({ sessionID: "root", agent: "build", messageID: "m" })
  }
  await step(reply("a1", usage(200_000)))
  const compaction = { id: "c1", type: "compaction", status: "completed" }
  await step(compaction)
  await step(compaction, reply("a2", usage(30_000)))
  await step(compaction, reply("a3", usage(31_000)))
  assert.deepEqual(saved.map(text => text.match(/\d+k/)![0]), ["200k", "30k"])
})

test("queued native idle compaction aborts when delayed past deadline, model-switched, suspended, or overtaken by a returning user", async t => {
  // 1. Delayed dequeue past latestStartAt
  {
    const c = await chat(t)
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    c.time = entry.latestStartAt + 1
    await assert.rejects(c.run(c.queued[0].id), ManualCompactionError)
    assert.equal(c.prompts, 0, "Cold delayed idle compaction paid for a summary")
    assert.equal(c.record(), undefined)
    assert.equal(idleState.intents.has(c.id), false)
  }

  // 2. Same-provider model switch after enqueue
  {
    const c = await chat(t)
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    await assert.rejects(c.run(c.queued[0].id, { providerID: "anthropic", id: CLAUDE_OPUS_55 }), ManualCompactionError)
    assert.equal(c.prompts, 0, "Model-switched idle compaction paid for a summary")
    assert.equal(c.record(), undefined)
  }

  // 3. Provider suspension after enqueue
  {
    const c = await chat(t)
    t.after(() => idleState.suspendedProviders.delete("anthropic"))
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    idleState.suspendedProviders.add("anthropic")
    await assert.rejects(c.run(c.queued[0].id), ManualCompactionError)
    assert.equal(c.prompts, 0, "Suspended provider idle compaction paid for a summary")
    assert.equal(c.record(), undefined)
    idleState.suspendedProviders.delete("anthropic")
  }

  // 4. Returning user message after expectedAssistantID without a subsequent assistant reply
  {
    const c = await chat(t)
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    c.history.push(user("u2", "Wait, stop"))
    assert.equal(await c.policy.check(entry), "drop")
    await assert.rejects(c.run(c.queued[0].id), ManualCompactionError)
    assert.equal(c.prompts, 0, "Returning user idle compaction paid for a summary")
    assert.equal(c.record(), undefined)
  }
})

test("cancelling a queued idle intent via prompt or execution-started frees finalReply and aborts delayed dequeue", async t => {
  for (const trigger of ["prompt", "execution-started", "foreign-inbox"] as const) {
    const c = await chat(t)
    const scheduler = createIdleScheduler({
      directory: c.directory, state: idleState, now: () => c.time,
      qualify: c.policy.qualify, check: c.policy.check, compact: c.api.compactIdle,
    })
    t.after(() => scheduler.dispose())
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    const inboxID = c.queued[0].id
    assert.equal(idleState.intents.get(c.id)?.finalReply, "Reply a1")

    if (trigger === "prompt") scheduler.onPrompt(c.id)
    else if (trigger === "execution-started") scheduler.onExecutionStarted(c.id)
    else scheduler.onInboxEvent(c.id, "msg_other", "enqueued")

    const retained = idleState.intents.get(c.id)
    assert.notEqual(retained, undefined, `${trigger} deleted intent before dequeue`)
    assert.equal(retained?.cancelled, true)
    assert.equal(retained?.finalReply, undefined, `${trigger} retained finalReply after cancel`)

    await assert.rejects(c.run(inboxID), ManualCompactionError)
    assert.equal(c.prompts, 0, `${trigger}: cancelled idle compaction was mistaken for user /compact`)
    assert.equal(idleState.intents.has(c.id), false)
  }

  // Our own inbox enqueue followed by one execution-started does not self-cancel; a second execution-started does.
  {
    const c = await chat(t)
    const scheduler = createIdleScheduler({
      directory: c.directory, state: idleState, now: () => c.time,
      qualify: c.policy.qualify, check: c.policy.check, compact: c.api.compactIdle,
    })
    t.after(() => scheduler.dispose())
    await c.api.compactIdle((await c.policy.qualify(c.id))!)
    const inboxID = c.queued[0].id
    scheduler.onInboxEvent(c.id, inboxID, "enqueued")
    scheduler.onExecutionStarted(c.id)
    scheduler.onInboxEvent(c.id, inboxID, "delivered")
    scheduler.onCompacting(c.id)
    assert.equal(idleState.intents.get(c.id)?.cancelled, false)
    const result = await c.run(inboxID)
    assert.equal(result?.summary, summary)
  }
})

test("abandoned idle intents are swept after the TTL past latestStartAt", async t => {
  const stale = await chat(t)
  const fresh = await chat(t)
  const staleEntry = (await stale.policy.qualify(stale.id))!
  await stale.api.compactIdle(staleEntry)
  assert.equal(idleState.intents.has(stale.id), true)

  // Still retained right at the TTL boundary.
  sweepIdleIntents(idleState, staleEntry.latestStartAt + intentTtlMs)
  assert.equal(idleState.intents.has(stale.id), true)

  // Swept automatically when another intent is added past the TTL, while still recognizing a late dequeue without calling generate.
  const staleInboxID = stale.queued[0].id
  fresh.time = staleEntry.latestStartAt + intentTtlMs + 1
  fresh.history = [user("u1"), { ...reply("a1"), time: { created: fresh.time, completed: fresh.time } }]
  await fresh.api.compactIdle((await fresh.policy.qualify(fresh.id))!)
  assert.equal(idleState.intents.has(stale.id), false)
  assert.equal(idleState.intents.has(fresh.id), true)
  stale.time = fresh.time
  await assert.rejects(stale.run(staleInboxID), (err: unknown) => err instanceof ManualCompactionError && /expired before starting/.test(err.message))
  assert.equal(stale.prompts, 0)
})

test("idle compaction aborts without generating when cancelled or expired during async prep, or when checkpoint is missing", async t => {
  // 1. Prompt cancels during resolve/storage read after checkpoint match, before generation.
  {
    const c = await chat(t)
    await c.api.command(c.id, "2")
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    const inboxID = c.queued[0].id
    const origGet = c.ctx.storage.get
    let cancelled = false
    c.ctx.storage.get = async (key: string) => {
      if (!cancelled && key === `chat/${c.id}`) {
        cancelled = true
        cancelIdleIntent(c.id, idleState, c.time)
      }
      return origGet(key)
    }
    await assert.rejects(c.run(inboxID), (err: unknown) => err instanceof ManualCompactionError && /was cancelled/.test(err.message))
    assert.equal(c.prompts, 0)
    assert.equal(idleState.intents.has(c.id), false)
  }

  // 2. Deadline passes during async prep before generation.
  {
    const c = await chat(t)
    await c.api.command(c.id, "2")
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    const inboxID = c.queued[0].id
    const origGet = c.ctx.storage.get
    c.ctx.storage.get = async (key: string) => {
      if (key === `chat/${c.id}`) c.time = entry.latestStartAt + 1
      return origGet(key)
    }
    await assert.rejects(c.run(inboxID), (err: unknown) => err instanceof ManualCompactionError && /deadline passed/.test(err.message))
    assert.equal(c.prompts, 0)
    assert.equal(idleState.intents.has(c.id), false)
  }

  // 3. Missing running checkpoint in history fails closed before spending generation tokens.
  {
    const c = await chat(t)
    const entry = (await c.policy.qualify(c.id))!
    await c.api.compactIdle(entry)
    const event = { sessionID: c.id as never, model: CLAUDE, agent: "build", system: [], messages: [], tools: [] }
    await assert.rejects(c.api.compacting(event as never), (err: unknown) => err instanceof ManualCompactionError && /no entry for the idle compaction/.test(err.message))
    assert.equal(c.prompts, 0)
    assert.equal(idleState.intents.has(c.id), false)
  }
})

test("Gemini stepping waits for an in-flight idle compaction and delivers the final reply on the first returning step", async t => {
  const c = await chat(t, { model: LEAD })
  c.history = [user("u1"), reply("a1", usage(240_000), LEAD)]
  // Prime `known.get(c.id) === false` as happens on chats that never ran /compaction.
  assert.deepEqual(await c.step(), [])
  assert.equal(known.get(c.id), false)

  let release!: (result: HarnessLiveCompactionResult) => void
  let entered!: () => void
  const compactStarted = new Promise<void>(resolve => { entered = resolve })
  t.after(registerHarnessRuntime({
    background: () => [], stop: async () => "stopped", hold: () => undefined, handoffBlockers: () => [], settle: async () => false,
    compactLive: () => {
      entered()
      return new Promise<HarnessLiveCompactionResult>(resolve => { release = resolve })
    },
  }))

  const entry = (await c.policy.qualify(c.id))!
  const idleDone = c.api.compactIdle(entry)
  await compactStarted

  let stepFinished = false
  const stepPromise = c.step().then(messages => { stepFinished = true; return messages })
  for (let i = 0; i < 10; i++) await Promise.resolve()
  assert.equal(stepFinished, false, "stepping() returned before in-flight Gemini idle compaction finished")

  release({ status: "compacted", tokensBefore: 240_000, tokensAfter: 30_000 })
  const [messages] = await Promise.all([stepPromise, idleDone])
  assert.equal(messages.length, 1)
  assert.equal(messages[0].description, "Compacted while idle")
  assert.match(messages[0].text, /automatically while idle, 240k -> 30k tokens/)
  assert.match(messages[0].text, /<final-reply-before-compaction>\nReply a1\n<\/final-reply-before-compaction>/)
})

test("unexpected errors during a native idle compaction reject with ManualCompactionError instead of falling through", async t => {
  const warn = t.mock.method(console, "warn", () => {})

  // 1. ctx.session.context throws before checkpoint ID can be inspected
  {
    const c = await chat(t)
    await c.api.compactIdle((await c.policy.qualify(c.id))!)
    const inboxID = c.queued[0].id
    c.ctx.session.context = async () => { throw new Error("context exploded") }
    await assert.rejects(c.run(inboxID), ManualCompactionError)
    assert.equal(idleState.intents.get(c.id)?.cancelled, true)
    assert.equal(idleState.intents.get(c.id)?.finalReply, undefined)
  }

  // 2. ctx.storage.get throws after idle intent is matched
  {
    const c = await chat(t)
    await c.api.compactIdle((await c.policy.qualify(c.id))!)
    known.delete(c.id)
    const inboxID = c.queued[0].id
    c.ctx.storage.get = async () => { throw new Error("storage read exploded") }
    await assert.rejects(c.run(inboxID), ManualCompactionError)
  }

  // 3. ctx.session.get throws during idle compaction
  {
    const c = await chat(t)
    await c.api.compactIdle((await c.policy.qualify(c.id))!)
    const inboxID = c.queued[0].id
    c.ctx.session.get = async () => { throw new Error("session lookup exploded") }
    await assert.rejects(c.run(inboxID), ManualCompactionError)
  }

  // 4. Non-idle compaction preserves original non-ManualCompactionError behavior
  {
    const c = await chat(t)
    c.ctx.session.context = async () => { throw new Error("non-idle context exploded") }
    await assert.rejects(c.run("msg_user"), err => !(err instanceof ManualCompactionError) && /non-idle context exploded/.test(String(err)))
  }

  assert.equal(warn.mock.callCount(), 3)
})
