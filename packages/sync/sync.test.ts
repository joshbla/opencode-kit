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
import { applyMachine, type ApplyDependencies } from "./apply.ts"
import { runCheck } from "./check.ts"
import { checkCliShims, hasShimOwnershipMarker, installCliShims, SHIM_MARKER_PREFIX } from "./cli-shims.ts"
import { runOcSyncCli } from "./cli.ts"
import { runDoctor } from "./doctor.ts"
import { ABSENT, compileMachineConfig, createPackRegistry, definePack, GENERATED_HEADER, parseJsonc, parseOptions, PLATFORMS, SURFACES, validateMachineManifest, type CompileProbes } from "./engine/index.ts"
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
