import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import {
  OVERRIDE_MARKER_CONTENT,
  OVERRIDE_MARKER_FILE,
  defaultOverrideTarget,
  installContextGauge,
} from "@opencode-kit/context-gauge/installer"
import { pluginUrl } from "@opencode-kit/core/plugin-paths"
import { applyMachine, resolveNativeOpencodeBinary, sanitizeConfigForIsolatedCheck, type ApplyDependencies } from "./apply.ts"
import { runCheck } from "./check.ts"
import { checkCliShims, hasShimOwnershipMarker, installCliShims, SHIM_MARKER_PREFIX } from "./cli-shims.ts"
import { runOcSyncCli } from "./cli.ts"
import { runDoctor } from "./doctor.ts"
import { ABSENT, compileMachineConfig, createPackRegistry, definePack, GENERATED_HEADER, machinePaths, parseJsonc, parseOptions, PLATFORMS, SURFACES, validateMachineManifest, type CompileProbes } from "./engine/index.ts"
import { initMachine } from "./init.ts"
import { buildSyncInstructions } from "./instructions.ts"
import { EXIT_ERROR, EXIT_MIGRATION_REQUIRED, EXIT_OK, migrateMachineManifest } from "./migrations.ts"
import { compareConfigParity } from "./parity.ts"
import { hasNonEmptySecretFile } from "./probes.ts"
import { hasScheduleOwnershipMarker, LINUX_SYSTEMD_UNIT_BASE, SCHEDULE_MARKER_PREFIX } from "./schedule.ts"
import { genericSite, type SyncSite } from "./site.ts"
import { hashDirectory } from "./skills.ts"
import { machineManifestPath, readSyncState, writeSyncState } from "./state.ts"
import { RETIRED_PACK, syntheticSite } from "./synthetic-site.ts"
import { uninstallMachine } from "./uninstall.ts"

const site = syntheticSite()
const probes: CompileProbes = { hasBinary: () => false, resolveBinary: () => undefined, hasSecret: hasNonEmptySecretFile }
const platform = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux"
const arch = process.arch === "arm64" ? "arm64" : "x64"

type Machine = { readonly checkoutDir: string; readonly homeDir: string; readonly configDir: string; readonly binDir: string }

function put(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, content)
}
function machine(t: TestContext): Machine {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "sync-generic-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const homeDir = join(root, "home"), checkoutDir = join(root, "checkout")
  const configDir = join(homeDir, ".config", "opencode")
  put(join(configDir, "secrets", "example-key"), "value\n")
  put(join(configDir, "machine-local.md"), "Local notes.\n")
  for (const name of ["oc-sync", "pdf-text"]) put(join(checkoutDir, "scripts", `${name}.ts`), "console.log('ok')\n")
  put(join(checkoutDir, "rules", "core", "01-base.md"), "---\nscope: all\n---\n\nCore rule.\n")
  return { checkoutDir, homeDir, configDir, binDir: join(homeDir, ".local", "bin") }
}
const manifest = ({ checkoutDir, homeDir, configDir }: Machine, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  schemaVersion: 1, label: "Test", platform, arch, surface: "headless", checkoutDir, homeDir,
  xdg: { configDir, dataDir: join(homeDir, ".local", "share", "opencode"), stateDir: join(homeDir, ".local", "state", "opencode") },
  accounts: { provider: "example", secretFile: "secrets/example-key", verified: true }, packs: { "text-tool": true, "docs-server": true }, ...extra,
})
function apply(host: Machine, declared: Record<string, unknown>, use: SyncSite = site, deps: ApplyDependencies = {}, dryRun = false) {
  writeFileSync(machineManifestPath(host.configDir), JSON.stringify(declared))
  return applyMachine({
    site: use, checkoutDir: host.checkoutDir, configDir: host.configDir, hostHomeDir: host.homeDir, binDir: host.binDir, probes, noGit: true, skipModelCheck: true, dryRun,
    deps: { detectOpencodeVersion: () => "2.7.0", ...deps },
  })
}
async function cli(argv: readonly string[], host: Machine, use?: SyncSite) {
  let stdout = "", stderr = ""
  const { checkoutDir, homeDir, configDir } = host
  const code = await runOcSyncCli(argv, { stdout: text => { stdout += text }, stderr: text => { stderr += text } }, { checkoutDir, homeDir, configDir, site: use })
  return { code, stdout, stderr }
}

test("a synthetic site goes through apply, a second apply, doctor, drift and uninstall", async t => {
  const host = machine(t)
  const first = await apply(host, manifest(host))
  assert.equal(first.ok, true, first.errors.join("; "))
  const file = join(host.configDir, "opencode.jsonc")
  const text = readFileSync(file, "utf8")
  assert.ok(text.startsWith(GENERATED_HEADER))
  const config = parseJsonc(text) as any
  assert.deepEqual(config.experimental.policies, [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "example", effect: "allow" }])
  assert.equal(config.agent.helper.permission["docs_*"], "deny")
  assert.equal(config.agent.worker.model, "example/model")
  assert.deepEqual(readSyncState(host.configDir)?.knownPacks, ["accounts", "docs-server", "patched-tool", "text-tool"])
  assert.match(readFileSync(join(host.configDir, "AGENTS.md"), "utf8"), /Core rule\.[^]*Documentation search\.[^]*Local notes\./)
  assert.ok(readFileSync(join(host.binDir, platform === "win32" ? "pdf-text.cmd" : "pdf-text"), "utf8").includes(`${SHIM_MARKER_PREFIX}pdf-text`))

  const second = await apply(host, manifest(host))
  assert.equal(second.activation, "none")
  assert.ok(second.steps.every(step => step.status === "ok" || step.status === "skipped"))

  const drift = async () => (await runDoctor({ site, checkoutDir: host.checkoutDir, configDir: host.configDir, binDir: host.binDir, probes })).checks.find(check => check.id === "config-drift")?.status
  assert.equal(await drift(), "pass")
  writeFileSync(file, `${text}// edited\n`)
  assert.equal(await drift(), "fail")
  const checked = await runCheck({ site, checkoutDir: host.checkoutDir, configDir: host.configDir, noGit: true, probes })
  assert.ok(checked.reasons.some(reason => reason.kind === "config-drift"))
  writeFileSync(file, text)

  assert.equal(uninstallMachine({ configDir: host.configDir, checkoutDir: host.checkoutDir, binDir: host.binDir }).ok, true)
  assert.equal(existsSync(file), false)
  assert.equal(existsSync(join(host.configDir, "secrets", "example-key")), true)
})

test("only changed options of a service plugin need a service restart", async t => {
  const host = machine(t)
  await apply(host, manifest(host))
  const reload = await apply(host, manifest(host, { packs: { "text-tool": true } }))
  assert.equal(reload.activation, "reload")
  put(join(host.configDir, "secrets", "other-key"), "value\n")
  const service = await apply(host, manifest(host, { accounts: { provider: "example", secretFile: "secrets/other-key", verified: true } }))
  assert.equal(service.activation, "service")
})

test("accounts a site blocks are never applied", async t => {
  const host = machine(t)
  const result = await apply(host, manifest(host, { accounts: { provider: "example", secretFile: "secrets/example-key", verified: false } }))
  assert.deepEqual([result.ok, result.errors, result.guidance], [false, ["Refusing to apply: the example login is not verified."], ["Verify the example login."]])
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)
})

