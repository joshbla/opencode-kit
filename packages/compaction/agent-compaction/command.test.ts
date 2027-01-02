import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import plugin from "./index.ts"

async function setup(t: TestContext, sessionID: string, parentID?: string) {
  const notices: { text: string; description: string; resume: boolean }[] = []
  const forms: any[] = []
  const events: any[] = []
  let wake = () => {}
  let execute!: (input: any) => Promise<void>
  let createError: Error | undefined
  const store = new Map<string, unknown>()
  const cleanup = await plugin.setup({
    options: { transcripts: "/tmp/opencode-kit-transcripts" },
    location: { directory: `/tmp/${sessionID}` },
    storage: { get: async (key: string) => store.get(key), set: async (key: string, value: unknown) => { store.set(key, value) } },
    rpc: { register: async () => ({}) },
    command: { transform: async (edit: any) => edit({ add: (definition: any) => { execute = definition.execute } }) },
    tool: { transform: async () => {} },
    model: { list: async () => ({ data: [] }) },
    experimental: { push: { hook: async () => {} } },
    event: {
      async *subscribe({ signal, types }: { signal: AbortSignal; types: string[] }) {
        if (!types.includes("form.replied")) return
        signal.addEventListener("abort", () => wake())
        while (!signal.aborted) {
          while (events.length > 0) yield events.shift()
          await new Promise<void>(resolve => { wake = resolve })
        }
      },
    },
    session: {
      hook: async () => {},
      get: async () => ({ id: sessionID, parentID, location: { directory: "/tmp" } }),
      context: async () => [],
      instructions: { entry: { put: async () => {} } },
      synthetic: async (input: any) => { notices.push(input) },
      form: {
        create: async (input: any) => { if (createError !== undefined) throw createError; forms.push(input) },
        get: async () => ({ state: { status: "pending" } }),
        cancel: async () => {},
      },
    },
  } as never)
  t.after(() => (cleanup as () => void)())
  return {
    notices, forms, store,
    failForms: (error: Error) => { createError = error },
    run: (text: string) => execute({ sessionID, prompt: { text } }),
    async answer(value: string) {
      events.push({ type: "form.replied", data: { id: forms.at(-1).id, sessionID, answer: { action: value } } })
      wake()
      await new Promise(resolve => setTimeout(resolve, 20))
    },
  }
}
const values = (form: any) => form.fields[0].options.map((option: any) => option.value)

test("/compaction with an argument runs at once without a form", async t => {
  const chat = await setup(t, "ses_compaction_explicit")
  for (const text of ["2", " status ", "off", "nonsense"]) await chat.run(text)
  assert.deepEqual(chat.forms, [])
  assert.match(chat.notices[0].text, /^Compaction enabled: the agent may compact this chat 2 more times/)
  assert.match(chat.notices[1].text, /^Compaction is on\./)
  assert.match(chat.notices[2].text, /^Compaction stopped/)
  assert.match(chat.notices[3].text, /^Use \/compaction <positive integer>/)
  assert.ok(chat.notices.every(notice => notice.resume === false))
})

test("bare /compaction asks, and the answer runs like a typed argument", async t => {
  const chat = await setup(t, "ses_compaction_bare")
  await chat.run("  ")
  assert.deepEqual(chat.notices, [])
  assert.equal(chat.forms[0].title, "Compaction")
  assert.equal(chat.forms[0].fields[0].description, "Compaction is off. Choose how many compactions to allow before handoff, or type any positive number.")
  assert.deepEqual(values(chat.forms[0]), ["2", "1", "3", "5", "idle on", "status", "cancel"])
  await chat.answer("4")
  assert.match(chat.notices[0].text, /^Compaction enabled: the agent may compact this chat 4 more times/)

  // Past compactions count in the summary, but their log is left to the full status.
  const key = "chat/ses_compaction_bare"
  const span = { id: "msg_1", by: "agent", at: 0, tokens: 1, covers: "earlier work", userMessages: 0, transcript: null, source: "antigravity", cost: 1 }
  chat.store.set(key, { ...chat.store.get(key) as object, remaining: 3, spans: [span] })
  await chat.run("")
  assert.deepEqual(values(chat.forms[1]), ["2", "1", "3", "5", "idle on", "off", "status", "cancel"])
  assert.match(chat.forms[1].fields[0].description, /^Compaction is on\. The agent has compacted this chat 1 of 4 times;.*No model has answered here yet/)
  assert.doesNotMatch(chat.forms[1].fields[0].description, /earlier work/)
  await chat.answer("lots")
  assert.match(chat.notices[1].text, /^Use \/compaction <positive integer>/)
})

test("bare /compaction shows a sub-agent its status, and reports a form that cannot open", async t => {
  const child = await setup(t, "ses_compaction_child", "ses_parent")
  await child.run("")
  assert.deepEqual(child.forms, [])
  assert.deepEqual(child.notices.map(notice => notice.text), ["Compaction is off."])

  const chat = await setup(t, "ses_compaction_no_form")
  chat.failForms(new Error("no forms here"))
  await chat.run("")
  assert.deepEqual(chat.notices.map(notice => notice.text), ["no forms here"])
})

test("/compaction idle on and off reach the chat from an argument and from the form", async t => {
  const chat = await setup(t, "ses_compaction_idle")
  await chat.run("idle on")
  assert.match(chat.notices[0].text, /^Idle compaction is on for this chat/)
  await chat.run("")
  assert.deepEqual(values(chat.forms[0]), ["2", "1", "3", "5", "idle off", "off", "status", "cancel"])
  assert.match(chat.forms[0].fields[0].description, /^Compaction is off\. Idle compaction is on\. Choose/)
  await chat.answer("idle off")
  assert.match(chat.notices[1].text, /^Idle compaction is off for this chat/)
})
