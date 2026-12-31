import assert from "node:assert/strict"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import {
  attachNoticeStorage,
  flushNoticeStorage,
  forgetNoticeSession,
  HANDOFF_OPENING_PREFIX,
  isAutomaticActivity,
  isAutomation,
  isHandoffOpening,
  isMaintenanceRequest,
  isPauseBoundary,
  isRestartNotice,
  isSyntheticRestartNotice,
  isWrapUp,
  kitMetadata,
  MAINTENANCE_TEXT,
  noticeOrigin,
  PAUSE_BOUNDARY_TEXT,
  recordNotice,
  resetNoticeMemoryForTest,
  resolveNoticeOrigin,
  withKitMetadata,
  WRAP_UP_LABEL,
  type JsonRecord,
  type JsonValue,
  type KitMessageKind,
  type NoticeOrigin,
  type NoticeStorage,
  type RequestMessage,
} from "./messages.ts"

const textPart = (text: string) => ({ type: "text", text })

function memoryStorage(): NoticeStorage & { readonly data: Map<string, unknown>; gets: number; sets: number } {
  const data = new Map<string, unknown>()
  const store = {
    data,
    gets: 0,
    sets: 0,
    async get(key: string) { store.gets++; return data.get(key) },
    async set(key: string, value: unknown) { store.sets++; data.set(key, structuredClone(value)) },
    async remove(key: string) { data.delete(key) },
  }
  return store
}

// ---------------------------------------------------------------------------
// 1. Structured `metadata.kit` taxonomy
// ---------------------------------------------------------------------------

test("kitMetadata validates all valid kinds and optional origins", () => {
  const kinds: KitMessageKind[] = [
    "automation",
    "restart",
    "maintenance",
    "wrap-up",
    "pause-boundary",
    "handoff-opening",
    "command",
    "channel",
    "parent",
  ]
  for (const kind of kinds) {
    assert.deepEqual(kitMetadata({ kit: { version: 1, kind } }), { version: 1, kind })
    assert.deepEqual(kitMetadata({ kit: { version: 1, kind, origin: undefined } }), { version: 1, kind })
  }
  const origins: NoticeOrigin[] = ["command", "parent", "channel"]
  for (const origin of origins) {
    assert.deepEqual(kitMetadata({ kit: { version: 1, kind: origin, origin } }), { version: 1, kind: origin, origin })
  }
})

test("kitMetadata rejects absent, inherited, and malformed shapes fail-closed", () => {
  const inherited = Object.create({ kit: { version: 1, kind: "maintenance" } })
  const badInputs: unknown[] = [
    undefined,
    null,
    "maintenance",
    42,
    [],
    {},
    inherited,
    { kit: undefined },
    { kit: null },
    { kit: "maintenance" },
    { kit: [] },
    { kit: { kind: "maintenance" } },
    { kit: { version: 2, kind: "maintenance" } },
    { kit: { version: "1", kind: "maintenance" } },
    { kit: { version: 1, kind: "unknown" } },
    { kit: { version: 1, kind: "toString" } },
    { kit: { version: 1, kind: 123 } },
    { kit: { version: 1, kind: "command", origin: "user" } },
    { kit: { version: 1, kind: "command", origin: null } },
    { kit: { version: 1, kind: "command", origin: 1 } },
  ]
  for (const input of badInputs) {
    assert.equal(kitMetadata(input), undefined, `expected undefined for ${String(input)}`)
  }
})