test("required patches run through the site, and fail when it has none", async t => {
  const host = machine(t)
  const wanted = manifest(host, { packs: { "patched-tool": true } })
  const missing = await apply(host, wanted)
  assert.equal(missing.ok, false)
  assert.match(missing.errors.join(), /this site defines none/)
  assert.equal(existsSync(join(host.configDir, "opencode.jsonc")), false)

  let applied = 0
  const patched = syntheticSite({ patches: {
    id: "example-patches", label: "example", applyScript: "example:patch", checkScript: "example:check",
    check: () => ({ ok: applied > 0, bundleDigest: "digest", errors: applied > 0 ? [] : ["unpatched"], summary: "", descriptors: [1] }),
    apply: () => { applied++; return { bundleDigest: "digest", appliedDescriptors: [1] } },
  } })
  const result = await apply(host, wanted, patched)
  assert.equal(result.ok, true, result.errors.join("; "))
  assert.equal(applied, 1)
  assert.deepEqual(result.steps.find(step => step.name === "example-patches"), { name: "example-patches", status: "changed", detail: "Applied 1 example patch descriptor(s)." })
  assert.equal(readSyncState(host.configDir)?.hashes.patches, "digest")

  const doctor = await runDoctor({ site: patched, checkoutDir: host.checkoutDir, configDir: host.configDir, binDir: host.binDir, probes, deps: { checkPatches: () => ({ ok: false, bundleDigest: "digest", errors: ["lost"], summary: "", descriptors: [] }) } })
  assert.equal(doctor.checks.find(check => check.id === "example-patches")?.hint, "Run `oc-sync apply` (or `npm run example:patch`) to re-apply patches.")
})

test("the generic site compiles and applies a bare machine, and refuses what it does not define", async t => {
  const host = machine(t)
  const { accounts: _, packs: __, ...bare } = manifest(host)
  const result = await apply(host, bare, genericSite)
  assert.equal(result.ok, true, result.errors.join("; "))
  assert.throws(() => validateMachineManifest({ ...bare, accounts: {} }, genericSite), /accounts is not supported here/)
  assert.throws(() => validateMachineManifest({ ...bare, preset: "small" }, genericSite), /preset is not supported here/)
  assert.throws(() => validateMachineManifest(bare, site), /accounts is required/)

  const unknown = await cli(["init", "--preset", "small", "--dry-run"], host)
  assert.equal(unknown.code, EXIT_ERROR)
  assert.match(unknown.stderr, /defines no presets/)
  const imported = await cli(["init", "--from-existing", "--dry-run"], host)
  assert.equal(imported.code, EXIT_ERROR)
  assert.match(imported.stderr, /defines no import/)
})

test("personal rules are used when present and demanded only by a site that requires them", t => {
  const host = machine(t)
  const compiled = compileMachineConfig(validateMachineManifest(manifest(host), site), probes, site)
  const build = (requirePersonalRules: boolean) => buildSyncInstructions({ site: { instructions: { requirePersonalRules } }, compiledMachine: compiled, configDir: host.configDir, checkoutDir: host.checkoutDir })
  assert.doesNotMatch(build(false).text, /personal\./)
  assert.throws(() => build(true), /does not exist/)
  mkdirSync(join(host.checkoutDir, "rules", "personal"))
  assert.throws(() => build(true), /contains no rule files/)
  put(join(host.checkoutDir, "rules", "personal", "01-taste.md"), "---\nscope: all\n---\n\nTaste.\n")
  for (const required of [true, false]) assert.match(build(required).text, /Taste\./)
})

test("the CLI validates presets, initializes and compares through the site", async t => {
  const host = machine(t)
  const wrong = await cli(["init", "--preset", "huge"], host, site)
  assert.match(wrong.stderr, /Unknown preset "huge"\. Valid presets: small, documented\./)
  const init = await cli(["init", "--preset", "documented", "--surface", "headless", "--no-apply", "--json"], host, site)
  assert.equal(init.code, EXIT_OK, init.stdout + init.stderr)
  assert.equal(JSON.parse(init.stdout).init.manifest.preset, "documented")
  assert.ok(JSON.parse(init.stdout).init.checklist.some((item: { title: string }) => item.title === "Sign in to Example"))

  const compiled = compileMachineConfig(validateMachineManifest(JSON.parse(readFileSync(machineManifestPath(host.configDir), "utf8")), site), probes, site)
  put(join(host.configDir, "old.jsonc"), JSON.stringify({ ...compiled.config, provider: { example: {} } }))
  const parity = await cli(["parity", "--against", join(host.configDir, "old.jsonc"), "--json"], host, site)
  assert.equal(parity.code, EXIT_OK, parity.stdout)
  assert.equal((await cli(["parity", "--against", join(host.configDir, "old.jsonc"), "--json"], host, { ...site, parity: undefined })).code, EXIT_ERROR)
})

test("init recommends a preset, and an import that loses something is blocked", t => {
  const host = machine(t)
  const run = (extra: object = {}) => initMachine({ site, checkoutDir: host.checkoutDir, configDir: host.configDir, homeDir: host.homeDir, platform, arch, surface: "headless", probes, dryRun: true, ...extra })
  assert.deepEqual([run().ok, run().manifest.preset], [true, "small"])
  assert.throws(() => run({ surface: "desktop" }), /must be named on a desktop/)
  put(join(host.configDir, "opencode.jsonc"), JSON.stringify({ plugin: ["mystery"] }))
  const imported = run({ fromExisting: true })
  assert.equal(imported.ok, false)
  assert.ok(imported.blockingReasons!.includes("mystery was dropped"))
})

test("site migrations run before validation and never change their input", () => {
  const host = { checkoutDir: "/srv/config", homeDir: "/home/tester", configDir: "/home/tester/.config/opencode", binDir: "/bin" }
  const raw = { ...manifest(host, { platform: "linux", packs: { [RETIRED_PACK]: false } }) }
  const before = structuredClone(raw)
  const migrated = migrateMachineManifest(raw, { site })
  assert.deepEqual(raw, before)
  assert.ok(migrated.status === "migrated" && migrated.notes.includes(`Removed ${RETIRED_PACK}.`))
  const blocked = migrateMachineManifest({ ...raw, packs: { [RETIRED_PACK]: true } }, { site })
  assert.ok(blocked.status === "migration-required" && blocked.exitCode === EXIT_MIGRATION_REQUIRED)
  assert.deepEqual(blocked.reasons, [`Pack ${RETIRED_PACK} is retired but still on.`])
  const preset = migrateMachineManifest({ ...raw, packs: {}, preset: "huge" }, { site })
  assert.ok(preset.status === "migration-required" && preset.guidance[0].includes("small, documented"))
})

test("site parity hooks explain known replacements", () => {
  const plugin = (name: string, options: object) => [`file:///srv/config/packages/${name}`, options]
  const before = { plugin: [["file:///srv/old/old-accounts", {}]], provider: { example: {} } }
  const after = { plugin: [plugin("accounts", { secretFile: "b" })] }
  assert.deepEqual(compareConfigParity(before, after, { parity: site.parity }).discrepancies.map(item => item.section), ["experimental.policies"])
  assert.deepEqual(compareConfigParity(before, after).discrepancies.map(item => `${item.section} ${item.key}`), ["experimental.policies *", "plugin old-accounts", "plugin accounts", "provider example"])
  const option = compareConfigParity({ plugin: [plugin("accounts", { secretFile: "a" })] }, after, { parity: site.parity })
  assert.ok(option.intentionalUpgrades.some(item => item.key === "accounts.secretFile"))
})

