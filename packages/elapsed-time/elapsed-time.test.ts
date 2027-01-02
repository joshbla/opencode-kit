import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import { attachMessageTimestamps, createElapsedTimePlugin, isoLocalMoment, label, messageTimestampBlock, userMessageTimes } from "./elapsed-time.ts"

type Messages = Parameters<typeof attachMessageTimestamps>[0]
type History = Parameters<typeof userMessageTimes>[0]
type Hook = (event: any) => Promise<void> | void
const zone = "America/Denver"
const start = Date.UTC(2026, 9, 6, 22, 2, 5)
const kinds = ["context", "generate", "compaction"] as const

function text(value: string, extra: object = {}) { return { type: "text", text: value, ...extra } }
const media = { type: "media", mediaType: "image/png", data: "AA==" }
function message(id: string | undefined, role: string, ...content: object[]) { return { ...(id === undefined ? {} : { id }), role, content } }
function stored(type: string, id: string, created: unknown) { return { type, id, text: "stored", time: { created } } }
function stamped(value: string, created: number) { return `${value}\n\n${messageTimestampBlock(created, zone)}` }

async function fixture(history: object[]) {
  const hooks = new Map<string, Hook>()
  const state = { history, reads: 0, failure: undefined as Error | undefined }
  const ctx = {
    session: {
      async context() {
        state.reads++
        if (state.failure !== undefined) throw state.failure
        return state.history
      },
      async synthetic() { throw new Error("Unexpected synthetic message") },
      async hook(name: string, action: Hook) { hooks.set(name, action) },
    },
  } as unknown as Plugin.Context
  await createElapsedTimePlugin({ timeZone: zone }).setup(ctx)
  return {
    state,
    hooks,
    async run(kind: string, messages: object[], providerID = "claude-work", sessionID = "ses_root") {
      const event = { sessionID, model: { providerID, id: "model" }, messages }
      await hooks.get(kind)!(event)
      return event.messages as any[]
    },
  }
}

test("formats local times with the offset that applied at that moment", () => {
  assert.equal(isoLocalMoment(start, zone), "2026-10-06T16:02:05-06:00")
  assert.equal(isoLocalMoment(Date.UTC(2027, 0, 2, 8, 7, 26), zone), "2027-01-02T01:07:26-07:00")
  assert.equal(isoLocalMoment(start, "UTC"), "2026-10-06T22:02:05+00:00")
  assert.equal(isoLocalMoment(start, "Asia/Kolkata"), "2026-10-07T03:32:05+05:30")
  assert.equal(isoLocalMoment(start, "America/St_Johns"), "2026-10-06T19:32:05-02:30")
  assert.equal(isoLocalMoment(Date.UTC(2027, 0, 2, 7, 0, 9), zone), "2027-01-02T00:00:09-07:00")
})

test("the offset follows each message across daylight-saving changes", () => {
  const fall = Date.UTC(2026, 10, 1, 8, 0, 0), spring = Date.UTC(2026, 2, 8, 9, 0, 0)
  assert.equal(isoLocalMoment(fall - 1000, zone), "2026-11-01T01:59:59-06:00")
  assert.equal(isoLocalMoment(fall, zone), "2026-11-01T01:00:00-07:00")
  assert.equal(isoLocalMoment(spring - 1000, zone), "2026-03-08T01:59:59-07:00")
  assert.equal(isoLocalMoment(spring, zone), "2026-03-08T03:00:00-06:00")
})

test("normalizes a Unicode minus sign in the offset", t => {
  const original = Intl.DateTimeFormat.prototype.formatToParts
  t.mock.method(Intl.DateTimeFormat.prototype, "formatToParts", function (this: Intl.DateTimeFormat, epoch: number) {
    return original.call(this, epoch).map(part => part.type === "timeZoneName" ? { ...part, value: part.value.replace("-", "\u2212") } : part)
  })
  assert.equal(isoLocalMoment(start, zone), "2026-10-06T16:02:05-06:00")
})

test("the block matches Antigravity's format exactly", () => {
  assert.equal(messageTimestampBlock(Date.UTC(2027, 0, 2, 8, 7, 26), zone),
    "<ADDITIONAL_METADATA>\nThe current local time is: 2027-01-02T01:07:26-07:00.\n</ADDITIONAL_METADATA>")
})

test("only stored user entries with a finite creation time count", () => {
  const history = [stored("user", "msg_1", start), stored("synthetic", "msg_2", start), stored("assistant", "msg_3", start),
    stored("user", "msg_4", undefined), stored("user", "msg_5", Number.NaN), stored("user", "msg_6", "2026")]
  assert.deepEqual([...userMessageTimes(history as unknown as History)], [["msg_1", start]])
})