test("withKitMetadata preserves existing keys and never mutates inputs", () => {
  const existing: JsonRecord = { source: "orchestration", action: "pause", from: "ses_1" }
  const kitInput = { kind: "pause-boundary" as const }
  const merged = withKitMetadata(existing, kitInput)

  assert.deepEqual(existing, { source: "orchestration", action: "pause", from: "ses_1" })
  assert.deepEqual(merged, {
    source: "orchestration",
    action: "pause",
    from: "ses_1",
    kit: { version: 1, kind: "pause-boundary" },
  })
  assert.notEqual(merged, existing)

  // Mutating returned kit does not affect a fresh call or original metadata.
  ;(merged.kit as Record<string, JsonValue>).kind = "restart"
  assert.equal(kitMetadata(existing), undefined)

  const fromUndefined = withKitMetadata(undefined, { version: 1, kind: "command", origin: "command" })
  assert.deepEqual(fromUndefined, { kit: { version: 1, kind: "command", origin: "command" } })
  assert.deepEqual(kitMetadata(fromUndefined), { version: 1, kind: "command", origin: "command" })

  const omittedOrigin = withKitMetadata({ keep: true }, { kind: "wrap-up", origin: undefined })
  assert.equal(Object.hasOwn(omittedOrigin.kit as object, "origin"), false)

  // Compile-time check: directly assignable to SessionSyntheticInput["metadata"] and SessionPromptInput["metadata"] without casts.
  const syntheticMeta: Parameters<Plugin.Context["session"]["synthetic"]>[0]["metadata"] = fromUndefined
  const promptMeta: Parameters<Plugin.Context["session"]["prompt"]>[0]["metadata"] = merged
  assert.equal(syntheticMeta, fromUndefined)
  assert.equal(promptMeta, merged)
})

// ---------------------------------------------------------------------------
// 2. Canonical constants & dual-read predicates
// ---------------------------------------------------------------------------

test("canonical constants match existing legacy strings exactly", () => {
  assert.equal(
    MAINTENANCE_TEXT,
    "Keep-warm (OpenCode local plugin): keepalive ping that keeps this conversation's prompt cache warm while your manager may still resume you. This is not a task. Reply with only OK and use no tools.",
  )
  assert.equal(PAUSE_BOUNDARY_TEXT, "A safe-boundary task pause was requested. Do not start another task step.")
  assert.equal(WRAP_UP_LABEL, "Session wrap-up (OpenCode local plugin)")
  assert.equal(HANDOFF_OPENING_PREFIX, "Handoff note from the previous session, not the user:")
})

test("isAutomation recognizes kit, legacy message metadata, and legacy raw metadata, and fails closed", () => {
  // Kit format
  assert.equal(isAutomation({ role: "user", content: "run", metadata: withKitMetadata(undefined, { kind: "automation" }) }), true)
  assert.equal(isAutomation({ type: "synthetic", text: "run", metadata: { kit: { version: 1, kind: "automation" } } }), true)
  assert.equal(isAutomation({ kit: { version: 1, kind: "automation" } }), true)

  // Legacy format (both full messages and direct metadata records)
  const legacyMeta = { source: "automation", automation: { id: "aut_1", name: "nightly", run: 1 } }
  assert.equal(isAutomation(legacyMeta), true)
  assert.equal(isAutomation({ automation: { id: "aut_1", name: "nightly" } }), true)
  assert.equal(isAutomation({ role: "user", content: "Check build", metadata: legacyMeta }), true)
  assert.equal(isAutomation({ type: "synthetic", text: "Check build", metadata: legacyMeta }), true)

  // Non-matching & malformed
  assert.equal(isAutomation(undefined), false)
  assert.equal(isAutomation(null), false)
  assert.equal(isAutomation("automation"), false)
  assert.equal(isAutomation([]), false)
  assert.equal(isAutomation({}), false)
  assert.equal(isAutomation({ metadata: undefined }), false)
  assert.equal(isAutomation({ metadata: null }), false)
  assert.equal(isAutomation({ metadata: "automation" }), false)
  assert.equal(isAutomation({ automation: undefined }), false)
  assert.equal(isAutomation({ automation: null }), false)
  assert.equal(isAutomation({ automation: false }), false)
  assert.equal(isAutomation({ role: "user", content: "hi", automation: { id: "spoof" } }), false)
  assert.equal(isAutomation({ type: "user", text: "hi", automation: { id: "spoof" } }), false)
  assert.equal(isAutomation({ role: "assistant", content: "hi", metadata: legacyMeta }), false)
  assert.equal(isAutomation({ type: "assistant", text: "hi", metadata: { kit: { version: 1, kind: "automation" } } }), false)
  assert.equal(isAutomation({ metadata: { kit: { version: 2, kind: "automation" } } }), false)
  assert.equal(isAutomation({ metadata: { kit: { version: 1, kind: "maintenance" } } }), false)
})