test("agents barred from MCP servers cannot be opened by an override", t => {
  const host = machine(t)
  const compile = (path: string) => compileMachineConfig(validateMachineManifest(manifest(host, { overrides: [{ path, expect: ABSENT, value: "allow", reason: "Test" }] }), site), probes, site)
  assert.throws(() => compile("agent.helper.permission.docs_x"), /agent\.helper\.permission, which the compiler controls/)
  assert.doesNotThrow(() => compile("agent.worker.color"))
})

test("ownership markers require exact current or explicitly configured site legacy owners", { skip: platform === "win32" }, t => {
  const legacyShimPrefix = "earlier-name-managed-shim: "
  const legacySchedulePrefix = "earlier-name-managed-schedule: "
  // Current markers always match.
  assert.equal(hasShimOwnershipMarker(`# ${SHIM_MARKER_PREFIX}pdf-text\n`, "pdf-text", "pdf-text"), true)
  // Arbitrary or foreign installer markers are rejected by default.
  for (const line of [
    `# ${legacyShimPrefix}pdf-text`,
    "# other-tool-managed-shim: pdf-text",
    "# -managed-shim: pdf-text",
    "# two words-managed-shim: pdf-text",
    "# x-managed-shim: opencode",
    "x-managed-shim: pdf-text",
  ]) {
    assert.equal(hasShimOwnershipMarker(line, "pdf-text", "pdf-text"), false, line)
  }
  // Explicitly configured legacy prefixes match exact prefix only; foreign prefixes stay rejected.
  assert.equal(hasShimOwnershipMarker(`# ${legacyShimPrefix}pdf-text\n`, "pdf-text", "pdf-text", [legacyShimPrefix]), true)
  assert.equal(hasShimOwnershipMarker("# other-tool-managed-shim: pdf-text\n", "pdf-text", "pdf-text", [legacyShimPrefix]), false)

  const unit = `${LINUX_SYSTEMD_UNIT_BASE}.service`
  assert.equal(hasScheduleOwnershipMarker(`# ${SCHEDULE_MARKER_PREFIX}${unit}`, "linux-systemd-service"), true)
  assert.equal(hasScheduleOwnershipMarker(`# ${legacySchedulePrefix}${unit}`, "linux-systemd-service"), false)
  assert.equal(hasScheduleOwnershipMarker(`# ${legacySchedulePrefix}${unit}`, "linux-systemd-service", [legacySchedulePrefix]), true)
  assert.equal(hasScheduleOwnershipMarker(`# other-tool-managed-schedule: ${unit}`, "linux-systemd-service", [legacySchedulePrefix]), false)
  assert.equal(hasScheduleOwnershipMarker(`# other: ${unit}`, "linux-systemd-service"), false)

  const host = machine(t)
  const options = { checkoutDir: host.checkoutDir, binDir: host.binDir, ids: ["pdf-text"], platform } as const
  installCliShims(options)
  const file = join(host.binDir, "pdf-text")
  writeFileSync(file, readFileSync(file, "utf8").replace(SHIM_MARKER_PREFIX, legacyShimPrefix))
  // Without legacyMarkerPrefixes, it is treated as an unmanaged conflict.
  assert.equal(checkCliShims(options).shims[0].status, "conflict")
  assert.equal(installCliShims(options).shims[0].status, "conflict")
  // With explicit legacyMarkerPrefixes, it is recognized as stale and rewritten to current marker.
  const withLegacy = { ...options, legacyMarkerPrefixes: [legacyShimPrefix] } as const
  assert.equal(checkCliShims(withLegacy).shims[0].status, "stale")
  assert.equal(installCliShims(withLegacy).shims[0].status, "updated")
  assert.ok(readFileSync(file, "utf8").includes(SHIM_MARKER_PREFIX))

  // Foreign marker is refused even when legacyMarkerPrefixes is configured.
  writeFileSync(file, readFileSync(file, "utf8").replace(SHIM_MARKER_PREFIX, "other-tool-managed-shim: "))
  assert.equal(checkCliShims(withLegacy).shims[0].status, "conflict")
  assert.equal(installCliShims(withLegacy).shims[0].status, "conflict")
})

test("legacy Desktop context-gauge marker migrates cleanly through doctor, apply, and uninstall while refusing modified or foreign installs", async t => {
  const legacyMarker = "earlier-installer:context-gauge-override\n"
  const host = machine(t)
  const sourceGui = join(host.checkoutDir, "packages", "context-gauge", "gui")
  for (const [name, body] of [
    ["plugin.toml", "name = \"context\"\n"],
    ["init.js", "module.exports = {}\n"],
    ["indicator.js", "module.exports = { v: 1 }\n"],
    ["LICENSE", "MIT\n"],
  ]) {
    put(join(sourceGui, name), body)
  }

  const gaugePack = definePack({
    id: "desktop-gauge",
    description: "Desktop context-gauge override.",
    activation: "required",
    platforms: PLATFORMS,
    surfaces: SURFACES,
    restartClass: "desktop",
    validateOptions: input => parseOptions(input, {}),
    desktopOverrides: () => ["context-gauge"],
  })
  const desktopSite = syntheticSite({
    packs: createPackRegistry([...site.packs.values(), gaugePack]),
    legacyOwners: { contextGaugeMarkers: [legacyMarker] },
  })

  put(machineManifestPath(host.configDir), JSON.stringify(manifest(host, { packs: { "desktop-gauge": true } }), null, 2))
  const targetDir = defaultOverrideTarget(platform, process.env, host.homeDir)
  installContextGauge({ sourceDir: sourceGui, targetDir, openCodeVersion: "2.7.0", allowWorktree: true })
  writeFileSync(join(targetDir, OVERRIDE_MARKER_FILE), legacyMarker)

  // doctor reports legacy marker refresh (not missing marker) when site.legacyOwners opts in.
  const doc = await runDoctor({ site: desktopSite, checkoutDir: host.checkoutDir, configDir: host.configDir, binDir: host.binDir, probes })
  const overrideCheck = doc.checks.find(check => check.id === "desktop-overrides")
  assert.equal(overrideCheck?.status, "fail")
  assert.match(overrideCheck?.detail ?? "", /legacy marker \(needs refresh\)/)
  assert.doesNotMatch(overrideCheck?.detail ?? "", /missing marker/)

  const applyDeps: ApplyDependencies = {
    detectOpencodeVersion: () => "2.7.0",
    installDesktopOverride: opts => installContextGauge({ ...opts, openCodeVersion: "2.7.0" }),
  }
  const declared = manifest(host, { packs: { "desktop-gauge": true } })

  // Modified legacy override is refused by apply.
  writeFileSync(join(targetDir, "indicator.js"), "module.exports = { v: 99 }\n")
  const refusedModified = await apply(host, declared, desktopSite, applyDeps)
  assert.equal(refusedModified.ok, false)
  assert.match(refusedModified.errors.join("\n"), /modified file/)
  writeFileSync(join(targetDir, "indicator.js"), "module.exports = { v: 1 }\n")

  // Foreign marker is refused by apply even with legacyOwners set.
  writeFileSync(join(targetDir, OVERRIDE_MARKER_FILE), "foreign-tool:context-gauge-override\n")
  const refusedForeign = await apply(host, declared, desktopSite, applyDeps)
  assert.equal(refusedForeign.ok, false)
  assert.match(refusedForeign.errors.join("\n"), /missing installer marker/)

  // Restore exact legacy marker -> apply migrates cleanly to OVERRIDE_MARKER_CONTENT.
  writeFileSync(join(targetDir, OVERRIDE_MARKER_FILE), legacyMarker)
  const migrated = await apply(host, declared, desktopSite, applyDeps)
  assert.equal(migrated.ok, true, JSON.stringify(migrated.errors))
  assert.equal(readFileSync(join(targetDir, OVERRIDE_MARKER_FILE), "utf8"), OVERRIDE_MARKER_CONTENT)

  // Uninstall removes a legacy-marked override cleanly when receipt matches and legacyOwners opts in,
  // and refuses it when legacyOwners is omitted.
  writeFileSync(join(targetDir, OVERRIDE_MARKER_FILE), legacyMarker)
  const state = readSyncState(host.configDir)!
  const legacySha = hashDirectory(targetDir)
  writeSyncState(host.configDir, {
    ...state,
    managedArtifacts: state.managedArtifacts.map(artifact =>
      artifact.kind === "desktop-override" && artifact.id === "context-gauge"
        ? { ...artifact, sha256: legacySha }
        : artifact,
    ),
  })
  const refusedUninstall = uninstallMachine({
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
    dryRun: true,
  })
  assert.equal(refusedUninstall.ok, false)
  assert.ok(refusedUninstall.actions.some(a => a.kind === "desktop-override" && a.status === "refused"))

  const okUninstall = uninstallMachine({
    site: desktopSite,
    configDir: host.configDir,
    checkoutDir: host.checkoutDir,
    homeDir: host.homeDir,
    binDir: host.binDir,
  })
  assert.equal(okUninstall.ok, true, JSON.stringify(okUninstall.errors))
  assert.equal(existsSync(targetDir), false)
})