for (const kind of kinds) {
  test(`${kind} timestamps the first message and keeps the prefix stable in later turns`, async () => {
    const probe = await fixture([stored("user", "msg_1", start)])
    const first = await probe.run(kind, [message("msg_1", "user", text("Work"))])
    assert.deepEqual(first, [message("msg_1", "user", text(stamped("Work", start)))])
    probe.state.history = [stored("user", "msg_1", start), stored("assistant", "msg_2", start + 1000), stored("user", "msg_3", start + 5000)]
    const reply = message("msg_2", "assistant", text("Done"))
    const later = await probe.run(kind, [message("msg_1", "user", text("Work")), reply, message("msg_3", "user", text("More"))])
    assert.equal(JSON.stringify(later[0]), JSON.stringify(first[0]))
    assert.equal(later[1], reply)
    assert.equal(later[2].content[0].text, stamped("More", start + 5000))
  })

  test(`${kind} handles media, empty text and part metadata`, async () => {
    const ids = ["msg_media", "msg_captioned", "msg_leading", "msg_blank", "msg_empty", "msg_meta"]
    const probe = await fixture(ids.map(id => stored("user", id, start)))
    const block = messageTimestampBlock(start, zone)
    const providerMetadata = { anthropic: { cacheControl: { type: "ephemeral" } } }
    const result = await probe.run(kind, [
      message("msg_media", "user", media),
      message("msg_captioned", "user", media, text("Look")),
      message("msg_leading", "user", text("Look"), media),
      message("msg_blank", "user", text(" \n")),
      message("msg_empty", "user"),
      message("msg_meta", "user", text("Work", { providerMetadata })),
    ])
    assert.deepEqual(result.map(item => item.content), [
      [media, text(block)],
      [media, text(stamped("Look", start))],
      [text("Look"), media, text(block)],
      [text(block)],
      [text(block)],
      [text(stamped("Work", start), { providerMetadata })],
    ])
  })

  test(`${kind} leaves synthetic, assistant, tool and unsaved messages unchanged`, async () => {
    const probe = await fixture([stored("user", "msg_1", start), stored("synthetic", "msg_note", start), stored("synthetic", "msg_result", start),
      stored("synthetic", "msg_automation", start), stored("assistant", "msg_reply", start), stored("assistant", "msg_tool", start)])
    const others = [
      message("msg_note", "user", text(`${label}: It has been 1 hour`)),
      message("msg_result", "user", text("<background-result>done</background-result>")),
      message("msg_automation", "user", text("Automation")),
      message("msg_reply", "assistant", text("Done")),
      message("msg_tool", "tool", { type: "tool-result", id: "call_1", name: "read", result: "x" }),
      message("msg_transient", "user", text("Unsaved prompt")),
      message(undefined, "user", text("No ID")),
    ]
    const result = await probe.run(kind, [message("msg_1", "user", text("Work")), ...others])
    assert.equal(result[0].content[0].text, stamped("Work", start))
    assert.deepEqual(result.slice(1), others)
  })
}

test("all three hooks produce the same messages", async () => {
  const probe = await fixture([stored("user", "msg_1", start), stored("user", "msg_2", start + 1000)])
  const results = await Promise.all(kinds.map(kind => probe.run(kind, [message("msg_1", "user", text("Work")), message("msg_2", "user", media)])))
  assert.deepEqual(results[1], results[0])
  assert.deepEqual(results[2], results[0])
})

test("only gemini-lead is skipped", async () => {
  const probe = await fixture([stored("user", "msg_1", start)])
  for (const kind of kinds) {
    const input = [message("msg_1", "user", text("Work"))]
    assert.equal(await probe.run(kind, input, "gemini-lead"), input)
  }
  assert.equal(probe.state.reads, 0)
  for (const provider of ["gemini-api", "claude-work", "openai-work-new", "openrouter-1"]) {
    const [result] = await probe.run("context", [message("msg_1", "user", text("Work"))], provider)
    assert.equal(result.content[0].text, stamped("Work", start), provider)
  }
})

test("does not read the history without an identified user message", async () => {
  const probe = await fixture([stored("user", "msg_1", start)])
  await probe.run("generate", [message(undefined, "user", text("Unsaved")), message("msg_2", "assistant", text("Done"))])
  await probe.run("context", [])
  assert.equal(probe.state.reads, 0)
})

test("attaching twice adds one block, while a quoted older block still gets the message's own timestamp", () => {
  const times = new Map([["msg_1", start], ["msg_2", start], ["msg_quoted", start + 5000]])
  const quoted = `Earlier log:\n${messageTimestampBlock(start, zone)}`
  const once = attachMessageTimestamps([
    message("msg_1", "user", text("Work")),
    message("msg_2", "user", media),
    message("msg_quoted", "user", text(quoted)),
  ] as unknown as Messages, times, zone)
  assert.deepEqual(attachMessageTimestamps(once, times, zone), once)
  assert.equal((once[2].content[0] as { text: string }).text, stamped(quoted, start + 5000))
})

test("never mutates the caller's messages, content or parts", async () => {
  const probe = await fixture([stored("user", "msg_1", start), stored("user", "msg_2", start)])
  const freeze = (value: any): any => {
    for (const item of Object.values(value)) if (typeof item === "object" && item !== null) freeze(item)
    return Object.freeze(value)
  }
  const input = freeze([message("msg_1", "user", text("Work")), message("msg_2", "user", media)])
  const result = await probe.run("context", input)
  assert.notEqual(result, input)
  assert.equal(result[0].content[0].text, stamped("Work", start))
  assert.equal(input[0].content[0].text, "Work")
  assert.equal(input[1].content.length, 1)
})

test("a history failure leaves the messages unchanged and warns once per session", async t => {
  const warnings: unknown[] = []
  t.mock.method(console, "warn", (value: unknown) => { warnings.push(value) })
  const probe = await fixture([])
  probe.state.failure = new Error("Synthetic history failure")
  for (const kind of kinds) {
    const input = [message("msg_1", "user", text("Work"))]
    assert.equal(await probe.run(kind, input), input)
    assert.deepEqual(input, [message("msg_1", "user", text("Work"))])
  }
  await probe.run("context", [message("msg_1", "user", text("Work"))], "claude-work", "ses_other")
  await probe.hooks.get("prompt")!({ sessionID: "ses_root", delivery: "steer", prompt: { text: "Back" } })
  assert.deepEqual(warnings, [
    "Message timestamps unavailable for ses_root; work continues.",
    "Message timestamps unavailable for ses_other; work continues.",
    "Elapsed-time note unavailable for ses_root; work continues.",
  ])
})