test("isRestartNotice and isSyntheticRestartNotice handle kit, legacy, and malformed messages", () => {
  const legacyRequest = { role: "user", content: "server restarted", metadata: { notice: "restart" } }
  const legacySynthetic = { type: "synthetic", text: "server restarted", metadata: { notice: "restart" } }
  const kitRequest = { role: "user", content: "server restarted", metadata: withKitMetadata(undefined, { kind: "restart" }) }
  const kitSynthetic = { type: "synthetic", text: "server restarted", metadata: withKitMetadata(undefined, { kind: "restart" }) }
  const userHistory = { type: "user", text: "server restarted", metadata: { notice: "restart" } }

  assert.equal(isRestartNotice(legacyRequest), true)
  assert.equal(isRestartNotice(legacySynthetic), true)
  assert.equal(isRestartNotice(kitRequest), true)
  assert.equal(isRestartNotice(kitSynthetic), true)
  assert.equal(isRestartNotice(userHistory), true)
  assert.equal(isRestartNotice({ metadata: { notice: "restart" } }), true)

  assert.equal(isSyntheticRestartNotice(legacySynthetic), true)
  assert.equal(isSyntheticRestartNotice(kitSynthetic), true)
  assert.equal(isSyntheticRestartNotice(legacyRequest), false)
  assert.equal(isSyntheticRestartNotice(kitRequest), false)
  assert.equal(isSyntheticRestartNotice(userHistory), false)

  // Non-input roles and malformed values fail closed
  const bad: unknown[] = [
    undefined,
    null,
    "restart",
    [],
    {},
    { role: "assistant", content: "restarted", metadata: { notice: "restart" } },
    { type: "assistant", text: "restarted", metadata: { kit: { version: 1, kind: "restart" } } },
    { type: "synthetic", metadata: { notice: "other" } },
    { type: "synthetic", metadata: { kit: { version: 2, kind: "restart" } } },
    { type: "synthetic", metadata: { kit: { version: 1, kind: "maintenance" } } },
    { type: "synthetic", metadata: "restart" },
  ]
  for (const item of bad) {
    assert.equal(isRestartNotice(item), false)
    assert.equal(isSyntheticRestartNotice(item), false)
  }
})

test("isPauseBoundary matches kit, legacy orchestration metadata, and exact text only", () => {
  assert.equal(isPauseBoundary({ role: "user", content: "paused", metadata: withKitMetadata(undefined, { kind: "pause-boundary" }) }), true)
  assert.equal(isPauseBoundary({ metadata: { kit: { version: 1, kind: "pause-boundary" } } }), true)
  assert.equal(isPauseBoundary({ type: "synthetic", text: "other", metadata: { source: "orchestration", action: "pause", from: "ses_root" } }), true)
  assert.equal(isPauseBoundary({ type: "synthetic", text: PAUSE_BOUNDARY_TEXT }), true)
  assert.equal(isPauseBoundary({ role: "user", content: PAUSE_BOUNDARY_TEXT }), true)
  assert.equal(isPauseBoundary({ role: "user", content: [textPart(PAUSE_BOUNDARY_TEXT)] }), true)
  assert.equal(isPauseBoundary({ role: "user", content: [textPart("<system-update>\nnotice\n</system-update>"), textPart(PAUSE_BOUNDARY_TEXT)] }), true)

  // Non-matches & malformed
  assert.equal(isPauseBoundary({ type: "synthetic", text: "other", metadata: { source: "orchestration", action: "steer" } }), false)
  assert.equal(isPauseBoundary({ type: "synthetic", text: "other", metadata: { source: "orchestration", action: "resume" } }), false)
  assert.equal(isPauseBoundary({ role: "user", content: `Quoted: ${PAUSE_BOUNDARY_TEXT}` }), false)
  assert.equal(isPauseBoundary({ role: "user", content: [textPart(PAUSE_BOUNDARY_TEXT), textPart("Genuine follow-up")] }), false)
  assert.equal(isPauseBoundary({ role: "assistant", content: PAUSE_BOUNDARY_TEXT }), false)
  assert.equal(isPauseBoundary({ type: "assistant", text: PAUSE_BOUNDARY_TEXT }), false)
  assert.equal(isPauseBoundary({ role: "user", content: "x", metadata: { kit: { version: 2, kind: "pause-boundary" } } }), false)
  assert.equal(isPauseBoundary(undefined), false)
  assert.equal(isPauseBoundary(null), false)
  assert.equal(isPauseBoundary([]), false)
})

