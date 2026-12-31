import assert from "node:assert/strict"
import test from "node:test"
import {
  FRAGMENT_CLOSE_FENCE,
  GENERATED_INSTRUCTIONS_BANNER,
  GENERATED_INSTRUCTIONS_NOTICE,
  GENERATED_INSTRUCTIONS_VERSION,
  isRecognizedGeneratedInstructions,
  isValidFragmentId,
  parseGeneratedInstructions,
  projectGeneratedInstructions,
  renderPlainInstructions,
  serializeGeneratedInstructions,
  type InstructionFragment,
} from "./instruction-fragments.ts"

const SAMPLE_FRAGMENTS: readonly InstructionFragment[] = [
  { id: "core.execution", scope: "all", text: "# Execution\n\nRun independent checks in parallel." },
  { id: "personal.posture", scope: "primary", text: "# Posture\n\nAct as primary lead." },
  { id: "core.subagent-contract", scope: "subagent", text: "# Sub-agent\n\nStay within assigned scope." },
  { id: "pack.machine-load.machine-load", scope: "all", text: "Check `machine-status` before heavy work." },
]

test("serializeGeneratedInstructions emits deterministic LF-only fenced wire format and round-trips", () => {
  const serialized = serializeGeneratedInstructions(SAMPLE_FRAGMENTS)
  assert.ok(serialized.startsWith(`${GENERATED_INSTRUCTIONS_BANNER}\n${GENERATED_INSTRUCTIONS_NOTICE}\n\n`))
  assert.ok(serialized.endsWith(`${FRAGMENT_CLOSE_FENCE}\n`))
  assert.equal(serialized.includes("\r"), false)
  assert.equal(isRecognizedGeneratedInstructions(serialized), true)

  const parsed = parseGeneratedInstructions(serialized)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.version, GENERATED_INSTRUCTIONS_VERSION)
  assert.equal(parsed.banner, GENERATED_INSTRUCTIONS_BANNER)
  assert.equal(parsed.notice, GENERATED_INSTRUCTIONS_NOTICE)
  assert.deepEqual(parsed.fragments, SAMPLE_FRAGMENTS)
  assert.equal(serializeGeneratedInstructions(parsed.fragments, { notice: parsed.notice }), serialized)
})

test("serializeGeneratedInstructions supports custom or omitted notice and normalizes CRLF bodies", () => {
  const custom = serializeGeneratedInstructions(
    [{ id: "core.a", scope: "all", text: "\r\nLine 1\r\nLine 2\r\n\r\n" }],
    { notice: "<!-- Custom notice -->" },
  )
  assert.equal(custom.includes("\r"), false)
  const parsedCustom = parseGeneratedInstructions(custom)
  assert.equal(parsedCustom.ok, true)
  if (!parsedCustom.ok) return
  assert.equal(parsedCustom.notice, "<!-- Custom notice -->")
  assert.deepEqual(parsedCustom.fragments, [{ id: "core.a", scope: "all", text: "Line 1\nLine 2" }])

  const noNotice = serializeGeneratedInstructions([{ id: "core.b", scope: "all", text: "Body B" }], { notice: null })
  const parsedNoNotice = parseGeneratedInstructions(noNotice)
  assert.equal(parsedNoNotice.ok, true)
  if (!parsedNoNotice.ok) return
  assert.equal(parsedNoNotice.notice, null)
  assert.deepEqual(parsedNoNotice.fragments, [{ id: "core.b", scope: "all", text: "Body B" }])
})