test("compareConfigParity recognizes V2 plural and legacy singular OpenCode config layouts", () => {
  const pluginPaths = { accounts: "packages/synthetic-accounts", extra: "packages/extra" }
  const existingV2 = {
    $schema: "https://opencode.ai/config.json",
    update: "notify",
    model: { providerID: "example", model: "model", variant: "high" },
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "example", effect: "allow" },
    ],
    plugins: [
      "file:///srv/old/packages/extra",
      {
        package: "file:///srv/old/packages/synthetic-accounts",
        options: { secretFile: "secrets/example-key", stateDir: "/srv/old/state" },
      },
    ],
    providers: {
      custom: { name: "Custom" },
    },
    permissions: [
      { action: "doom_loop", resource: "*", effect: "allow" },
      { action: "shell", resource: "*", effect: "ask" },
      { action: "shell", resource: "git status", effect: "allow" },
      { action: "read", resource: "*", effect: "allow" },
    ],
    agents: {
      helper: {
        mode: "subagent",
        model: { providerID: "example", model: "fast" },
        permissions: [
          { action: "subagent", resource: "*", effect: "deny" },
          { action: "docs_*", resource: "*", effect: "deny" },
        ],
      },
      retired: { disabled: true },
    },
    mcp: {
      timeout: { startup: 30_000 },
      servers: {
        docs: { type: "remote", url: "https://docs.example.com/mcp", disabled: false },
        offline: { type: "remote", url: "https://off.example.com/mcp", disabled: true },
      },
    },
  }

  const compiledSingular = {
    $schema: "https://opencode.ai/config.json",
    update: "notify",
    model: "example/model#high",
    experimental: {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "example", effect: "allow" },
      ],
    },
    plugin: [
      "file:///srv/new/packages/extra",
      [
        "file:///srv/new/packages/synthetic-accounts",
        { secretFile: "secrets/example-key", stateDir: "/srv/new/state" },
      ],
    ],
    provider: {
      custom: { name: "Custom" },
    },
    permission: {
      doom_loop: "allow",
      bash: { "*": "ask", "git status": "allow" },
      read: "allow",
    },
    agent: {
      helper: {
        mode: "subagent",
        model: "example/fast",
        permission: {
          task: "deny",
          "docs_*": "deny",
        },
      },
      retired: { disable: true },
    },
    mcp: {
      timeout: { startup: 30_000 },
      docs: { type: "remote", url: "https://docs.example.com/mcp", enabled: true },
      offline: { type: "remote", url: "https://off.example.com/mcp", enabled: false },
    },
  }

  const match = compareConfigParity(existingV2, compiledSingular, { pluginPaths })
  assert.equal(match.parityOk, true, JSON.stringify(match.discrepancies, null, 2))
  assert.equal(match.discrepancies.length, 0)

  // Real discrepancies in V2 plural layout are caught fail-closed.
  const driftedV2 = {
    ...existingV2,
    model: { providerID: "example", model: "other" },
    policies: [
      ...existingV2.policies,
      { action: "tool.use", resource: "shell:rm *", effect: "deny" },
    ],
    plugins: [
      "file:///srv/old/packages/extra",
      {
        package: "file:///srv/old/packages/synthetic-accounts",
        options: { secretFile: "secrets/different-key", stateDir: "/srv/old/state" },
      },
    ],
    providers: {
      custom: { name: "Different" },
      removedProvider: { name: "Gone" },
    },
    permissions: [
      { action: "doom_loop", resource: "*", effect: "ask" },
      { action: "broken" },
    ],
    agents: {
      helper: {
        mode: "subagent",
        model: { providerID: "example", model: "fast" },
        permissions: [
          { action: "subagent", resource: "*", effect: "allow" },
          { action: "docs_*", resource: "*", effect: "deny" },
        ],
      },
      retired: { disabled: false },
    },
    mcp: {
      timeout: { startup: 60_000 },
      servers: existingV2.mcp.servers,
    },
  }

  const diff = compareConfigParity(driftedV2, compiledSingular, { pluginPaths })
  assert.equal(diff.parityOk, false)
  const keys = diff.discrepancies.map(item => `${item.section} ${item.key}`)
  assert.ok(keys.includes("settings model"), keys.join(", "))
  assert.ok(keys.includes("settings mcp.timeout"), keys.join(", "))
  assert.ok(keys.includes("experimental.policies other"), keys.join(", "))
  assert.ok(keys.includes("plugin accounts.secretFile"), keys.join(", "))
  assert.ok(keys.includes("provider custom"), keys.join(", "))
  assert.ok(keys.includes("provider removedProvider"), keys.join(", "))
  assert.ok(keys.includes("permission (rules)"), keys.join(", "))
  assert.ok(keys.includes("permission (invalid permissions[1])"), keys.join(", "))
  assert.ok(keys.includes("agent helper.permission.task"), keys.join(", "))
  assert.ok(keys.includes("agent retired"), keys.join(", "))
  assert.equal(keys.includes("mcp timeout"), false, "mcp.timeout must not be reported as an MCP server")
})