test("isMaintenanceRequest preserves orchestration-store semantics and supports kit metadata", () => {
  const legacyPing: RequestMessage = { role: "user", content: [textPart(`<note>${MAINTENANCE_TEXT}</note>`)] }
  const kitPing: RequestMessage = { role: "user", content: [textPart("keepalive")], metadata: withKitMetadata(undefined, { kind: "maintenance" }) }

  assert.equal(isMaintenanceRequest([{ role: "user", content: [textPart("work")] }, { role: "assistant", content: [] }, legacyPing]), true)
  assert.equal(isMaintenanceRequest([kitPing]), true)
  assert.equal(isMaintenanceRequest([{ role: "user", content: [], metadata: withKitMetadata(undefined, { kind: "maintenance" }) }]), true)
  assert.equal(isMaintenanceRequest([legacyPing, { role: "assistant", content: [] }, { role: "tool", content: [] }]), true)
  assert.equal(isMaintenanceRequest([legacyPing, { role: "assistant", content: [] }, { role: "user", content: [{ type: "tool-result", id: "call_1", result: "x" }] }]), true)
  assert.equal(isMaintenanceRequest([legacyPing, { role: "user", content: [textPart("<system-update>\ncontext checkpoint\n</system-update>")] }]), true)
  assert.equal(isMaintenanceRequest([{ role: "user", content: [textPart("earlier"), textPart(MAINTENANCE_TEXT)] }]), true)

  // Genuine text after ping clears maintenance
  assert.equal(isMaintenanceRequest([legacyPing, { role: "assistant", content: [] }, { role: "user", content: [textPart("real follow-up")] }]), false)
  assert.equal(isMaintenanceRequest([kitPing, { role: "user", content: [textPart("real follow-up")] }]), false)
  assert.equal(isMaintenanceRequest([{ role: "user", content: [textPart(MAINTENANCE_TEXT), textPart("genuine follow-up")] }]), false)
  assert.equal(isMaintenanceRequest([{ role: "user", content: [textPart(MAINTENANCE_TEXT), textPart("<system-update>\n<b>typed</b>\n</system-update>")] }]), false)

  // Automation, pause-boundary, and decision nudge are NOT maintenance requests
  assert.equal(isMaintenanceRequest([{ role: "user", content: "Check build", metadata: { automation: { id: "aut_1" } } }]), false)
  assert.equal(isMaintenanceRequest([{ role: "user", content: "Check build", metadata: withKitMetadata(undefined, { kind: "automation" }) }]), false)
  assert.equal(isMaintenanceRequest([{ role: "user", content: PAUSE_BOUNDARY_TEXT, metadata: withKitMetadata(undefined, { kind: "pause-boundary" }) }]), false)
  assert.equal(isMaintenanceRequest([{ role: "user", content: "Keep-warm (OpenCode local plugin): decide which subagents to keep" }]), false)

  // Malformed inputs fail closed
  assert.equal(isMaintenanceRequest([]), false)
  assert.equal(isMaintenanceRequest(undefined), false)
  assert.equal(isMaintenanceRequest(null as unknown as undefined), false)
  assert.equal(isMaintenanceRequest([null as unknown as RequestMessage]), false)
  assert.equal(isMaintenanceRequest([{ role: "assistant", content: MAINTENANCE_TEXT }]), false)
  assert.equal(isMaintenanceRequest([{ role: "user", content: "ping", metadata: { kit: { version: 2, kind: "maintenance" } } }]), false)
})

