import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  isRecognizedGeneratedInstructions,
  parseGeneratedInstructions,
  projectGeneratedInstructions,
  type InstructionFragment,
} from "@opencode-kit/core/instruction-fragments"
import type { CompiledMcpInventoryEntry, MachineInventory, Platform } from "@opencode-kit/core/inventory"
import { resolveXdgPaths } from "@opencode-kit/core/runtime"
import {
  compileInstructions,
  deriveRuleFragmentId,
  loadAndCompileInstructions,
  loadRuleLayers,
  parseRuleSource,
  renderUnifiedDiff,
  renderUnfencedInstructions,
  resolveLocalMachineRules,
} from "./index.ts"

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex")

const PLACES = {
  darwin: { homeDir: "/Users/tester", checkoutDir: "/Users/tester/config" },
  linux: { homeDir: "/home/tester", checkoutDir: "/srv/config" },
  win32: { homeDir: "C:\\Users\\Tester", checkoutDir: "D:\\Projects\\config" },
} as const

function fixtureMachineInventory(
  platform: Platform = "darwin",
  extra: {
    readonly requiredCliShims?: readonly string[]
    readonly instructionFragments?: readonly InstructionFragment[]
    readonly mcpInventory?: readonly CompiledMcpInventoryEntry[]
  } = {},
): MachineInventory {
  const place = PLACES[platform]
  return {
    target: {
      label: "Fixture",
      platform,
      arch: platform === "win32" ? "x64" : "arm64",
      surface: "desktop",
      checkoutDir: place.checkoutDir,
      homeDir: place.homeDir,
      paths: resolveXdgPaths({}, platform, place.homeDir),
    },
    requiredCliShims: extra.requiredCliShims ?? [],
    instructionFragments: extra.instructionFragments ?? [],
    mcpInventory: extra.mcpInventory ?? [],
  }
}

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "opencode-rules-test-"))
  try {
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const NO_SYMLINKS = "creating file symlinks needs Developer Mode or elevation on Windows"

/** False when this Windows account may not create file symlinks. */
function linkFile(target: string, path: string): boolean {
  try {
    symlinkSync(target, path, "file")
    return true
  } catch (error) {
    if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") return false
    throw error
  }
}

// ---- diff.ts ----

test("renderUnifiedDiff handles identical, empty, boundary edits, and custom labels with no timestamps", () => {
  assert.equal(renderUnifiedDiff("", ""), "")
  assert.equal(renderUnifiedDiff("alpha\nbeta\n", "alpha\nbeta\n"), "")

  assert.equal(
    renderUnifiedDiff("", "first\nsecond\n"),
    "--- a\n+++ b\n@@ -0,0 +1,2 @@\n+first\n+second\n",
  )
  assert.equal(
    renderUnifiedDiff("only\n", ""),
    "--- a\n+++ b\n@@ -1 +0,0 @@\n-only\n",
  )
  assert.equal(
    renderUnifiedDiff("a\nb\nc\n", "A\nb\nC\n", { fromLabel: "live", toLabel: "candidate" }),
    "--- live\n+++ candidate\n@@ -1,3 +1,3 @@\n-a\n+A\n b\n-c\n+C\n",
  )
})

test("renderUnifiedDiff merges adjacent hunks within 2*context lines and separates distant hunks", () => {
  const baseMerged = ["1", "2", "3", "4", "5", "6", "7", "8"].join("\n") + "\n"
  const nextMerged = ["ONE", "2", "3", "4", "5", "6", "7", "EIGHT"].join("\n") + "\n"
  const merged = renderUnifiedDiff(baseMerged, nextMerged)
  assert.equal((merged.match(/^@@ /gm) ?? []).length, 1)
  assert.ok(merged.includes("@@ -1,8 +1,8 @@"))

  const baseSplit = ["1", "2", "3", "4", "5", "6", "7", "8", "9"].join("\n") + "\n"
  const nextSplit = ["ONE", "2", "3", "4", "5", "6", "7", "8", "NINE"].join("\n") + "\n"
  const split = renderUnifiedDiff(baseSplit, nextSplit)
  assert.equal((split.match(/^@@ /gm) ?? []).length, 2)
  assert.ok(split.includes("@@ -1,4 +1,4 @@"))
  assert.ok(split.includes("@@ -6,4 +6,4 @@"))
})

test("renderUnifiedDiff handles CRLF, Unicode, and missing trailing newlines", () => {
  assert.equal(renderUnifiedDiff("one\r\ntwo\r\n", "one\r\ntwo\r\n"), "")
  const crlfEdit = renderUnifiedDiff("one\r\ntwo\r\n", "one\r\nTHREE\r\n")
  assert.equal(crlfEdit.includes("\r"), false)
  assert.equal(crlfEdit, "--- a\n+++ b\n@@ -1,2 +1,2 @@\n one\n-two\n+THREE\n")

  const crlfVsLf = renderUnifiedDiff("same\r\n", "same\n")
  assert.equal(crlfVsLf, "--- a\n+++ b\n\\ line endings differ (CRLF -> LF)\n")
  assert.equal(renderUnifiedDiff("a\nb\n", "a\r\nb\n"), "--- a\n+++ b\n\\ line endings differ (LF -> mixed)\n")

  const unicode = renderUnifiedDiff("café\n日本語\nrocket 🚀\n", "café\n日本語!\nrocket 🚀\n")
  assert.equal(unicode, "--- a\n+++ b\n@@ -1,3 +1,3 @@\n café\n-日本語\n+日本語!\n rocket 🚀\n")

  assert.equal(
    renderUnifiedDiff("a\nb", "a\nb\n"),
    "--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n",
  )
  assert.equal(
    renderUnifiedDiff("a\nb\n", "a\nb"),
    "--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n-b\n+b\n\\ No newline at end of file\n",
  )
  assert.equal(
    renderUnifiedDiff("a\nb", "X\nb"),
    "--- a\n+++ b\n@@ -1,2 +1,2 @@\n-a\n+X\n b\n\\ No newline at end of file\n",
  )
})

test("renderUnifiedDiff falls back cleanly to a single full-replacement hunk on huge rewritten inputs", () => {
  const oldLines = Array.from({ length: 1800 }, (_, i) => `old-line-${i}`)
  const newLines = Array.from({ length: 1800 }, (_, i) => `new-line-${i}`)
  const diff = renderUnifiedDiff(`${oldLines.join("\n")}\n`, `${newLines.join("\n")}\n`)
  assert.equal((diff.match(/^@@ /gm) ?? []).length, 1)
  assert.ok(diff.startsWith("--- a\n+++ b\n@@ -1,1800 +1,1800 @@\n-old-line-0\n"))
  assert.ok(diff.endsWith("+new-line-1799\n"))

  const smallFallback = renderUnifiedDiff("a\nb\nc\nd\n", "w\nx\ny\nz\n", { maxEditDistance: 2 })
  assert.equal(
    smallFallback,
    "--- a\n+++ b\n@@ -1,4 +1,4 @@\n-a\n-b\n-c\n-d\n+w\n+x\n+y\n+z\n",
  )
})

// ---- sources.ts ----

test("parseRuleSource strictly validates frontmatter and body", () => {
  assert.deepEqual(
    parseRuleSource("---\nscope: primary\n---\n\n# Heading\n\nBody.\n", "test.md"),
    { scope: "primary", body: "# Heading\n\nBody." },
  )
  assert.deepEqual(parseRuleSource("\uFEFF---\r\nscope: all\r\n---\r\nBody.\r\n", "bom.md"), { scope: "all", body: "Body." })
  assert.deepEqual(
    parseRuleSource("---\r\nscope: subagent\r\n---\r\nLine 1\r\nLine 2\r\n", "crlf.md"),
    { scope: "subagent", body: "Line 1\nLine 2" },
  )

  assert.throws(() => parseRuleSource("# No frontmatter\n", "a.md"), /missing opening frontmatter/)
  assert.throws(() => parseRuleSource("---\nscope: all\n# Unclosed\n", "a.md"), /unclosed frontmatter/)
  assert.throws(() => parseRuleSource("---\nscope: all\ntitle: Nope\n---\nBody\n", "a.md"), /unsupported frontmatter key "title"/)
  assert.throws(() => parseRuleSource("---\nscope: all\nscope: primary\n---\nBody\n", "a.md"), /duplicate frontmatter key/)
  assert.throws(() => parseRuleSource("---\nscope: admin\n---\nBody\n", "a.md"), /invalid scope/)
  assert.throws(() => parseRuleSource("---\n---\nBody\n", "a.md"), /must specify scope/)
  assert.throws(() => parseRuleSource("---\nscope: all\n---\n   \n", "a.md"), /body must be non-empty/)
  assert.throws(
    () => parseRuleSource("---\nscope: all\n---\n<!-- opencode:fragment id=\"x\" scope=\"all\" -->\n", "a.md"),
    /reserved marker/,
  )
})

test("deriveRuleFragmentId strips leading numeric prefix and validates IDs", () => {
  assert.equal(deriveRuleFragmentId("core", "01-execution.md"), "core.execution")
  assert.equal(deriveRuleFragmentId("personal", "01-posture.md"), "personal.posture")
  assert.equal(deriveRuleFragmentId("core", "10-work-rules.md"), "core.work-rules")
  assert.equal(deriveRuleFragmentId("core", "plain.md"), "core.plain")

  assert.throws(() => deriveRuleFragmentId("core", "01-execution.txt"), /must end with \.md/)
  assert.throws(() => deriveRuleFragmentId("core", "01-.md"), /invalid fragment id/)
  assert.throws(() => deriveRuleFragmentId("core", "01-Bad_Name.md"), /invalid fragment id/)
})

test("loadRuleLayers loads core and personal rules in deterministic sorted order and rejects symlinks/duplicates", () => {
  withTempDir(dir => {
    const coreDir = join(dir, "core")
    const personalDir = join(dir, "personal")
    mkdirSync(coreDir)
    mkdirSync(personalDir)

    writeFileSync(join(coreDir, "10-zeta.md"), "---\nscope: subagent\n---\nZeta rule.\n")
    writeFileSync(join(coreDir, "01-execution.md"), "---\nscope: all\n---\nExecution rule.\n")
    writeFileSync(join(coreDir, "02-safety.md"), "---\nscope: all\n---\nSafety rule.\n")
    writeFileSync(join(coreDir, "README.txt"), "ignored non-markdown file")
    writeFileSync(join(personalDir, "01-posture.md"), "---\nscope: primary\n---\nPosture rule.\n")

    const loaded = loadRuleLayers(dir)
    assert.deepEqual(loaded.coreFragments.map(f => [f.id, f.scope]), [
      ["core.execution", "all"],
      ["core.safety", "all"],
      ["core.zeta", "subagent"],
    ])
    assert.deepEqual(loaded.personalFragments.map(f => [f.id, f.scope]), [
      ["personal.posture", "primary"],
    ])
    assert.equal(loaded.coreSources.length, 3)
    assert.equal(loaded.personalSources.length, 1)

    writeFileSync(join(coreDir, "99-execution.md"), "---\nscope: all\n---\nDuplicate.\n")
    assert.throws(() => loadRuleLayers(dir), /Duplicate rule fragment id "core\.execution"/)
    rmSync(join(coreDir, "99-execution.md"))
  })
})

test("loadRuleLayers rejects symlinked rule files", t => {
  withTempDir(dir => {
    const coreDir = join(dir, "core")
    mkdirSync(coreDir)
    mkdirSync(join(dir, "personal"))
    const outside = join(dir, "outside.md")
    writeFileSync(outside, "---\nscope: all\n---\nOutside.\n")
    if (!linkFile(outside, join(coreDir, "03-link.md"))) return t.skip(NO_SYMLINKS)
    assert.throws(() => loadRuleLayers(dir), /must be a regular file, not a symlink/)
  })
})

test("resolveLocalMachineRules detects local vs legacy vs none and rejects directories", () => {
  withTempDir(dir => {
    const configDir = join(dir, "config")
    const checkoutDir = join(dir, "checkout")
    mkdirSync(configDir)
    mkdirSync(checkoutDir)

    assert.deepEqual(resolveLocalMachineRules(configDir, checkoutDir), {
      kind: "none",
      path: null,
      legacyPath: null,
      text: null,
    })

    const checkoutLegacy = join(checkoutDir, "machine-rules.md")
    writeFileSync(checkoutLegacy, "# Legacy Checkout\n\n## Configured MCPs\n- raw untouched\n")
    assert.deepEqual(resolveLocalMachineRules(configDir, checkoutDir), {
      kind: "legacy",
      path: checkoutLegacy,
      legacyPath: checkoutLegacy,
      text: "# Legacy Checkout\n\n## Configured MCPs\n- raw untouched\n",
    })

    const configLegacy = join(configDir, "machine-rules.md")
    const legacyContent = "# Machine Rules\n\n## Configured MCPs\n- firecrawl — kept verbatim\n"
    writeFileSync(configLegacy, legacyContent)
    assert.deepEqual(resolveLocalMachineRules(configDir, checkoutDir), {
      kind: "legacy",
      path: configLegacy,
      legacyPath: configLegacy,
      text: legacyContent,
    })

    const localPath = join(configDir, "machine-local.md")
    writeFileSync(localPath, "## Local Hardware\n\nLocal toolchain installed.\n")
    assert.deepEqual(resolveLocalMachineRules(configDir, checkoutDir), {
      kind: "local",
      path: localPath,
      legacyPath: configLegacy,
      text: "## Local Hardware\n\nLocal toolchain installed.\n",
    })

    rmSync(configLegacy)
    rmSync(checkoutLegacy)
    assert.deepEqual(resolveLocalMachineRules(configDir, checkoutDir), {
      kind: "local",
      path: localPath,
      legacyPath: null,
      text: "## Local Hardware\n\nLocal toolchain installed.\n",
    })

    rmSync(localPath)
    mkdirSync(localPath)
    assert.throws(() => resolveLocalMachineRules(configDir, checkoutDir), /must be a regular file/)
  })
})

test("resolveLocalMachineRules rejects symlinked local and legacy files", t => {
  withTempDir(configDir => {
    const target = join(configDir, "real.md")
    writeFileSync(target, "secret")
    for (const name of ["machine-local.md", "machine-rules.md"]) {
      const link = join(configDir, name)
      if (!linkFile(target, link)) return t.skip(NO_SYMLINKS)
      assert.throws(() => resolveLocalMachineRules(configDir), /symbolic links are not allowed/)
      rmSync(link)
    }
  })
})

// ---- compiler.ts ----

test("compileInstructions builds four layers, omits disabled packs, synthesizes env/MCPs, and computes hashes/bytes", () => {
  const coreFragments: readonly InstructionFragment[] = [
    { id: "core.execution", scope: "all", text: "# Execution\n\nRun checks in parallel." },
    { id: "core.worker", scope: "subagent", text: "# Sub-agent\n\nStay within assigned scope." },
  ]
  const personalFragments: readonly InstructionFragment[] = [
    { id: "personal.posture", scope: "primary", text: "# Posture\n\nLead the workspace." },
  ]

  const compiledMachine = fixtureMachineInventory("darwin", {
    requiredCliShims: ["playwright-cli"],
    instructionFragments: [
      {
        id: "pack.playwright-cli.playwright-cli",
        scope: "all",
        text: "`playwright-cli` gives each OpenCode session its own headless browser.",
      },
    ],
    mcpInventory: [
      {
        id: "firecrawl",
        pack: "mcp-firecrawl",
        startEnabled: true,
        text: "web search, scraping and research.",
        prohibited: false,
      },
      {
        id: "railway",
        pack: "mcp-railway",
        startEnabled: true,
        text: "Railway projects and deployments.",
        prohibited: false,
      },
      {
        id: "issue_tracker",
        pack: "mcp-issue-tracker",
        startEnabled: false,
        text: "Issue tracker and project tracking.",
        prohibited: false,
        note: "Project issues only.",
      },
      {
        id: "legacy_helper",
        pack: "mcp-legacy-helper",
        startEnabled: false,
        text: "Prohibited on this machine: do not use it or ask to enable it.",
        prohibited: true,
        note: "Disabled on this host.",
      },
    ],
  })

  const build = compileInstructions({
    coreFragments,
    personalFragments,
    compiledMachine,
    machineLocal: "## Local Notes\n\nLocal toolchain notes.",
    sources: ["/repo/rules/core/01-execution.md", "/repo/rules/personal/01-posture.md"],
    machineSource: "/config/machine-local.md",
  })

  assert.equal(build.legacyMode, false)
  assert.equal(build.machineSource, "/config/machine-local.md")
  assert.deepEqual(build.sources, ["/repo/rules/core/01-execution.md", "/repo/rules/personal/01-posture.md"])
  assert.equal(isRecognizedGeneratedInstructions(build.text), true)

  const parsed = parseGeneratedInstructions(build.text)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.deepEqual(parsed.fragments, build.fragments)

  const ids = build.fragments.map(f => f.id)
  assert.ok(ids.includes("core.execution"))
  assert.ok(ids.includes("core.worker"))
  assert.ok(ids.includes("personal.posture"))
  assert.ok(ids.includes("pack.playwright-cli.playwright-cli"))
  assert.equal(ids.some(id => id.startsWith("pack.machine-load.")), false)
  assert.equal(build.text.includes("machine-status"), false)

  const envFrag = build.fragments.find(f => f.id === "machine.environment")
  assert.ok(envFrag)
  assert.match(envFrag.text, /`darwin` \(`arm64`, `desktop`\)/)
  assert.match(envFrag.text, /\/Users\/tester\/config/)
  assert.match(envFrag.text, /\/Users\/tester\/\.local\/share\/opencode\/browser-output\/playwright-cli\/<session>/)
  assert.match(envFrag.text, /Active CLI shims: `playwright-cli`/)

  const mcpFrag = build.fragments.find(f => f.id === "machine.mcps")
  assert.ok(mcpFrag)
  assert.match(mcpFrag.text, /current connectivity/)
  assert.match(mcpFrag.text, /agent's permissions/)
  assert.match(mcpFrag.text, /- `firecrawl` \(enabled by default\) — web search, scraping and research\./)
  assert.match(mcpFrag.text, /- `railway` \(enabled by default\) — Railway projects/)
  assert.match(mcpFrag.text, /- `issue_tracker` \(disabled by default\) — Issue tracker and project tracking\. Project issues only\./)
  assert.match(mcpFrag.text, /- `legacy_helper` — Prohibited on this machine: do not use it or ask to enable it\. Disabled on this host\./)
  assert.equal(mcpFrag.text.includes("control of desktop apps"), false)

  const localFrag = build.fragments.find(f => f.id === "machine.local")
  assert.ok(localFrag)
  assert.equal(localFrag.text, "## Local Notes\n\nLocal toolchain notes.")

  assert.equal(build.sharedSHA256, sha256(build.sharedText))
  assert.equal(build.machineSHA256, sha256(build.machineText))
  assert.equal(build.installedSHA256, sha256(build.text))
  assert.equal(build.sharedText.includes("<!-- opencode:"), false)
  assert.equal(build.machineText.includes("<!-- opencode:"), false)

  const primary = projectGeneratedInstructions(build.text, "primary")
  const subagent = projectGeneratedInstructions(build.text, "subagent")
  assert.equal(build.bytes.full, Buffer.byteLength(build.text, "utf8"))
  assert.equal(build.bytes.primary, Buffer.byteLength(primary.text, "utf8"))
  assert.equal(build.bytes.subagent, Buffer.byteLength(subagent.text, "utf8"))
  assert.ok(build.bytes.primary < build.bytes.full)
  assert.ok(build.bytes.subagent < build.bytes.full)

  const unfenced = renderUnfencedInstructions(build)
  assert.equal(unfenced.includes("<!-- opencode:"), false)
  assert.ok(unfenced.includes("Lead the workspace."))
  assert.ok(unfenced.includes("Stay within assigned scope."))
  assert.ok(unfenced.includes("Local toolchain notes."))
})

test("compileInstructions uses native Windows paths and omits machine.local when empty", () => {
  const winMachine = fixtureMachineInventory("win32", {
    requiredCliShims: ["playwright-cli"],
    mcpInventory: [
      { id: "firecrawl", pack: "mcp-firecrawl", startEnabled: true, text: "web search.", prohibited: false },
    ],
  })
  const build = compileInstructions({
    coreFragments: [{ id: "core.execution", scope: "all", text: "Core rule." }],
    personalFragments: [],
    compiledMachine: winMachine,
    machineLocal: "   \n",
  })

  assert.equal(build.legacyMode, false)
  assert.equal(build.fragments.some(f => f.id === "machine.local"), false)
  const envFrag = build.fragments.find(f => f.id === "machine.environment")
  assert.ok(envFrag)
  assert.match(envFrag.text, /`win32` \(`x64`, `desktop`\)/)
  assert.ok(envFrag.text.includes("D:\\Projects\\config"))
  assert.ok(envFrag.text.includes("C:\\Users\\Tester\\.local\\share\\opencode\\browser-output\\playwright-cli\\<session>"))
})

test("compileInstructions supports legacy transitional mode without synthesizing a second conflicting MCP inventory", () => {
  const compiledMachine = fixtureMachineInventory("darwin", {
    mcpInventory: [
      { id: "firecrawl", pack: "mcp-firecrawl", startEnabled: true, text: "web search.", prohibited: false },
      { id: "issue_tracker", pack: "mcp-issue-tracker", startEnabled: false, text: "Issue tracker.", prohibited: false },
    ],
  })
  const legacyText = "# Legacy Machine Rules\n\n## Configured MCPs\n- firecrawl — legacy entry\n"
  const build = compileInstructions({
    coreFragments: [{ id: "core.execution", scope: "all", text: "Core rule." }],
    personalFragments: [{ id: "personal.posture", scope: "primary", text: "Personal rule." }],
    compiledMachine,
    machineLocal: null,
    legacyMachineRules: legacyText,
    machineSource: "/config/machine-rules.md",
  })

  assert.equal(build.legacyMode, true)
  assert.equal(build.fragments.some(f => f.id === "machine.legacy"), true)
  assert.equal(build.fragments.some(f => f.id === "machine.environment"), false)
  assert.equal(build.fragments.some(f => f.id === "machine.mcps"), false)
  assert.equal(build.fragments.some(f => f.id === "machine.local"), false)
  assert.equal(build.machineText, `${legacyText.trim()}\n`)
  assert.equal((build.text.match(/## Configured MCPs/g) ?? []).length, 1)
  assert.equal(build.fragments.some(f => f.id === "machine.prohibitions"), false)
})

test("compileInstructions preserves explicit MCP prohibitions in legacy mode without a second full inventory", () => {
  const compiledMachine = fixtureMachineInventory("darwin", {
    mcpInventory: [
      {
        id: "firecrawl",
        pack: "mcp-firecrawl",
        startEnabled: true,
        text: "Prohibited on this machine: do not use it or ask to enable it.",
        prohibited: true,
        note: "Web search disabled on this host.",
      },
      {
        id: "legacy_helper",
        pack: "mcp-legacy-helper",
        startEnabled: false,
        text: "Prohibited on this machine: do not use it or ask to enable it.",
        prohibited: true,
        note: "Disabled on this host.",
      },
      {
        id: "issue_tracker",
        pack: "mcp-issue-tracker",
        startEnabled: false,
        text: "Issue tracker.",
        prohibited: false,
        note: "Team workspace only.",
      },
    ],
  })
  const legacyText = "# Legacy Machine Rules\n\n## Configured MCPs\n- issue_tracker — legacy entry\n"
  const build = compileInstructions({
    coreFragments: [{ id: "core.execution", scope: "all", text: "Core rule." }],
    personalFragments: [{ id: "personal.posture", scope: "primary", text: "Personal rule." }],
    compiledMachine,
    machineLocal: null,
    legacyMachineRules: legacyText,
    machineSource: "/config/machine-rules.md",
  })

  assert.equal(build.legacyMode, true)
  assert.equal(build.fragments.some(f => f.id === "machine.legacy"), true)
  assert.equal(build.fragments.some(f => f.id === "machine.environment"), false)
  assert.equal(build.fragments.some(f => f.id === "machine.mcps"), false)
  assert.equal(build.fragments.some(f => f.id === "pack.mcp-firecrawl.firecrawl"), false)
  assert.equal((build.text.match(/## Configured MCPs/g) ?? []).length, 1)

  const prohibitionsFrag = build.fragments.find(f => f.id === "machine.prohibitions")
  assert.ok(prohibitionsFrag)
  assert.equal(prohibitionsFrag.scope, "all")
  assert.match(prohibitionsFrag.text, /- `firecrawl` — Prohibited on this machine: do not use it or ask to enable it\. Web search disabled on this host\./)
  assert.match(prohibitionsFrag.text, /- `legacy_helper` — Prohibited on this machine: do not use it or ask to enable it\. Disabled on this host\./)
  assert.equal(prohibitionsFrag.text.includes("issue_tracker"), false)
})

test("loadAndCompileInstructions wires disk fixtures end to end in modular and legacy modes", () => {
  withTempDir(dir => {
    const checkoutDir = join(dir, "checkout")
    const configDir = join(dir, "config")
    mkdirSync(join(checkoutDir, "rules", "core"), { recursive: true })
    mkdirSync(join(checkoutDir, "rules", "personal"), { recursive: true })
    mkdirSync(configDir, { recursive: true })

    writeFileSync(join(checkoutDir, "rules", "core", "01-execution.md"), "---\nscope: all\n---\nCore execution.\n")
    writeFileSync(join(checkoutDir, "rules", "personal", "01-posture.md"), "---\nscope: primary\n---\nPersonal posture.\n")
    writeFileSync(join(configDir, "machine-rules.md"), "# Legacy Machine\n\nKeep me intact.\n")

    const compiledMachine = fixtureMachineInventory("darwin", {
      mcpInventory: [
        { id: "firecrawl", pack: "mcp-firecrawl", startEnabled: true, text: "web search.", prohibited: false },
      ],
    })
    const legacyBuild = loadAndCompileInstructions({ configDir, checkoutDir, compiledMachine })
    assert.equal(legacyBuild.legacyMode, true)
    assert.equal(legacyBuild.machineSource, join(configDir, "machine-rules.md"))
    assert.equal(legacyBuild.sources.length, 2)

    writeFileSync(join(configDir, "machine-local.md"), "## Local\n\nModular note.\n")
    const modularBuild = loadAndCompileInstructions({ configDir, checkoutDir, compiledMachine })
    assert.equal(modularBuild.legacyMode, false)
    assert.equal(modularBuild.machineSource, join(configDir, "machine-local.md"))
    assert.ok(modularBuild.fragments.some(f => f.id === "machine.environment"))
    assert.ok(modularBuild.fragments.some(f => f.id === "machine.mcps"))
    assert.ok(modularBuild.fragments.some(f => f.id === "machine.local"))
  })
})

test("loadRuleLayers and loadAndCompileInstructions support split coreRulesDir and personalRulesDir", () => {
  withTempDir(dir => {
    const checkoutDir = join(dir, "checkout")
    const toolkitDir = join(checkoutDir, ".toolkit")
    const configDir = join(dir, "config")
    const coreRulesDir = join(toolkitDir, "rules", "core")
    const personalRulesDir = join(checkoutDir, "rules", "personal")
    mkdirSync(coreRulesDir, { recursive: true })
    mkdirSync(personalRulesDir, { recursive: true })
    mkdirSync(configDir, { recursive: true })

    writeFileSync(join(coreRulesDir, "01-execution.md"), "---\nscope: all\n---\nSplit core execution.\n")
    writeFileSync(join(personalRulesDir, "01-posture.md"), "---\nscope: primary\n---\nSplit personal posture.\n")
    writeFileSync(join(configDir, "machine-local.md"), "## Local\n\nSplit local note.\n")

    const layers = loadRuleLayers({ coreRulesDir, personalRulesDir })
    assert.deepEqual(layers.coreFragments.map(f => f.id), ["core.execution"])
    assert.deepEqual(layers.personalFragments.map(f => f.id), ["personal.posture"])
    assert.deepEqual(layers.coreSources, [join(coreRulesDir, "01-execution.md")])
    assert.deepEqual(layers.personalSources, [join(personalRulesDir, "01-posture.md")])

    const compiledMachine = fixtureMachineInventory("darwin")
    const build = loadAndCompileInstructions({
      configDir,
      checkoutDir,
      coreRulesDir,
      personalRulesDir,
      compiledMachine,
    })
    assert.match(build.text, /Split core execution\./)
    assert.match(build.text, /Split personal posture\./)
    assert.match(build.text, /Split local note\./)
    assert.deepEqual(build.sources, [join(coreRulesDir, "01-execution.md"), join(personalRulesDir, "01-posture.md")])

    assert.throws(() => loadRuleLayers({ coreRulesDir }), /requires either rulesDir or personalRulesDir/)
    assert.throws(() => loadRuleLayers({ personalRulesDir }), /requires either rulesDir or coreRulesDir/)
  })
})