test("initMachine --from-existing imports V2 plural OpenCode configs and blocks on unknown plural plugins", t => {
  const host = machine(t)
  const otherCheckout = join(host.homeDir, "other-checkout")
  const existingV2 = {
    $schema: "https://opencode.ai/config.json",
    update: "notify",
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "example", effect: "allow" },
    ],
    plugins: [
      {
        package: pluginUrl(otherCheckout, "accounts", platform, { accounts: "packages/synthetic-accounts" }),
        options: { provider: "example", secretFile: "secrets/example-key", verified: true },
      },
    ],
    providers: { example: {} },
    permissions: [{ action: "doom_loop", resource: "*", effect: "allow" }],
    agents: {
      helper: {
        mode: "subagent",
        permissions: [{ action: "subagent", resource: "*", effect: "deny" }],
      },
      worker: {
        mode: "subagent",
        model: { providerID: "example", model: "model" },
      },
    },
  }
  put(join(host.configDir, "opencode.jsonc"), JSON.stringify(existingV2, null, 2))
  const imported = initMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    homeDir: host.homeDir,
    platform,
    arch,
    surface: "headless",
    probes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(imported.ok, true, JSON.stringify({ blockingReasons: imported.blockingReasons, warnings: imported.warnings }))
  assert.ok(imported.warnings.some(w => w.includes("loads plugins from")))

  // Unknown plugin in V2 plural `plugins` array is still extracted and blocks import.
  put(join(host.configDir, "opencode.jsonc"), JSON.stringify({ plugins: [{ package: "mystery-v2", options: {} }] }))
  const blocked = initMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    homeDir: host.homeDir,
    platform,
    arch,
    surface: "headless",
    probes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(blocked.ok, false)
  assert.ok(blocked.blockingReasons!.includes("mystery-v2 was dropped"))
})

test("applyMachine and sanitizeConfigForIsolatedCheck handle V2 plural previous configs cleanly", async t => {
  const host = machine(t)
  const sandboxRoot = join(host.homeDir, "sandbox")
  const dummySecretPath = join(sandboxRoot, "dummy-secret")

  // sanitizeConfigForIsolatedCheck redirects live-state options inside V2 `plugins` and preserves `mcp.timeout`.
  const liveStateFile = join(host.homeDir, ".local", "state", "opencode", "state.json")
  const sanitized = sanitizeConfigForIsolatedCheck(
    {
      plugins: [
        {
          package: "file:///srv/config/packages/accounts",
          options: {
            stateFile: liveStateFile,
            secretFile: join(host.configDir, "secrets", "example-key"),
            token: `{file:${join(host.configDir, "secrets", "example-key")}}`,
          },
        },
      ],
      mcp: {
        timeout: { startup: 15_000 },
        servers: {
          docs: { type: "remote", url: "https://docs.example.com/mcp", disabled: false },
        },
      },
    },
    { configDir: host.configDir, sandboxRoot, dummySecretPath },
  ) as {
    plugins: [{ package: string; options: { stateFile: string; secretFile: string; token: string } }]
    mcp: { timeout: Record<string, unknown>; servers: { docs: { disabled: boolean } } }
  }
  assert.equal(sanitized.plugins[0].package, "file:///srv/config/packages/accounts")
  assert.ok(sanitized.plugins[0].options.stateFile.startsWith(join(sandboxRoot, "redirected")))
  assert.equal(sanitized.plugins[0].options.secretFile, dummySecretPath)
  assert.equal(sanitized.plugins[0].options.token, `{file:${dummySecretPath}}`)
  assert.deepEqual(sanitized.mcp.timeout, { startup: 15_000 })
  assert.equal(sanitized.mcp.servers.docs.disabled, true)

  // Seed initial sync-state, then replace live opencode.jsonc with equivalent V2 plural `plugins` syntax.
  const first = await apply(host, manifest(host))
  assert.equal(first.ok, true, first.errors.join("; "))
  const liveConfigPath = join(host.configDir, "opencode.jsonc")
  const workspaceAccountUrl = pluginUrl(host.checkoutDir, "accounts", platform, { accounts: "packages/synthetic-accounts" })

  // Identical service plugin URL + options in V2 plural `plugins` -> reload only (no spurious service restart).
  writeFileSync(
    liveConfigPath,
    JSON.stringify({
      plugins: [
        {
          package: workspaceAccountUrl,
          options: { provider: "example", secretFile: "secrets/example-key", verified: true },
        },
      ],
    }),
  )
  const sameOptionsApply = await apply(host, manifest(host))
  assert.equal(sameOptionsApply.ok, true, sameOptionsApply.errors.join("; "))
  assert.equal(sameOptionsApply.activation, "reload")

  // Changed service plugin options in V2 plural `plugins` -> service restart required.
  writeFileSync(
    liveConfigPath,
    JSON.stringify({
      plugins: [
        {
          package: workspaceAccountUrl,
          options: { provider: "example", secretFile: "secrets/old-key", verified: true },
        },
      ],
    }),
  )
  const changedOptionsApply = await apply(host, manifest(host))
  assert.equal(changedOptionsApply.ok, true, changedOptionsApply.errors.join("; "))
  assert.equal(changedOptionsApply.activation, "service")

  // Legacy plugins/v2/* URL inside V2 plural `plugins` triggers workspace migration backup + service restart.
  const legacyUrl = `${workspaceAccountUrl.replace("/packages/synthetic-accounts", "/plugins/v2/accounts")}`
  writeFileSync(
    liveConfigPath,
    JSON.stringify({
      plugins: [{ package: legacyUrl, options: { provider: "example", secretFile: "secrets/example-key", verified: true } }],
    }),
  )
  const migratedApply = await apply(host, manifest(host))
  assert.equal(migratedApply.ok, true, migratedApply.errors.join("; "))
  assert.equal(migratedApply.activation, "service")
  assert.ok(migratedApply.guidance.some(line => line.includes("Pre-cutover workspace migration backup")))
})

test("machinePaths uses standard XDG defaults on Windows", () => {
  assert.deepEqual(machinePaths({ platform: "win32", homeDir: "C:\\Users\\alice" }), {
    config: "C:\\Users\\alice\\.config\\opencode",
    data: "C:\\Users\\alice\\.local\\share\\opencode",
    state: "C:\\Users\\alice\\.local\\state\\opencode",
    cache: "C:\\Users\\alice\\.cache\\opencode",
    database: "C:\\Users\\alice\\.local\\share\\opencode\\opencode.db",
  })
})

const denyAllPolicies = { experimental: { policies: [{ action: "provider.use", resource: "*", effect: "deny" }] } }