test("isAutomaticActivity matches maintenance, automation, pause-boundary, and legacy automatic text", () => {
  const cases: RequestMessage[] = [
    { role: "user", content: MAINTENANCE_TEXT },
    { role: "user", content: "Keep-warm (OpenCode local plugin): before ending, decide which finished subagents to keep warm" },
    { role: "user", content: PAUSE_BOUNDARY_TEXT },
    { role: "user", content: "Check the build", metadata: { source: "automation", automation: { id: "aut_1", name: "nightly", run: 1 } } },
    { role: "user", content: "Check the build", metadata: withKitMetadata(undefined, { kind: "automation" }) },
    { role: "user", content: "Keep alive", metadata: withKitMetadata(undefined, { kind: "maintenance" }) },
    { role: "user", content: "Hold step", metadata: withKitMetadata(undefined, { kind: "pause-boundary" }) },
    { role: "user", content: "Hold step", metadata: { source: "orchestration", action: "pause", from: "ses_root" } },
  ]
  for (const msg of cases) {
    assert.equal(isAutomaticActivity([{ role: "user", content: "Work" }, msg, { role: "assistant", content: [] }]), true)
    assert.equal(isAutomaticActivity([msg, { role: "user", content: "Thanks" }]), false)
  }

  // Subagent/background results quoting automatic text are NOT automatic activity
  assert.equal(isAutomaticActivity([{ role: "user", content: `<background-result kind="subagent">${MAINTENANCE_TEXT}</background-result>` }]), false)
  assert.equal(isAutomaticActivity([{ role: "user", content: `<subagent id="1">${PAUSE_BOUNDARY_TEXT}</subagent>` }]), false)

  // Normalized system updates and tool-result user messages preserve automatic classification
  const autoMsg: RequestMessage = { role: "user", content: "Check build", metadata: withKitMetadata(undefined, { kind: "automation" }) }
  assert.equal(isAutomaticActivity([autoMsg, { role: "user", content: [textPart("<system-update>\ncheckpoint\n</system-update>")] }]), true)
  assert.equal(isAutomaticActivity([autoMsg, { role: "assistant", content: [] }, { role: "user", content: [{ type: "tool-result", id: "1" }] }]), true)

  // Malformed inputs fail closed
  assert.equal(isAutomaticActivity(undefined), false)
  assert.equal(isAutomaticActivity([]), false)
  assert.equal(isAutomaticActivity([null as unknown as RequestMessage]), false)
  assert.equal(isAutomaticActivity([{ role: "user", content: "hello", metadata: { kit: { version: 2, kind: "automation" } } }]), false)
})

test("isWrapUp matches kit wrap-up and legacy WRAP_UP_LABEL prefix, and fails closed", () => {
  assert.equal(isWrapUp({ role: "user", content: "wrap up", metadata: withKitMetadata(undefined, { kind: "wrap-up" }) }), true)
  assert.equal(isWrapUp({ type: "synthetic", text: "custom", metadata: withKitMetadata(undefined, { kind: "wrap-up" }) }), true)
  assert.equal(isWrapUp({ type: "synthetic", text: `${WRAP_UP_LABEL}: The user is done.` }), true)
  assert.equal(isWrapUp({ role: "user", content: `${WRAP_UP_LABEL}: The user is done.` }), true)
  assert.equal(isWrapUp({ role: "user", content: [textPart("other"), textPart(`${WRAP_UP_LABEL}: The user is done.`)] }), true)
  assert.equal(isWrapUp({ role: "user", content: [{ text: `${WRAP_UP_LABEL}: no type field` }] }), true)

  // Non-matches & malformed
  assert.equal(isWrapUp({ role: "user", content: `Please ignore ${WRAP_UP_LABEL}: now` }), false)
  assert.equal(isWrapUp({ role: "assistant", content: [textPart(`${WRAP_UP_LABEL}: quoted`)] }), false)
  assert.equal(isWrapUp({ type: "assistant", text: `${WRAP_UP_LABEL}: quoted` }), false)
  assert.equal(isWrapUp({ role: "system", content: `${WRAP_UP_LABEL}: system` }), false)
  assert.equal(isWrapUp({ role: "user", content: "wrap up", metadata: { kit: { version: 2, kind: "wrap-up" } } }), false)
  assert.equal(isWrapUp({ role: "user", content: [{ type: "tool-result", text: `${WRAP_UP_LABEL}: tool` }] }), false)
  assert.equal(isWrapUp(undefined), false)
  assert.equal(isWrapUp(null), false)
  assert.equal(isWrapUp(WRAP_UP_LABEL), false)
})

