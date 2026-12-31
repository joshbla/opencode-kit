import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createCommandForms, type CommandFormOptions } from "./command-form.ts"

type State = { status: "pending" } | { status: "answered"; answer: Record<string, unknown> } | { status: "cancelled" }
type Event = { type: string; data: { id: string; sessionID: string; answer?: Record<string, unknown> } }

const tagged = (tag: string, message: string) => Object.assign(new Error(message), { _tag: tag })

function fakeHost() {
  const forms = new Map<string, { input: any; state: State }>()
  const streams = new Set<{ queue: Event[]; wake: () => void; ended: boolean }>()
  const cancelled: string[] = []
  const host = {
    forms, streams, cancelled,
    subscriptions: 0,
    pushHook: undefined as ((event: any) => unknown) | undefined,
    beforeCancel: undefined as ((id: string) => void) | undefined,
    createError: undefined as Error | undefined,
    cancelError: undefined as Error | undefined,
    getError: undefined as Error | undefined,
    creating: undefined as ((id: string) => Promise<void> | void) | undefined,
    pending: () => [...forms.keys()].filter(id => forms.get(id)!.state.status === "pending"),
    ids: () => [...forms.keys()],
    emit(event: Event) { for (const stream of streams) { stream.queue.push(event); stream.wake() } },
    /** Stores the answer, and delivers its event unless `silent`. */
    reply(id: string, answer: Record<string, unknown>, silent = false) {
      const form = forms.get(id)!
      form.state = { status: "answered", answer }
      if (!silent) host.emit({ type: "form.replied", data: { id, sessionID: form.input.sessionID, answer } })
    },
    disconnect() { for (const stream of streams) { stream.ended = true; stream.wake() } },
    ctx: {
      experimental: { push: { hook: async (_name: string, hook: (event: any) => unknown) => { host.pushHook = hook } } },
      event: {
        async *subscribe({ signal }: { signal: AbortSignal }) {
          host.subscriptions++
          const stream = { queue: [] as Event[], wake: () => {}, ended: false }
          streams.add(stream)
          signal.addEventListener("abort", () => { stream.ended = true; stream.wake() })
          try {
            for (;;) {
              while (stream.queue.length > 0) yield stream.queue.shift()!
              if (stream.ended || signal.aborted) return
              await new Promise<void>(resolve => { stream.wake = resolve })
            }
          } finally { streams.delete(stream) }
        },
      },
      session: {
        form: {
          async create(input: any) {
            await delay(1)
            await host.creating?.(input.id)
            if (host.createError !== undefined) throw host.createError
            forms.set(input.id, { input, state: { status: "pending" } })
          },
          async get({ sessionID, formID }: { sessionID: string; formID: string }) {
            if (host.getError !== undefined) throw host.getError
            const form = forms.get(formID)
            if (form === undefined || form.input.sessionID !== sessionID) throw tagged("Form.NotFoundError", "Form not found")
            return { ...form.input, state: form.state }
          },
          async cancel({ sessionID, formID }: { sessionID: string; formID: string }) {
            host.beforeCancel?.(formID)
            if (host.cancelError !== undefined) throw host.cancelError
            const form = forms.get(formID)
            if (form === undefined) throw tagged("Form.NotFoundError", "Form not found")
            if (form.state.status !== "pending") throw tagged("Form.AlreadySettledError", "Form already settled")
            form.state = { status: "cancelled" }
            cancelled.push(formID)
            host.emit({ type: "form.cancelled", data: { id: formID, sessionID } })
          },
        },
      },
    },
  }
  return host
}

async function setup(t: TestContext, options: Partial<CommandFormOptions> = {}, host = fakeHost()) {
  const forms = await createCommandForms(host.ctx as never, { prefix: "frm_cmd_test_", reconnectMs: 5, ...options })
  t.after(() => forms.dispose())
  const answers: string[] = []
  const open = (sessionID = "ses_a") => forms.open({
    sessionID, title: "Test",
    field: { key: "action", title: "Pick", options: [{ value: "1", label: "One" }, { value: "cancel", label: "Cancel" }], custom: true, placeholder: "Any number" },
    onAnswer: value => { answers.push(value) },
  })
  return { host, forms, answers, open }
}
const settled = () => delay(20)