test("compareConfigParity preserves permission rule order for overlapping patterns and wildcard actions", () => {
  // Overlapping resource patterns in reversed order must NOT compare equal (top-level).
  const allowThenDeny = {
    ...denyAllPolicies,
    permissions: [
      { action: "shell", resource: "git *", effect: "allow" },
      { action: "shell", resource: "git push *", effect: "deny" },
    ],
  }
  const denyThenAllow = {
    ...denyAllPolicies,
    permissions: [
      { action: "shell", resource: "git push *", effect: "deny" },
      { action: "shell", resource: "git *", effect: "allow" },
    ],
  }
  const reversedTop = compareConfigParity(allowThenDeny, denyThenAllow)
  assert.equal(reversedTop.parityOk, false)
  assert.ok(reversedTop.discrepancies.some(item => item.section === "permission" && item.key === "shell"))

  // Equivalent order across V2 array and legacy object compares equal.
  const legacySameOrder = {
    ...denyAllPolicies,
    permission: { bash: { "git *": "allow", "git push *": "deny" } },
  }
  assert.equal(compareConfigParity(allowThenDeny, legacySameOrder).parityOk, true)
  // Reversed legacy object vs V2 array fails closed and preserves compiled `bash` key.
  const legacyReversed = {
    ...denyAllPolicies,
    permission: { bash: { "git push *": "deny", "git *": "allow" } },
  }
  const reversedVsLegacy = compareConfigParity(allowThenDeny, legacyReversed)
  assert.equal(reversedVsLegacy.parityOk, false)
  assert.ok(reversedVsLegacy.discrepancies.some(item => item.section === "permission" && item.key === "bash"))

  // OpenCode matches `git push *` against bare `git push`, so reversing their order must NOT pass parity.
  const pushThenStar = {
    ...denyAllPolicies,
    permissions: [
      { action: "shell", resource: "git push", effect: "allow" },
      { action: "shell", resource: "git push *", effect: "deny" },
    ],
  }
  const starThenPush = {
    ...denyAllPolicies,
    permissions: [
      { action: "shell", resource: "git push *", effect: "deny" },
      { action: "shell", resource: "git push", effect: "allow" },
    ],
  }
  assert.equal(compareConfigParity(pushThenStar, starThenPush).parityOk, false)

  // Flat, pairwise-disjoint `resource: "*"` permissions in different order still compare equal.
  const disjointFlatA = {
    ...denyAllPolicies,
    permissions: [
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "doom_loop", resource: "*", effect: "allow" },
      { action: "docs_*", resource: "*", effect: "deny" },
    ],
  }
  const disjointFlatB = {
    ...denyAllPolicies,
    permission: { "docs_*": "deny", doom_loop: "allow", external_directory: "allow" },
  }
  assert.equal(compareConfigParity(disjointFlatA, disjointFlatB).parityOk, true)

  // Overlapping wildcard actions (`*` and `shell`, `mcp_*` and `*_write`) preserve cross-action order.
  const wildcardOrderA = {
    ...denyAllPolicies,
    permissions: [
      { action: "mcp_*", resource: "*", effect: "allow" },
      { action: "*_write", resource: "*", effect: "deny" },
    ],
  }
  const wildcardOrderB = {
    ...denyAllPolicies,
    permissions: [
      { action: "*_write", resource: "*", effect: "deny" },
      { action: "mcp_*", resource: "*", effect: "allow" },
    ],
  }
  assert.equal(compareConfigParity(wildcardOrderA, wildcardOrderB).parityOk, false)
  assert.equal(compareConfigParity(wildcardOrderA, wildcardOrderA).parityOk, true)

  // Trailing wildcard action `*` shadows earlier specific action `shell`.
  const starFirst = {
    ...denyAllPolicies,
    permissions: [
      { action: "*", resource: "*", effect: "deny" },
      { action: "shell", resource: "*", effect: "allow" },
    ],
  }
  const starLast = {
    ...denyAllPolicies,
    permissions: [
      { action: "shell", resource: "*", effect: "allow" },
      { action: "*", resource: "*", effect: "deny" },
    ],
  }
  assert.equal(compareConfigParity(starFirst, starLast).parityOk, false)

  // Agent permissions enforce the exact same ordering guarantees.
  const agentA = {
    ...denyAllPolicies,
    agents: {
      worker: {
        mode: "subagent",
        permissions: [
          { action: "shell", resource: "git *", effect: "allow" },
          { action: "shell", resource: "git push *", effect: "deny" },
        ],
      },
    },
  }
  const agentB = {
    ...denyAllPolicies,
    agent: {
      worker: {
        mode: "subagent",
        permission: { bash: { "git push *": "deny", "git *": "allow" } },
      },
    },
  }
  const agentDiff = compareConfigParity(agentA, agentB)
  assert.equal(agentDiff.parityOk, false)
  assert.ok(agentDiff.discrepancies.some(item => item.section === "agent" && item.key === "worker.permission.bash"))

  // Newly denied trailing rules on `light.permission.` remain upgrades even alongside `*`.
  const lightBefore = {
    ...denyAllPolicies,
    agent: { light: { mode: "subagent", permission: { "*": "ask" } } },
  }
  const lightAfter = {
    ...denyAllPolicies,
    agent: { light: { mode: "subagent", permission: { "*": "ask", "docs_*": "deny" } } },
  }
  const lightUpgrade = compareConfigParity(lightBefore, lightAfter)
  assert.equal(lightUpgrade.parityOk, true, JSON.stringify(lightUpgrade.discrepancies))
  assert.ok(lightUpgrade.intentionalUpgrades.some(item => item.key === "light.permission.docs_*"))
})

test("compareConfigParity preserves legacy task and bash permission keys in parity reports", () => {
  const legacyBefore = {
    ...denyAllPolicies,
    permission: { bash: "allow" },
    agent: {
      "expert-a": {
        mode: "subagent",
        permission: { task: "allow" },
      },
    },
  }
  const legacyAfter = {
    ...denyAllPolicies,
    permission: { bash: "ask" },
    agent: {
      "expert-a": {
        mode: "subagent",
        permission: { task: "deny" },
      },
    },
  }
  const legacyDiff = compareConfigParity(legacyBefore, legacyAfter)
  assert.equal(legacyDiff.parityOk, false)
  const legacyKeys = legacyDiff.discrepancies.map(item => `${item.section} ${item.key}`)
  assert.ok(legacyKeys.includes("permission bash"), legacyKeys.join(", "))
  assert.ok(legacyKeys.includes("agent expert-a.permission.task"), legacyKeys.join(", "))
  assert.equal(legacyKeys.includes("permission shell"), false)
  assert.equal(legacyKeys.includes("agent expert-a.permission.subagent"), false)

  // Removed legacy permission retains its existing legacy key (`task`).
  const removedTask = compareConfigParity(legacyBefore, {
    ...denyAllPolicies,
    permission: { bash: "allow" },
    agent: { "expert-a": { mode: "subagent", permission: {} } },
  })
  assert.ok(removedTask.discrepancies.some(item => item.section === "agent" && item.key === "expert-a.permission.task"))

  // V2-to-V2 comparison preserves V2 keys (`subagent`, `shell`).
  const v2Diff = compareConfigParity(
    {
      ...denyAllPolicies,
      permissions: [{ action: "shell", resource: "*", effect: "allow" }],
      agents: { "expert-a": { mode: "subagent", permissions: [{ action: "subagent", resource: "*", effect: "allow" }] } },
    },
    {
      ...denyAllPolicies,
      permissions: [{ action: "shell", resource: "*", effect: "deny" }],
      agents: { "expert-a": { mode: "subagent", permissions: [{ action: "subagent", resource: "*", effect: "deny" }] } },
    },
  )
  const v2Keys = v2Diff.discrepancies.map(item => `${item.section} ${item.key}`)
  assert.ok(v2Keys.includes("permission shell"), v2Keys.join(", "))
  assert.ok(v2Keys.includes("agent expert-a.permission.subagent"), v2Keys.join(", "))
})

test("malformed plugin entries never leak secrets in parity or initMachine", t => {
  const secret1 = "SECRET-API-KEY-ONE"
  const secret2 = "SECRET-TOKEN-TWO"
  const secret3 = "SECRET-RAW-THREE"
  const secret4 = "ZZDUMMY"
  const malformedExisting = {
    ...denyAllPolicies,
    plugins: [
      { options: { apiKey: secret1 } },
      [123, { token: secret2 }],
      { package: "accounts", options: secret3 },
      `file:///%${secret4}`,
    ],
  }
  const parity = compareConfigParity(malformedExisting, denyAllPolicies)
  assert.equal(parity.parityOk, false)
  const serializedParity = JSON.stringify(parity)
  for (const secret of [secret1, secret2, secret3, secret4]) {
    assert.equal(serializedParity.includes(secret), false, `parity leaked ${secret}`)
  }
  const keys = parity.discrepancies.map(item => `${item.section} ${item.key}`)
  assert.ok(keys.includes("plugin <invalid-plugin[0]>"), keys.join(", "))
  assert.ok(keys.includes("plugin <invalid-plugin[1]>"), keys.join(", "))
  assert.ok(keys.includes("plugin <invalid-plugin[2]>"), keys.join(", "))
  assert.ok(keys.includes("plugin <invalid-plugin[3]>"), keys.join(", "))

  // Even identical malformed plugin entries in both configs must not pass parity.
  const bothMalformed = compareConfigParity(malformedExisting, malformedExisting)
  assert.equal(bothMalformed.parityOk, false)
  assert.equal(JSON.stringify(bothMalformed).includes(secret1), false)

  // initMachine --from-existing blocks safely without leaking options or raw entry contents.
  const host = machine(t)
  put(join(host.configDir, "opencode.jsonc"), JSON.stringify(malformedExisting, null, 2))
  const imported = initMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    homeDir: host.homeDir,
    platform,
    arch,
    surface: "headless",
    probes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(imported.ok, false)
  assert.equal(imported.wroteManifest, false)
  const serializedInit = JSON.stringify(imported)
  for (const secret of [secret1, secret2, secret3]) {
    assert.equal(serializedInit.includes(secret), false, `initMachine leaked ${secret}`)
  }
  assert.ok(imported.blockingReasons!.some(reason => reason.includes("<invalid-plugin[0]>")))
})