test("isHandoffOpening matches kit handoff-opening and legacy HANDOFF_OPENING_PREFIX, and fails closed", () => {
  assert.equal(isHandoffOpening({ role: "user", content: "summary", metadata: withKitMetadata(undefined, { kind: "handoff-opening" }) }), true)
  assert.equal(isHandoffOpening({ type: "user", text: "summary", metadata: withKitMetadata(undefined, { kind: "handoff-opening" }) }), true)
  assert.equal(isHandoffOpening({ type: "user", text: `${HANDOFF_OPENING_PREFIX}\n\nNext steps\n\nPrevious session ID: ses_1` }), true)
  assert.equal(isHandoffOpening({ role: "user", content: `${HANDOFF_OPENING_PREFIX}\n\nNext steps` }), true)
  assert.equal(isHandoffOpening({ role: "user", content: [textPart(`${HANDOFF_OPENING_PREFIX}\n\nNext steps`)] }), true)

  // Non-matches & malformed
  assert.equal(isHandoffOpening({ type: "user", text: `Quoted: ${HANDOFF_OPENING_PREFIX}` }), false)
  assert.equal(isHandoffOpening({ role: "assistant", content: `${HANDOFF_OPENING_PREFIX}\n\nQuoted` }), false)
  assert.equal(isHandoffOpening({ type: "assistant", text: `${HANDOFF_OPENING_PREFIX}\n\nQuoted` }), false)
  assert.equal(isHandoffOpening({ type: "user", text: "summary", metadata: { kit: { version: 2, kind: "handoff-opening" } } }), false)
  assert.equal(isHandoffOpening({ type: "user", text: "summary", metadata: withKitMetadata(undefined, { kind: "wrap-up" }) }), false)
  assert.equal(isHandoffOpening(undefined), false)
  assert.equal(isHandoffOpening(null), false)
})

// ---------------------------------------------------------------------------
// 3. Durable `notice-origin` store
// ---------------------------------------------------------------------------

test("notice-origin shares the Symbol.for('local.notice-origin.v2') registry and enforces authenticity", () => {
  resetNoticeMemoryForTest()
  for (const origin of ["command", "parent", "channel"] as const) {
    const id = recordNotice(origin, "ses_core_mem", `msg_core_${origin}`, `payload-${origin}`)
    assert.equal(id, `msg_core_${origin}`)
    assert.equal(noticeOrigin("ses_core_mem", id, `payload-${origin}`), origin)
    assert.equal(noticeOrigin("ses_core_mem", id, "tampered"), undefined)
    assert.equal(noticeOrigin("ses_other", id, `payload-${origin}`), undefined)
    assert.equal(noticeOrigin("ses_core_mem", "msg_unknown", `payload-${origin}`), undefined)

    // First record of an ID stands.
    recordNotice(origin, "ses_core_mem", id, "replaced")
    assert.equal(noticeOrigin("ses_core_mem", id, "replaced"), undefined)
    assert.equal(noticeOrigin("ses_core_mem", id, `payload-${origin}`), origin)
  }

  const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("local.notice-origin.v2")]
  assert.ok(registry !== undefined && typeof registry === "object", "must use the canonical process-wide Symbol.for key")
  resetNoticeMemoryForTest()
})

