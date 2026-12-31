import assert from "node:assert/strict"
import test from "node:test"
import type { CommandFormInput } from "@opencode-kit/core/command-form"
import { handoffCommand } from "./command.ts"
import { service, type Chain } from "./handoff.ts"

function setup(parents: Record<string, string> = {}) {
  const notices: { sessionID: string; text: string }[] = []
  const forms: CommandFormInput[] = []
  const store = new Map<string, unknown>()
  const ctx = {
    storage: { get: async (key: string) => structuredClone(store.get(key)), set: async (key: string, value: unknown) => { store.set(key, structuredClone(value)) } },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, parentID: parents[sessionID] }),
      instructions: { entry: { put: async () => {} } },
      synthetic: async (input: { sessionID: string; text: string }) => { notices.push(input) },
    },
  } as never
  const execute = handoffCommand(ctx, service(ctx, async () => {}), { open: async input => { forms.push(input) } })
  return { notices, forms, store, run: (sessionID: string, text: string) => execute({ sessionID, prompt: { text } } as never) }
}
const values = (form: CommandFormInput) => form.field.options.map(option => option.value)

test("/handoff with an argument runs at once without a form", async () => {
  const { notices, forms, run } = setup()
  for (const text of ["5", "status", "off", "nonsense"]) await run("ses_a", text)
  assert.deepEqual(forms, [])
  assert.equal(notices[0].text, "Handoff enabled: 5 further handoffs allowed.")
  assert.match(notices[1].text, /^Handoff: on\. Remaining: 5\.\nChat 1, current/)
  assert.equal(notices[2].text, "Handoff stopped.")
  assert.match(notices[3].text, /^Use \/handoff <positive integer>/)
})

test("bare /handoff asks, and the answer runs like a typed argument", async () => {
  const { notices, forms, run } = setup()
  await run("ses_a", " ")
  assert.deepEqual(notices, [])
  assert.equal(forms[0].title, "Session handoff")
  assert.equal(forms[0].field.description, "Handoff is off. Choose how many handoffs to allow, or type any positive number.")
  assert.deepEqual(values(forms[0]), ["3", "5", "1", "10", "status", "cancel"])
  await forms[0].onAnswer("4")
  assert.equal(notices[0].text, "Handoff enabled: 4 further handoffs allowed.")

  await run("ses_a", "")
  assert.equal(forms[1].field.description, "Handoff: on. Remaining: 4. Choose how many handoffs to allow, or type any positive number.")
  assert.deepEqual(values(forms[1]), ["3", "5", "1", "10", "off", "status", "cancel"])
  await forms[1].onAnswer("lots")
  assert.match(notices[1].text, /^Use \/handoff <positive integer>/)
})

test("bare /handoff shows the status where the allowance cannot be set", async () => {
  const { notices, forms, store, run } = setup({ ses_child: "ses_a" })
  await run("ses_child", "")
  assert.equal(notices[0].text, "Handoff is off.")

  const entry = { children: [], running: [], peakConcurrency: 0 }
  const chain: Chain = { version: 1, enabled: true, remaining: 2, used: 1, sessions: [
    { ...entry, sessionID: "ses_a", state: "completed", successor: "ses_b" }, { ...entry, sessionID: "ses_b", state: "active" },
  ] }
  store.set("chain/ses_a", chain).set("member/ses_a", "chain/ses_a").set("member/ses_b", "chain/ses_a")
  await run("ses_a", "")
  assert.match(notices[1].text, /^Handoff: on\. Remaining: 2\.\nChat 1, handed off/)
  assert.deepEqual(forms, [])
  await run("ses_b", "")
  assert.equal(forms.length, 1)
})