test("serializeGeneratedInstructions validates IDs, uniqueness, scopes, bodies, and reserved markers", () => {
  assert.throws(() => serializeGeneratedInstructions([]), /zero fragments/)
  assert.throws(() => serializeGeneratedInstructions([{ id: "Core.Bad", scope: "all", text: "x" }]), /Invalid fragment id/)
  assert.throws(() => serializeGeneratedInstructions([{ id: "core..bad", scope: "all", text: "x" }]), /Invalid fragment id/)
  assert.throws(() => serializeGeneratedInstructions([{ id: "-core", scope: "all", text: "x" }]), /Invalid fragment id/)
  assert.throws(() => serializeGeneratedInstructions([{ id: "core_bad", scope: "all", text: "x" }]), /Invalid fragment id/)
  assert.throws(
    () => serializeGeneratedInstructions([
      { id: "core.dup", scope: "all", text: "first" },
      { id: "core.dup", scope: "primary", text: "second" },
    ]),
    /Duplicate fragment id/,
  )
  assert.throws(
    () => serializeGeneratedInstructions([{ id: "core.a", scope: "other" as any, text: "x" }]),
    /Invalid scope/,
  )
  assert.throws(() => serializeGeneratedInstructions([{ id: "core.a", scope: "all", text: "   \n\t " }]), /non-empty/)
  assert.throws(
    () => serializeGeneratedInstructions([{ id: "core.a", scope: "all", text: "bad\rline" }]),
    /carriage return/,
  )
  for (const marker of ["<!-- opencode:fragment", "<!-- /opencode:fragment", "<!-- opencode:instructions"]) {
    assert.throws(
      () => serializeGeneratedInstructions([{ id: "core.a", scope: "all", text: `before\n  ${marker} -->\nafter` }]),
      /reserved marker/,
    )
  }
  assert.throws(
    () => serializeGeneratedInstructions([{ id: "core.a", scope: "all", text: "ok" }], { notice: "not a comment" }),
    /notice/,
  )
  assert.throws(
    () => serializeGeneratedInstructions([{ id: "core.a", scope: "all", text: "ok" }], { notice: "<!-- opencode:fragment -->" }),
    /notice/,
  )
})

test("isValidFragmentId accepts lowercase alphanumeric dot/hyphen IDs only", () => {
  for (const valid of ["a", "core.execution", "pack.machine-load.v2", "personal.01-posture"]) {
    assert.equal(isValidFragmentId(valid), true, valid)
  }
  for (const invalid of ["", "Core.a", "core_a", "core..a", "core.-a", ".core", "core.", "core a"]) {
    assert.equal(isValidFragmentId(invalid), false, invalid)
  }
})

test("isRecognizedGeneratedInstructions requires exact version 1 banner at line 1", () => {
  assert.equal(isRecognizedGeneratedInstructions(`${GENERATED_INSTRUCTIONS_BANNER}\n`), true)
  assert.equal(isRecognizedGeneratedInstructions(`${GENERATED_INSTRUCTIONS_BANNER}\r\n`), true)
  assert.equal(isRecognizedGeneratedInstructions(`<!-- opencode:instructions version="2" -->\n`), false)
  assert.equal(isRecognizedGeneratedInstructions(`  ${GENERATED_INSTRUCTIONS_BANNER}\n`), false)
  assert.equal(isRecognizedGeneratedInstructions(`${GENERATED_INSTRUCTIONS_BANNER} trailing\n`), false)
  assert.equal(isRecognizedGeneratedInstructions("<!-- Generated from global-rules.md and machine-rules.md. -->\n"), false)
  assert.equal(isRecognizedGeneratedInstructions("# Plain AGENTS.md\n"), false)
  assert.equal(isRecognizedGeneratedInstructions(""), false)
})

test("parseGeneratedInstructions preserves normal HTML comments inside fragment bodies and accepts CRLF", () => {
  const body = "# Heading\n<!-- normal comment -->\nParagraph"
  const serialized = serializeGeneratedInstructions([{ id: "core.a", scope: "all", text: body }]).replaceAll("\n", "\r\n")
  const parsed = parseGeneratedInstructions(serialized)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.fragments, [{ id: "core.a", scope: "all", text: body }])
})