test("opens one required string field as a question and delivers its answer once", async t => {
  const { host, answers, open } = await setup(t)
  assert.equal(host.subscriptions, 0)
  await open()
  const [id] = host.ids()
  assert.match(id, /^frm_cmd_test_[0-9a-f]{32}$/)
  assert.deepEqual(host.forms.get(id)!.input, {
    sessionID: "ses_a", id, title: "Test", metadata: { kind: "question" },
    fields: [{
      key: "action", title: "Pick", type: "string", required: true, custom: true, placeholder: "Any number",
      options: [{ value: "1", label: "One" }, { value: "cancel", label: "Cancel" }],
    }],
  })
  host.reply(id, { action: "7" })
  host.reply(id, { action: "7" })
  await settled()
  assert.deepEqual(answers, ["7"])
  assert.equal(host.subscriptions, 1)
})

test("ignores other sessions, other forms, the cancel choice, blank answers and cancellations", async t => {
  const { host, answers, open } = await setup(t)
  for (const answer of [{ action: "cancel" }, { action: "  " }, {}]) {
    await open()
    host.reply(host.ids().at(-1)!, answer)
    await settled()
  }
  await open()
  const id = host.ids().at(-1)!
  host.emit({ type: "form.replied", data: { id, sessionID: "ses_b", answer: { action: "1" } } })
  host.emit({ type: "form.replied", data: { id: "frm_other", sessionID: "ses_a", answer: { action: "1" } } })
  host.emit({ type: "form.cancelled", data: { id, sessionID: "ses_a" } })
  host.reply(id, { action: "1" })
  await settled()
  assert.deepEqual(answers, [])
})

test("a second form replaces only the same session's pending one, even when opened together", async t => {
  const { host, answers, open } = await setup(t)
  await Promise.all([open("ses_a"), open("ses_b"), open("ses_a")])
  const pending = [...host.forms.values()].filter(form => form.state.status === "pending")
  assert.deepEqual(pending.map(form => form.input.sessionID).sort(), ["ses_a", "ses_b"])
  assert.equal(host.cancelled.length, 1)
  for (const form of pending) host.reply(form.input.id, { action: form.input.sessionID })
  await settled()
  assert.deepEqual(answers.sort(), ["ses_a", "ses_b"])
})

test("replacing a form keeps an answer whose event was missed", async t => {
  const { host, answers, open } = await setup(t)
  await open()
  host.reply(host.ids()[0], { action: "4" }, true)
  await open()
  assert.deepEqual(answers, ["4"])
  assert.deepEqual(host.cancelled, [])
})

test("an unanswered form is cancelled after the timeout", async t => {
  const { host, answers, open } = await setup(t, { timeoutMs: 10 })
  await open()
  await delay(50)
  assert.deepEqual(host.cancelled, host.ids())
  assert.deepEqual(answers, [])
})

test("an answer given as the timeout cancels the form still counts", async t => {
  const { host, answers, open } = await setup(t, { timeoutMs: 10 })
  host.beforeCancel = id => host.reply(id, { action: "2" }, true)
  await open()
  await delay(50)
  assert.deepEqual(answers, ["2"])
  assert.deepEqual(host.cancelled, [])
})

test("an answer given while the event stream is down is found on reconnecting", async t => {
  const { host, answers, open } = await setup(t)
  await open()
  await settled()
  host.disconnect()
  host.reply(host.ids()[0], { action: "3" }, true)
  await delay(50)
  assert.equal(host.subscriptions, 2)
  assert.deepEqual(answers, ["3"])
})

test("a form that cannot be created is reported and forgotten", async t => {
  const { host, open } = await setup(t)
  host.createError = new Error("no forms here")
  await assert.rejects(open(), /no forms here/)
  host.createError = undefined
  await open()
  assert.equal(host.ids().length, 1)
  assert.deepEqual(host.cancelled, [])
})

test("a form that cannot be cancelled is kept instead of stacking another", async t => {
  const { host, answers, open } = await setup(t)
  await open()
  const [id] = host.ids()
  host.cancelError = new Error("busy")
  await assert.rejects(open(), /could not be replaced/)
  host.getError = new Error("busy")
  await assert.rejects(open(), /could not be replaced/)
  assert.deepEqual(host.ids(), [id])
  host.reply(id, { action: "5" })
  await settled()
  assert.deepEqual(answers, ["5"])

  await assert.doesNotReject(open())
  host.cancelError = host.getError = undefined
  await open()
  assert.equal(host.pending().length, 1)
})

test("a form the host no longer has does not block the next one", async t => {
  const { host, open } = await setup(t)
  await open()
  host.forms.clear()
  await open()
  assert.equal(host.pending().length, 1)
})

test("a form that outlives its timeout still takes an answer, and is cancelled once that works", async t => {
  const { host, answers, open } = await setup(t, { timeoutMs: 10 })
  host.cancelError = new Error("busy")
  await open("ses_a")
  await open("ses_b")
  await delay(40)
  const [first, second] = host.ids()
  assert.deepEqual(host.pending(), [first, second])
  host.reply(first, { action: "6" })
  await settled()
  assert.deepEqual(answers, ["6"])
  host.cancelError = undefined
  await delay(40)
  assert.deepEqual(host.cancelled, [second])
})

