import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { afkField, createAfkPlugin, readState } from "./afk.ts"

async function setup(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "afk-test-"))
  const stateFile = join(directory, "afk.json")
  const notices: { text: string; description: string }[] = []
  const forms: any[] = []
  const events: any[] = []
  let wake = () => {}
  let noticeError: Error | undefined
  let execute!: (input: any) => Promise<void>
  const cleanup = await createAfkPlugin().setup({
    options: { stateFile },
    location: { directory },
    command: { transform: async (edit: any) => edit({ add: (definition: any) => { execute = definition.execute } }) },
    tool: { hook: async () => {} },
    experimental: { push: { hook: async () => {} } },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        signal.addEventListener("abort", () => wake())
        while (!signal.aborted) {
          while (events.length > 0) yield events.shift()
          await new Promise<void>(resolve => { wake = resolve })
        }
      },
    },
    session: {
      hook: async () => {},
      get: async ({ sessionID }: { sessionID: string }) => ({ parentID: sessionID === "ses_child" ? "ses_a" : undefined }),
      synthetic: async (input: any) => { if (noticeError !== undefined) throw noticeError; notices.push(input) },
      form: {
        create: async (input: any) => { forms.push(input) },
        get: async () => ({ state: { status: "pending" } }),
        cancel: async () => {},
      },
    },
  } as never)
  t.after(async () => {
    await (cleanup as () => Promise<void>)()
    await rm(directory, { recursive: true, force: true })
  })
  return {
    stateFile, notices, forms,
    failNotices: (error: Error) => { noticeError = error },
    state: () => readState(stateFile),
    run: (text: string, sessionID = "ses_a") => execute({ sessionID, prompt: { text } }),
    replyOnly(value: string) {
      const form = forms.at(-1)
      events.push({ type: "form.replied", data: { id: form.id, sessionID: form.sessionID, answer: { action: value } } })
      wake()
    },
    async answer(value: string) {
      const before = notices.length
      this.replyOnly(value)
      for (let tries = 0; notices.length === before && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 10))
    },
  }
}
const values = (field: { options: readonly { value: string }[] }) => field.options.map(option => option.value)

test("/afk with an argument runs at once without a form", async t => {
  const chat = await setup(t)
  await chat.run("lunch")
  assert.deepEqual(await chat.state(), { sessions: { ses_a: { note: "lunch" } } })
  await chat.run("back")
  assert.deepEqual(await chat.state(), { sessions: {} })
  await chat.run("all")
  assert.deepEqual(await chat.state(), { all: {}, sessions: {} })
  await chat.run("back all")
  assert.deepEqual(await chat.state(), { sessions: {} })
  assert.deepEqual(chat.forms, [])
  assert.deepEqual(chat.notices.map(notice => notice.description), ["AFK on", "AFK off", "AFK on everywhere", "AFK off everywhere"])
})

test("bare /afk asks, and answers run like typed arguments", async t => {
  const chat = await setup(t)
  await chat.run("")
  assert.deepEqual(chat.notices, [])
  assert.deepEqual(await chat.state(), { sessions: {} })
  assert.equal(chat.forms[0].title, "AFK")
  await chat.answer("__afk_on__")
  assert.deepEqual(await chat.state(), { sessions: { ses_a: {} } })
  await chat.run(" ")
  assert.equal(chat.forms[1].fields[0].options[0].value, "back")
  await chat.answer("all back at 4pm")
  assert.deepEqual(await chat.state(), { all: { note: "back at 4pm" }, sessions: {} })
  await chat.run("")
  await chat.answer("back all")
  assert.deepEqual(await chat.state(), { sessions: {} })
  assert.deepEqual(chat.notices.map(notice => notice.description), ["AFK on", "AFK on everywhere", "AFK off everywhere"])
})

test("bare /afk in a sub-agent chat turns AFK on there without a form", async t => {
  const chat = await setup(t)
  await chat.run("", "ses_child")
  assert.deepEqual(chat.forms, [])
  assert.deepEqual(await chat.state(), { sessions: { ses_child: {} } })
})

test("bare /afk still opens over a malformed state file and can replace it", async t => {
  const chat = await setup(t)
  await writeFile(chat.stateFile, "{")
  await chat.run("")
  assert.deepEqual(values(chat.forms[0].fields[0]), ["all", "back all", "cancel"])
  assert.equal(chat.forms[0].fields[0].custom, undefined)
  assert.doesNotMatch(chat.forms[0].fields[0].description, /note/)
  await chat.answer("all")
  assert.deepEqual(await chat.state(), { all: {}, sessions: {} })
})

test("an answer that cannot be saved says so without naming local files", async t => {
  const chat = await setup(t)
  const warn = t.mock.method(console, "warn", () => {})
  await chat.run("")
  await writeFile(chat.stateFile, "{")
  await chat.answer("lunch")
  assert.equal(chat.notices[0].description, "AFK not changed")
  assert.equal(chat.notices[0].text.includes(chat.stateFile), false)
  assert.equal(warn.mock.callCount(), 1)
})

test("an answer that was saved is not reported as failed when its confirmation fails", async t => {
  const chat = await setup(t)
  const warned = new Promise<string>(resolve => { t.mock.method(console, "warn", resolve) })
  await chat.run("")
  chat.failNotices(new Error("no notices"))
  // Trigger the form answer directly without waiting 1s for a notice that intentionally throws.
  chat.replyOnly("lunch")
  assert.match(await warned, /AFK was changed for ses_a, but its confirmation could not be shown/)
  assert.deepEqual(chat.notices, [])
  assert.deepEqual(await chat.state(), { sessions: { ses_a: { note: "lunch" } } })
})

test("the form puts the likeliest change first and describes the current state", () => {
  const field = (state: Parameters<typeof afkField>[0]) => afkField(state, "ses_a")
  assert.deepEqual(values(field({ sessions: {} })), ["__afk_on__", "all", "cancel"])
  assert.deepEqual(values(field({ sessions: { ses_a: {} } })), ["back", "back all", "all", "cancel"])
  assert.deepEqual(values(field({ all: {}, sessions: {} })), ["back", "back all", "cancel"])
  assert.deepEqual(values(field({ all: {}, sessions: { ses_a: "back" } })), ["__afk_on__", "all", "back all", "cancel"])
  assert.equal(field({ sessions: { ses_a: { note: "lunch" } } }).description, 'AFK is on for this chat. Note: "lunch". Choose an option or type a custom away note.')
})