test("notice-origin persists across restart, preserves first durable record, and forgets deleted sessions", async () => {
  resetNoticeMemoryForTest()
  const storage = memoryStorage()
  const detach = attachNoticeStorage(storage)
  try {
    const cmdID = recordNotice("command", "ses_durable", "msg_dur_cmd", "Run /done")
    const parentID = recordNotice("parent", "ses_durable", "msg_dur_parent", "Steer child")
    const channelID = recordNotice("channel", "ses_durable", "msg_dur_chan", "Cross-chat note")
    await flushNoticeStorage()

    // Simulate service restart.
    resetNoticeMemoryForTest()
    assert.equal(noticeOrigin("ses_durable", cmdID, "Run /done"), undefined)
    assert.equal(await resolveNoticeOrigin("ses_durable", cmdID, "Run /done"), "command")
    assert.equal(await resolveNoticeOrigin("ses_durable", parentID, "Steer child"), "parent")
    assert.equal(await resolveNoticeOrigin("ses_durable", channelID, "Cross-chat note"), "channel")

    // Tampered text, wrong session, or unknown ID fail closed.
    assert.equal(await resolveNoticeOrigin("ses_durable", cmdID, "Tampered"), undefined)
    assert.equal(await resolveNoticeOrigin("ses_other", cmdID, "Run /done"), undefined)
    assert.equal(await resolveNoticeOrigin("ses_durable", "msg_missing", "Run /done"), undefined)

    // Post-restart ID collision does not overwrite durable record.
    resetNoticeMemoryForTest()
    recordNotice("channel", "ses_durable", cmdID, "Spoofed after restart")
    await flushNoticeStorage()
    assert.equal(await resolveNoticeOrigin("ses_durable", cmdID, "Spoofed after restart"), undefined)
    assert.equal(await resolveNoticeOrigin("ses_durable", cmdID, "Run /done"), "command")

    // Forgetting removes both cached and durable entries.
    await forgetNoticeSession("ses_durable")
    assert.equal(noticeOrigin("ses_durable", cmdID, "Run /done"), undefined)
    resetNoticeMemoryForTest()
    assert.equal(await resolveNoticeOrigin("ses_durable", cmdID, "Run /done"), undefined)
    assert.equal(await resolveNoticeOrigin("ses_durable", parentID, "Steer child"), undefined)
    assert.equal(storage.data.size, 0)
  } finally {
    await detach()
    resetNoticeMemoryForTest()
  }
})

test("notice-origin flushes pre-attach notices, avoids re-persisting on second attach, and tolerates corrupt storage", async () => {
  resetNoticeMemoryForTest()
  const earlyID = recordNotice("parent", "ses_early", "msg_early", "Recorded before attach")
  const storage1 = memoryStorage()
  const detach1 = attachNoticeStorage(storage1)
  try {
    await flushNoticeStorage()
    const setsAfterFirst = storage1.sets
    assert.ok(setsAfterFirst >= 1)

    const storage2 = memoryStorage()
    const detach2 = attachNoticeStorage(storage2)
    try {
      await flushNoticeStorage()
      assert.equal(storage2.sets, 0, "already-persisted entries should not be replayed into a second storage")
    } finally {
      await detach2()
    }

    resetNoticeMemoryForTest()
    assert.equal(await resolveNoticeOrigin("ses_early", earlyID, "Recorded before attach"), "parent")

    // Corrupt durable entry fails closed without throwing.
    storage1.data.set("notice-origin/s/ses_corrupt", { version: 99, ids: [["id", "digest", "bad-origin"]] })
    assert.equal(await resolveNoticeOrigin("ses_corrupt", "id", "anything"), undefined)
  } finally {
    await detach1()
    resetNoticeMemoryForTest()
  }
})