test("push notifications are skipped only for forms this helper has open", async t => {
  const { host, open } = await setup(t)
  const skipped = (type: string, id: string) => {
    const event = { type, id, skip: false }
    host.pushHook!(event)
    return event.skip
  }
  let whileCreating: boolean | undefined
  host.creating = id => { whileCreating = skipped("form", id) }
  await open()
  const [id] = host.ids()
  assert.equal(whileCreating, true)
  assert.equal(skipped("form", id), true)
  assert.equal(skipped("plugin", id), false)
  assert.equal(skipped("form", "frm_cmd_test_1"), false)
  host.reply(id, { action: "1" })
  await settled()
  assert.equal(skipped("form", id), false)
})

test("unloading closes open forms, so a reloaded plugin starts clean", async t => {
  const old = await setup(t)
  const { host } = old
  await old.open("ses_a")
  await old.open("ses_b")
  await old.open("ses_c")
  const [a, b, c] = host.ids()
  // Answered just before the unload, with its event never delivered.
  host.reply(b, { action: "2" }, true)
  await old.forms.dispose()
  assert.deepEqual(host.cancelled, [a, c])
  assert.deepEqual(old.answers, ["2"])
  await settled()
  assert.equal(host.streams.size, 0)
  assert.equal(host.subscriptions, 1)
  await old.open()
  assert.equal(host.ids().length, 3)

  const reloaded = await setup(t, {}, host)
  await reloaded.open("ses_a")
  const [id] = host.pending()
  assert.equal(host.pending().length, 1)
  host.reply(id, { action: "3" })
  await settled()
  assert.deepEqual([old.answers, reloaded.answers], [["2"], ["3"]])
})

test("a form whose creation finishes after unloading is closed at once without running callbacks", async t => {
  const { host, forms, answers, open } = await setup(t)
  let finish = () => {}
  const started = new Promise<void>(resolve => { host.creating = () => { resolve(); return new Promise<void>(done => { finish = done }) } })
  const opened = open()
  await started
  await forms.dispose()
  assert.deepEqual(host.ids(), [])
  finish()
  await opened
  assert.equal(host.ids().length, 1)
  assert.deepEqual(host.cancelled, host.ids())
  assert.deepEqual(answers, [])
})

test("a late-created form answered right before cancel after unloading never fires onAnswer post-dispose", async t => {
  const { host, forms, answers, open } = await setup(t)
  let finish = () => {}
  const started = new Promise<void>(resolve => { host.creating = () => { resolve(); return new Promise<void>(done => { finish = done }) } })
  const opened = open()
  await started
  await forms.dispose()
  host.beforeCancel = id => { host.reply(id, { action: "9" }, true) }
  const warn = t.mock.method(console, "warn", () => {})
  finish()
  await opened
  assert.deepEqual(answers, [])
  assert.equal(warn.mock.callCount(), 1)
})

test("unloading waits for an already-answered form's asynchronous callback", async t => {
  const host = fakeHost()
  const forms = await createCommandForms(host.ctx as never, { prefix: "frm_cmd_test_", reconnectMs: 5 })
  t.after(() => forms.dispose())
  let finish = () => {}
  const started = new Promise<void>(resolve => {
    void forms.open({
      sessionID: "ses_a", title: "Test",
      field: { key: "action", title: "Pick", options: [{ value: "1", label: "One" }] },
      onAnswer: async value => {
        resolve()
        await new Promise<void>(done => { finish = done })
        completed.push(value)
      },
    })
  })
  const completed: string[] = []
  await delay(10)
  const [id] = host.ids()
  host.reply(id, { action: "1" }, true)
  let disposed = false
  const disposing = forms.dispose().then(() => { disposed = true })
  await started
  await delay(10)
  assert.equal(disposed, false)
  finish()
  await disposing
  assert.deepEqual(completed, ["1"])
})

test("unloading finishes when a form cannot be closed", async t => {
  const { host, forms, open } = await setup(t)
  const warn = t.mock.method(console, "warn", () => {})
  await open()
  host.cancelError = new Error("busy")
  await forms.dispose()
  assert.match(String(warn.mock.calls[0].arguments[0]), /could not be closed while unloading/)
})

test("a prefix outside OpenCode's form IDs is refused", async () => {
  await assert.rejects(createCommandForms(fakeHost().ctx as never, { prefix: "cmd_" }), /must start with frm_/)
})