test("malformed singular/plural sections and conflicting dual layouts always produce discrepancies", t => {
  const cases: readonly { readonly name: string; readonly config: Record<string, unknown>; readonly expectedSection: string }[] = [
    { name: "plugins string", config: { ...denyAllPolicies, plugins: "bad" }, expectedSection: "plugin" },
    { name: "plugin string", config: { ...denyAllPolicies, plugin: "bad" }, expectedSection: "plugin" },
    { name: "providers string", config: { ...denyAllPolicies, providers: "bad" }, expectedSection: "provider" },
    { name: "provider array", config: { ...denyAllPolicies, provider: [] }, expectedSection: "provider" },
    { name: "agents array", config: { ...denyAllPolicies, agents: [] }, expectedSection: "agent" },
    { name: "agent string", config: { ...denyAllPolicies, agent: "bad" }, expectedSection: "agent" },
    { name: "agent entry non-object", config: { ...denyAllPolicies, agents: { helper: "bad" } }, expectedSection: "agent" },
    { name: "agent conflicting disable/disabled", config: { ...denyAllPolicies, agents: { helper: { disable: true, disabled: false } } }, expectedSection: "agent" },
    { name: "permissions string", config: { ...denyAllPolicies, permissions: "bad" }, expectedSection: "permission" },
    { name: "permission array", config: { ...denyAllPolicies, permission: [] }, expectedSection: "permission" },
    { name: "policies string", config: { ...denyAllPolicies, policies: "bad" }, expectedSection: "experimental.policies" },
    { name: "experimental string", config: { experimental: "bad" }, expectedSection: "settings" },
    { name: "experimental.policies string", config: { experimental: { policies: "bad" } }, expectedSection: "experimental.policies" },
    { name: "mcp string", config: { ...denyAllPolicies, mcp: "bad" }, expectedSection: "mcp" },
    { name: "mcp.servers string", config: { ...denyAllPolicies, mcp: { servers: "bad" } }, expectedSection: "mcp" },
    { name: "mcp server entry string", config: { ...denyAllPolicies, mcp: { servers: { docs: "bad" } } }, expectedSection: "mcp" },
    { name: "conflicting plugin and plugins", config: { ...denyAllPolicies, plugin: [], plugins: [] }, expectedSection: "plugin" },
    { name: "conflicting provider and providers", config: { ...denyAllPolicies, provider: { a: {} }, providers: { b: {} } }, expectedSection: "provider" },
    { name: "conflicting agent and agents", config: { ...denyAllPolicies, agent: {}, agents: {} }, expectedSection: "agent" },
    { name: "conflicting permission and permissions", config: { ...denyAllPolicies, permission: { bash: "allow" }, permissions: [{ action: "shell", resource: "*", effect: "deny" }] }, expectedSection: "permission" },
    { name: "conflicting experimental.policies and policies", config: { ...denyAllPolicies, policies: [{ action: "provider.use", resource: "*", effect: "deny" }] }, expectedSection: "experimental.policies" },
    { name: "duplicate server across mcp.servers and direct mcp", config: { ...denyAllPolicies, mcp: { servers: { a: { type: "remote", url: "https://a.example" } }, a: { type: "remote", url: "https://a.example" } } }, expectedSection: "mcp" },
    { name: "conflicting update and autoupdate", config: { ...denyAllPolicies, update: "notify", autoupdate: false }, expectedSection: "settings" },
  ]

  for (const { name, config, expectedSection } of cases) {
    const report = compareConfigParity(config, denyAllPolicies)
    assert.equal(report.parityOk, false, `expected discrepancy for ${name}`)
    assert.ok(
      report.discrepancies.some(item => item.section === expectedSection),
      `expected section ${expectedSection} for ${name}, got ${JSON.stringify(report.discrepancies)}`,
    )
  }

  // Mixed mcp.servers + direct mcp with distinct IDs is valid and passes parity against itself.
  const mixedDistinctMcp = {
    ...denyAllPolicies,
    mcp: {
      servers: { railway: { type: "local", command: ["railway", "mcp"], protocol: "legacy", disabled: true } },
      firecrawl: { type: "remote", url: "https://firecrawl.example/mcp", enabled: true },
    },
  }
  assert.equal(compareConfigParity(mixedDistinctMcp, mixedDistinctMcp).parityOk, true)

  // Newly added disabled agent with malformed permissions fails parity instead of passing as an upgrade.
  const badNewDisabledAgent = compareConfigParity(denyAllPolicies, {
    ...denyAllPolicies,
    agents: { retired: { disabled: true, permissions: "bad" } },
  })
  assert.equal(badNewDisabledAgent.parityOk, false)
  assert.ok(badNewDisabledAgent.discrepancies.some(item => item.section === "agent" && item.key === "retired.permission.(invalid permissions)"))

  // initMachine blocks malformed plural container without leaking container contents.
  const host = machine(t)
  const secretContainer = "SECRET-MALFORMED-PLUGINS-VALUE"
  put(join(host.configDir, "opencode.jsonc"), JSON.stringify({ ...denyAllPolicies, plugins: secretContainer }))
  const imported = initMachine({
    site,
    checkoutDir: host.checkoutDir,
    configDir: host.configDir,
    homeDir: host.homeDir,
    platform,
    arch,
    surface: "headless",
    probes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(imported.ok, false)
  assert.equal(JSON.stringify(imported).includes(secretContainer), false)
})

test("compareConfigParity rejects provider policies with differing wildcard or non-standard rules", () => {
  const withWildcardDeny = {
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "company-us", effect: "allow" },
      { action: "provider.use", resource: "company-*", effect: "deny" },
    ],
  }
  const literalAllowOnly = {
    experimental: {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "company-us", effect: "allow" },
      ],
    },
  }
  const wildcardDiff = compareConfigParity(withWildcardDeny, literalAllowOnly)
  assert.equal(wildcardDiff.parityOk, false)
  assert.ok(wildcardDiff.discrepancies.some(item => item.section === "experimental.policies"))

  // Wildcard allow vs literal allow also fails closed.
  const wildcardAllow = {
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "company-*", effect: "allow" },
    ],
  }
  assert.equal(compareConfigParity(wildcardAllow, literalAllowOnly).parityOk, false)

  // Trailing wildcard allow (`*`) vs literal allow fails closed.
  const trailingAllowAll = {
    policies: [
      { action: "provider.use", resource: "*", effect: "deny" },
      { action: "provider.use", resource: "company-us", effect: "allow" },
      { action: "provider.use", resource: "*", effect: "allow" },
    ],
  }
  assert.equal(compareConfigParity(trailingAllowAll, literalAllowOnly).parityOk, false)

  // Identical wildcard policy lists across V2 `policies` and legacy `experimental.policies` still pass.
  const sameWildcardLegacy = {
    experimental: { policies: withWildcardDeny.policies },
  }
  assert.equal(compareConfigParity(withWildcardDeny, sameWildcardLegacy).parityOk, true)

  // Distinct literal allow rules in different order still pass.
  const reorderedLiterals = compareConfigParity(
    {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "alpha", effect: "allow" },
        { action: "provider.use", resource: "beta", effect: "allow" },
      ],
    },
    {
      experimental: {
        policies: [
          { action: "provider.use", resource: "*", effect: "deny" },
          { action: "provider.use", resource: "beta", effect: "allow" },
          { action: "provider.use", resource: "alpha", effect: "allow" },
        ],
      },
    },
  )
  assert.equal(reorderedLiterals.parityOk, true, JSON.stringify(reorderedLiterals.discrepancies))

  // Non-object policy entries fail closed even if present on both sides.
  const badPolicy = {
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }, "bad"],
  }
  assert.equal(compareConfigParity(badPolicy, badPolicy).parityOk, false)
})