test("parseGeneratedInstructions rejects malformed, nested, unclosed, stray, duplicate, and non-column-zero fences", () => {
  const badCases: readonly [string, string][] = [
    ["unsupported version", `<!-- opencode:instructions version="2" -->\n\n<!-- opencode:fragment id="a" scope="all" -->\nx\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["no fragments", `${GENERATED_INSTRUCTIONS_BANNER}\n${GENERATED_INSTRUCTIONS_NOTICE}\n\n`],
    ["unclosed fragment", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nbody\n`],
    ["stray closing fence", `${GENERATED_INSTRUCTIONS_BANNER}\n\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["nested opening fence", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\n<!-- opencode:fragment id="core.b" scope="all" -->\nx\n${FRAGMENT_CLOSE_FENCE}\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["indented opening fence outside", `${GENERATED_INSTRUCTIONS_BANNER}\n\n  <!-- opencode:fragment id="core.a" scope="all" -->\nx\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["indented closing fence inside", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nx\n  ${FRAGMENT_CLOSE_FENCE}\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["malformed attribute order", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment scope="all" id="core.a" -->\nx\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["malformed trailing text on fence", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" --> extra\nx\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["invalid scope", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="both" -->\nx\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["duplicate id", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nx\n${FRAGMENT_CLOSE_FENCE}\n\n<!-- opencode:fragment id="core.a" scope="primary" -->\ny\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["empty body", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\n   \n${FRAGMENT_CLOSE_FENCE}\n`],
    ["interleaved content", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nx\n${FRAGMENT_CLOSE_FENCE}\nstray text\n<!-- opencode:fragment id="core.b" scope="all" -->\ny\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["trailing content", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nx\n${FRAGMENT_CLOSE_FENCE}\ntrailing\n`],
    ["reserved instructions banner inside body", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\n${GENERATED_INSTRUCTIONS_BANNER}\n${FRAGMENT_CLOSE_FENCE}\n`],
    ["bare CR", `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nx\ry\n${FRAGMENT_CLOSE_FENCE}\n`],
  ]

  for (const [label, input] of badCases) {
    const result = parseGeneratedInstructions(input)
    assert.equal(result.ok, false, `expected failure for: ${label}`)
  }
})

test("projectGeneratedInstructions filters by target, strips fences, and fails safe on unrecognized or malformed docs", () => {
  const doc = serializeGeneratedInstructions(SAMPLE_FRAGMENTS)

  const full = projectGeneratedInstructions(doc, "full")
  assert.deepEqual(full, {
    changed: false,
    text: doc,
    recognized: true,
    keptIds: ["core.execution", "personal.posture", "core.subagent-contract", "pack.machine-load.machine-load"],
    droppedIds: [],
  })

  const primary = projectGeneratedInstructions(doc, "primary")
  assert.equal(primary.changed, true)
  assert.equal(primary.recognized, true)
  assert.deepEqual(primary.keptIds, ["core.execution", "personal.posture", "pack.machine-load.machine-load"])
  assert.deepEqual(primary.droppedIds, ["core.subagent-contract"])
  assert.equal(primary.text, renderPlainInstructions(SAMPLE_FRAGMENTS, "primary"))
  assert.equal(primary.text.includes("<!-- opencode:"), false)
  assert.ok(primary.text.includes("Act as primary lead."))
  assert.equal(primary.text.includes("Stay within assigned scope."), false)
  assert.ok(primary.text.endsWith("\n"))

  const subagent = projectGeneratedInstructions(doc, "subagent")
  assert.equal(subagent.changed, true)
  assert.equal(subagent.recognized, true)
  assert.deepEqual(subagent.keptIds, ["core.execution", "core.subagent-contract", "pack.machine-load.machine-load"])
  assert.deepEqual(subagent.droppedIds, ["personal.posture"])
  assert.equal(subagent.text, renderPlainInstructions(SAMPLE_FRAGMENTS, "subagent"))
  assert.equal(subagent.text.includes("<!-- opencode:"), false)
  assert.equal(subagent.text.includes("Act as primary lead."), false)
  assert.ok(subagent.text.includes("Stay within assigned scope."))

  // Idempotent when called on already-projected text.
  const secondPass = projectGeneratedInstructions(primary.text, "primary")
  assert.deepEqual(secondPass, {
    changed: false,
    text: primary.text,
    recognized: false,
    keptIds: [],
    droppedIds: [],
  })

  // Unrecognized documents pass through untouched.
  const plain = "# Local Project Rules\n\nDo not touch me.\n"
  assert.deepEqual(projectGeneratedInstructions(plain, "subagent"), {
    changed: false,
    text: plain,
    recognized: false,
    keptIds: [],
    droppedIds: [],
  })

  // Unsupported version passes through untouched.
  const v2 = `<!-- opencode:instructions version="2" -->\n\nFuture format.\n`
  assert.deepEqual(projectGeneratedInstructions(v2, "primary"), {
    changed: false,
    text: v2,
    recognized: false,
    keptIds: [],
    droppedIds: [],
  })

  // Recognized v1 document with corruption passes through untouched (fail-safe).
  const malformed = `${GENERATED_INSTRUCTIONS_BANNER}\n\n<!-- opencode:fragment id="core.a" scope="all" -->\nunclosed`
  const failed = projectGeneratedInstructions(malformed, "primary")
  assert.equal(failed.changed, false)
  assert.equal(failed.recognized, true)
  assert.equal(failed.text, malformed)
  assert.deepEqual(failed.keptIds, [])
  assert.deepEqual(failed.droppedIds, [])
  assert.match(failed.reason ?? "", /Unclosed fragment/)
})