test("compareConfigParity normalizes Windows slash styles and cmd.exe batch-wrapped MCP commands", () => {
  const existing = {
    ...denyAllPolicies,
    plugins: [
      { package: "file:///C:/Users/alice/repo/plugins/v2/afk", options: { stateFile: "C:/Users/alice/.local/state/opencode/afk.json" } },
    ],
    mcp: {
      servers: {
        firecrawl: { type: "local", command: ["npx", "-y", "firecrawl-mcp"], disabled: false },
      },
    },
  }
  const compiled = {
    ...denyAllPolicies,
    plugin: [
      ["file:///C:/Users/alice/repo/.toolkit/packages/afk", { stateFile: "C:\\Users\\alice\\.local\\state\\opencode\\afk.json" }],
    ],
    mcp: {
      firecrawl: {
        type: "local",
        command: ["cmd.exe", "/d", "/v:off", "/c", "C:\\Program Files\\nodejs\\npx.cmd", "-y", "firecrawl-mcp"],
        enabled: true,
      },
    },
  }
  const report = compareConfigParity(existing, compiled)
  assert.equal(report.parityOk, true, JSON.stringify(report.discrepancies, null, 2))
  assert.ok(report.intentionalUpgrades.some(item => item.section === "mcp" && item.key === "firecrawl"))

  // Arbitrary cmd.exe commands, non-cmd.exe wrappers, unsafe args, or POSIX paths are NOT treated as upgrades.
  for (const command of [
    ["cmd.exe", "/d", "/v:off", "/c", "C:\\Windows\\System32\\npx.exe", "-y", "firecrawl-mcp"],
    ["cmd.bat", "/d", "/v:off", "/c", "C:\\Program Files\\nodejs\\npx.cmd", "-y", "firecrawl-mcp"],
    ["C:\\evil\\cmd.exe", "/d", "/v:off", "/c", "C:\\Program Files\\nodejs\\npx.cmd", "-y", "firecrawl-mcp"],
    ["cmd.exe", "/d", "/v:off", "/c", "/usr/local/bin/npx.cmd", "-y", "firecrawl-mcp"],
    ["cmd.exe", "/d", "/v:off", "/c", "C:\\Program Files\\nodejs\\npx.cmd", "-y", "firecrawl-mcp&calc"],
  ]) {
    assert.equal(
      compareConfigParity(existing, {
        ...compiled,
        mcp: { firecrawl: { type: "local", command, enabled: true } },
      }).parityOk,
      false,
      `expected discrepancy for ${JSON.stringify(command)}`,
    )
  }

  // UNC Windows paths normalize slashes, while POSIX paths with literal backslashes do NOT falsely match.
  const uncMatch = compareConfigParity(
    { ...denyAllPolicies, plugins: [{ package: "file:///C:/repo/plugins/v2/afk", options: { stateFile: "//fileserver/share/afk.json" } }] },
    { ...denyAllPolicies, plugin: [["file:///C:/repo/.toolkit/packages/afk", { stateFile: "\\\\fileserver\\share\\afk.json" }]] },
  )
  assert.equal(uncMatch.parityOk, true, JSON.stringify(uncMatch.discrepancies))

  const posixBackslash = compareConfigParity(
    { ...denyAllPolicies, plugins: [{ package: "file:///srv/repo/plugins/v2/afk", options: { stateFile: "/tmp/a\\b" } }] },
    { ...denyAllPolicies, plugin: [["file:///srv/repo/.toolkit/packages/afk", { stateFile: "/tmp/a/b" }]] },
  )
  assert.equal(posixBackslash.parityOk, false)
})

test("resolveNativeOpencodeBinary prefers Windows Desktop opencode-cli.exe over PATH .cmd wrappers", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows native binary check requires Windows path semantics")
    return
  }
  const root = mkdtempSync(join(realpathSync(tmpdir()), "sync-win-bin-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const localAppData = join(root, "AppData", "Local")
  const bundledCli = join(localAppData, "Programs", "@opencode-aidesktop", "opencode-cli.exe")
  const npmBin = join(root, "npm")
  const cmdShim = join(npmBin, "opencode.cmd")
  put(bundledCli, "MZ-fake-native-binary-payload")
  put(cmdShim, "@echo off\r\necho opencode\r\n")

  const resolved = resolveNativeOpencodeBinary(root, {
    platform: "win32",
    env: { LOCALAPPDATA: localAppData, PATH: npmBin },
  })
  assert.equal(resolved.ok, true)
  if (resolved.ok) assert.equal(resolved.path, bundledCli)

  const overrideBin = join(root, "override", "opencode-cli.exe")
  put(overrideBin, "MZ-override-native-binary-payload")
  const overridden = resolveNativeOpencodeBinary(root, {
    platform: "win32",
    env: { V2_TEST_APP_PATH: overrideBin, LOCALAPPDATA: localAppData, PATH: npmBin },
  })
  assert.equal(overridden.ok, true)
  if (overridden.ok) assert.equal(overridden.path, overrideBin)

  const overrideDir = join(root, "override-dir")
  const overrideDirBin = join(overrideDir, "opencode-cli.exe")
  put(overrideDirBin, "MZ-override-dir-native-binary-payload")
  const overriddenFromDir = resolveNativeOpencodeBinary(root, {
    platform: "win32",
    env: { V2_TEST_APP_PATH: overrideDir, LOCALAPPDATA: localAppData, PATH: npmBin },
  })
  assert.equal(overriddenFromDir.ok, true)
  if (overriddenFromDir.ok) assert.equal(overriddenFromDir.path, overrideDirBin)

  const missingOverride = resolveNativeOpencodeBinary(root, {
    platform: "win32",
    env: { V2_TEST_APP_PATH: join(root, "missing-override.exe"), LOCALAPPDATA: localAppData, PATH: npmBin },
  })
  assert.equal(missingOverride.ok, false)

  const shimOnly = resolveNativeOpencodeBinary(root, {
    platform: "win32",
    env: { LOCALAPPDATA: join(root, "MissingLocal"), PATH: npmBin },
  })
  assert.equal(shimOnly.ok, false)
  if (!shimOnly.ok) assert.match(shimOnly.reason, /Native OpenCode binary not found/)
})
