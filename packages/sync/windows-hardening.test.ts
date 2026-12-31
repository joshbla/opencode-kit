import assert from "node:assert/strict"
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { test } from "node:test"
import {
  applyMachine,
  formatLegacyMigrationRollbackCommand,
  inspectModelCheckOutput,
  linkHomePrerequisites,
  modelCheckEnvironment,
  resolveNativeOpencodeBinary,
  sanitizeConfigForIsolatedCheck,
  validateStagedConfigText,
} from "./apply.ts"
import { buildOsNotificationCommand } from "./check.ts"
import { isBinDirOnPath } from "./cli-shims.ts"
import { runDoctor } from "./doctor.ts"
import {
  ABSENT,
  compileMachineConfig,
  createPackRegistry,
  definePack,
  parseOptions,
  PLATFORMS,
  SURFACES,
  validateMachineManifest,
  type CompileProbes,
} from "./engine/index.ts"
import { initMachine } from "./init.ts"
import { compareConfigParity } from "./parity.ts"
import { isExecutableFile, resolveOnPath } from "./probes.ts"
import { renderScheduleFiles, unregisterScheduledCheck } from "./schedule.ts"
import { parseSitePluginLocation, resolveSitePluginPaths } from "./site.ts"
import { hashDirectory, uninstallSkills } from "./skills.ts"
import { hostPathKey, isInsideOrEqual, renameWithRetrySync, sameHostPath } from "./state.ts"
import { syntheticSite } from "./synthetic-site.ts"
import { uninstallMachine } from "./uninstall.ts"

const put = (filePath: string, content: string): string => {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, "utf8")
  return filePath
}

const makeTempDir = (t: test.TestContext, prefix: string): string => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const alwaysOkProbes: CompileProbes = {
  hasBinary: () => true,
  resolveBinary: (name) => `/usr/bin/${name}`,
  hasSecret: () => true,
}

// ---------------------------------------------------------------------------
// 1. Dual-layout V2 config completeness
// ---------------------------------------------------------------------------

test("validateStagedConfigText supports V2 plural layouts and excludes scalar mcp.timeout", () => {
  const v2Config = {
    $schema: "https://opencode.ai/config.json",
    policies: [{ action: "provider.use", resource: "*", effect: "deny" }],
    agents: {
      helper: {
        permissions: [{ action: "docs_*", resource: "*", effect: "deny" }],
      },
      retired: {
        disabled: true,
      },
    },
    mcp: {
      timeout: 30000,
      docs: { type: "remote", url: "https://docs.example.com/mcp", enabled: false },
    },
  }
  assert.deepEqual(validateStagedConfigText(JSON.stringify(v2Config), ["helper", "retired"]), [])

  // Missing denial for an active V2 agent must fail.
  const missingDeny = {
    ...v2Config,
    agents: {
      helper: { permissions: [] },
    },
  }
  const problems = validateStagedConfigText(JSON.stringify(missingDeny), ["helper"])
  assert.equal(problems.length, 1)
  assert.match(problems[0]!, /docs_\*/)

  // Subsequent overlapping allow/ask rules after docs_*: deny must be rejected (last-match-wins).
  for (const bypassingRules of [
    [
      { action: "docs_*", resource: "*", effect: "deny" },
      { action: "docs_search", resource: "*", effect: "allow" },
    ],
    [
      { action: "docs_*", resource: "*", effect: "deny" },
      { action: "*", resource: "*", effect: "allow" },
    ],
    [
      { action: "docs_*", resource: "*", effect: "deny" },
      { action: "docs_*", resource: "*", effect: "allow" },
    ],
    [
      { action: "docs_*", resource: "*", effect: "deny" },
      { action: "docs_search", resource: "https://docs.example.com", effect: "ask" },
    ],
  ]) {
    const bypassed = {
      ...v2Config,
      agents: { helper: { permissions: bypassingRules } },
    }
    const bypassProblems = validateStagedConfigText(JSON.stringify(bypassed), ["helper"])
    assert.equal(bypassProblems.length, 1, `expected rejection for ${JSON.stringify(bypassingRules)}`)
    assert.match(bypassProblems[0]!, /docs_\*/)
  }

  // Legacy permission object layout also rejects docs_*: deny followed by docs_search: allow or *: allow.
  for (const legacyPerm of [
    { "docs_*": "deny", docs_search: "allow" },
    { "docs_*": "deny", "*": "allow" },
  ]) {
    const legacyBypassed = {
      $schema: "https://opencode.ai/config.json",
      experimental: { policies: [{ action: "provider.use", resource: "*", effect: "deny" }] },
      agent: { helper: { permission: legacyPerm } },
      mcp: { docs: { type: "remote", url: "https://docs.example.com/mcp", enabled: false } },
    }
    const legacyProblems = validateStagedConfigText(JSON.stringify(legacyBypassed), ["helper"])
    assert.equal(legacyProblems.length, 1, `expected legacy rejection for ${JSON.stringify(legacyPerm)}`)
    assert.match(legacyProblems[0]!, /docs_\*/)
  }

  // Disjoint subsequent allow or a final blanket docs_*: deny after an earlier allow remains valid.
  for (const validRules of [
    [
      { action: "docs_*", resource: "*", effect: "deny" },
      { action: "other_tool", resource: "*", effect: "allow" },
    ],
    [
      { action: "docs_search", resource: "*", effect: "allow" },
      { action: "docs_*", resource: "*", effect: "deny" },
    ],
  ]) {
    const valid = {
      ...v2Config,
      agents: { helper: { permissions: validRules } },
    }
    assert.deepEqual(validateStagedConfigText(JSON.stringify(valid), ["helper"]), [])
  }
})

test("compileMachineConfig rejects docs_*: deny followed by overlapping allow rules (last-match-wins)", () => {
  const baseSite = syntheticSite()
  for (const trailingGrant of [{ docs_search: "allow" as const }, { "*": "allow" as const }]) {
    const badPackSite = syntheticSite({
      packs: createPackRegistry([
        ...baseSite.packs.values(),
        definePack({
          id: "bypass-pack",
          description: "Attempts to re-allow an MCP tool after denying its prefix.",
          activation: "optional",
          platforms: PLATFORMS,
          surfaces: SURFACES,
          restartClass: "reload",
          validateOptions: (input) => parseOptions(input, {}),
          agents: () => ({
            helper: {
              permission: {
                "docs_*": "deny",
                ...trailingGrant,
              },
            },
          }),
        }),
      ]),
    })
    const manifest = validateMachineManifest(
      {
        schemaVersion: 1,
        label: "perm-check",
        platform: "darwin",
        arch: "arm64",
        surface: "headless",
        checkoutDir: "/repo",
        homeDir: "/home/alice",
        binaries: {},
        accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
        packs: { "docs-server": true, "bypass-pack": true },
        declinedPacks: [],
        overrides: [],
      },
      badPackSite,
    )
    assert.throws(
      () => compileMachineConfig(manifest, alwaysOkProbes, badPackSite),
      /agent\.helper must be denied docs_\*/,
      `expected compileMachineConfig to reject trailing grant ${JSON.stringify(trailingGrant)}`,
    )
  }
})

test("sanitizeConfigForIsolatedCheck omits conflicting MCP flags, redacts apiKeyFile, and normalizes Windows {file:...} refs", () => {
  const configDir = "/tmp/oc-config"
  const sandboxRoot = "/tmp/oc-sandbox"
  const sanitized = sanitizeConfigForIsolatedCheck(
    {
      provider: {
        example: {
          options: {
            apiKey: "{file:C:\\Users\\alice\\.config\\opencode\\secrets\\key}",
            apiKeyFile: "/tmp/oc-config/secrets/provider-key",
          },
        },
      },
      mcp: {
        timeout: 15000,
        directSrv: { type: "remote", url: "https://a.example", disabled: false, enabled: true },
        servers: {
          nestedSrv: { type: "local", command: ["tool"], enabled: true, disabled: false },
        },
      },
    },
    {
      configDir,
      sandboxRoot,
      dummySecretPath: "C:\\Temp\\sandbox\\dummy-secret",
    },
  ) as Record<string, any>

  assert.equal(sanitized.provider.example.options.apiKey, "{file:C:/Temp/sandbox/dummy-secret}")
  assert.equal(sanitized.provider.example.options.apiKeyFile, "C:\\Temp\\sandbox\\dummy-secret")
  assert.equal(sanitized.mcp.timeout, 15000)
  assert.equal(sanitized.mcp.directSrv.enabled, false)
  assert.equal("disabled" in sanitized.mcp.directSrv, false)
  assert.equal(sanitized.mcp.servers.nestedSrv.disabled, true)
  assert.equal("enabled" in sanitized.mcp.servers.nestedSrv, false)
})

test("compiler protects top-level permissions and agent.<denied>.disabled and accepts V2 batch paths with parentheses", () => {
  const site = syntheticSite()
  const baseManifest = {
    schemaVersion: 1 as const,
    label: "win-box",
    platform: "win32" as const,
    arch: "x64" as const,
    surface: "headless" as const,
    checkoutDir: "C:\\Users\\alice\\repo",
    homeDir: "C:\\Users\\alice",
    binaries: {},
    accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
    packs: { "docs-server": true },
    declinedPacks: [],
    overrides: [],
  }

  for (const blockedPath of ["permissions", "agent.helper.disabled"]) {
    assert.throws(
      () =>
        compileMachineConfig(
          validateMachineManifest(
            {
              ...baseManifest,
              overrides: [{ path: blockedPath, expect: ABSENT, value: true, reason: "test" }],
            },
            site,
          ),
          alwaysOkProbes,
          site,
        ),
      /which the compiler controls/,
      `expected ${blockedPath} override to be blocked`,
    )
  }

  // Safe Windows batch path containing parentheses (e.g. C:\Program Files (x86)\...) compiles cleanly.
  const winBatchSite = syntheticSite({
    packs: createPackRegistry([
      ...site.packs.values(),
      definePack({
        id: "batch-mcp",
        description: "Windows batch MCP.",
        activation: "optional",
        platforms: PLATFORMS,
        surfaces: SURFACES,
        restartClass: "reload",
        validateOptions: (input) => parseOptions(input, {}),
        mcp: () => [
          {
            id: "batchsrv",
            toolPrefix: "batchsrv_",
            startEnabled: false,
            definition: {
              type: "local",
              command: ["C:\\Program Files (x86)\\nodejs\\npx.cmd", "-y", "example-mcp"],
            },
          },
        ],
      }),
    ]),
  })
  const compiled = compileMachineConfig(
    validateMachineManifest({ ...baseManifest, packs: { "batch-mcp": true } }, winBatchSite),
    alwaysOkProbes,
    winBatchSite,
  )
  assert.deepEqual((compiled.config.mcp.batchsrv as Record<string, unknown>).command, [
    "cmd.exe",
    "/d",
    "/v:off",
    "/c",
    "C:\\Program Files (x86)\\nodejs\\npx.cmd",
    "-y",
    "example-mcp",
  ])
})

test("initMachine falls back to opencode.json, fails closed if both exist, and surfaces all section issues without duplication", (t) => {
  const root = makeTempDir(t, "sync-init-dual-")
  const checkoutDir = join(root, "checkout")
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  mkdirSync(checkoutDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  put(join(configDir, "secrets", "example-key"), "secret-value\n")

  const site = syntheticSite()
  const validExisting = {
    experimental: { policies: [{ action: "provider.use", resource: "*", effect: "deny" }, { action: "provider.use", resource: "example", effect: "allow" }] },
    plugin: [],
  }

  // 1. Falls back to opencode.json when opencode.jsonc is absent.
  put(join(configDir, "opencode.json"), JSON.stringify(validExisting))
  const fromJson = initMachine({
    site,
    checkoutDir,
    configDir,
    homeDir,
    platform: process.platform,
    arch: process.arch === "arm64" ? "arm64" : "x64",
    surface: "headless",
    probes: alwaysOkProbes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(fromJson.mode, "from-existing")

  // 2. When both opencode.jsonc and opencode.json exist, fails closed with a clear warning/blocking reason.
  put(join(configDir, "opencode.jsonc"), JSON.stringify(validExisting))
  const bothExist = initMachine({
    site,
    checkoutDir,
    configDir,
    homeDir,
    platform: process.platform,
    arch: process.arch === "arm64" ? "arm64" : "x64",
    surface: "headless",
    probes: alwaysOkProbes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(bothExist.ok, false)
  assert.equal(bothExist.wroteManifest, false)
  assert.ok(bothExist.blockingReasons?.some((r) => r.includes("Both opencode.jsonc and opencode.json exist")))

  // 3. Non-plugin section issues are surfaced up front and not duplicated against parity discrepancies.
  rmSync(join(configDir, "opencode.json"))
  put(
    join(configDir, "opencode.jsonc"),
    JSON.stringify({
      ...validExisting,
      agents: "not-an-object",
    }),
  )
  const badSection = initMachine({
    site,
    checkoutDir,
    configDir,
    homeDir,
    platform: process.platform,
    arch: process.arch === "arm64" ? "arm64" : "x64",
    surface: "headless",
    probes: alwaysOkProbes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(badSection.ok, false)
  const agentIssueMatches = (badSection.blockingReasons ?? []).filter((r) => r.includes("existing agents is not an object"))
  assert.equal(agentIssueMatches.length, 1, `expected exactly 1 deduplicated issue, got: ${JSON.stringify(agentIssueMatches)}`)
})

// ---------------------------------------------------------------------------
// 2. Split-toolkit .toolkit/packages/* path resolution & win32 parity casing
// ---------------------------------------------------------------------------

test("resolveSitePluginPaths parses .toolkit/packages/* to checkout root and parity matches Windows checkouts case-insensitively", () => {
  const site = syntheticSite({
    toolkitDir: (dir) => join(dir, ".toolkit"),
  })
  const splitPaths = resolveSitePluginPaths(site, "/repo/root")
  const parsedSplit = parseSitePluginLocation("file:///repo/root/.toolkit/packages/done", splitPaths)
  assert.deepEqual(parsedSplit, {
    pluginId: "done",
    checkoutDir: "/repo/root",
    layout: "workspace",
  })

  const parsedWinSplit = parseSitePluginLocation("file:///C:/Users/Alice/Repo/.toolkit/packages/done", splitPaths)
  assert.deepEqual(parsedWinSplit, {
    pluginId: "done",
    checkoutDir: "C:\\Users\\Alice\\Repo",
    layout: "workspace",
  })

  // Site-private plugin stays checkout-relative (not prefixed with .toolkit).
  const parsedPrivate = parseSitePluginLocation("file:///repo/root/packages/synthetic-accounts", splitPaths)
  assert.deepEqual(parsedPrivate, {
    pluginId: "accounts",
    checkoutDir: "/repo/root",
    layout: "workspace",
  })

  // Case-insensitive Windows checkout root normalization in compareConfigParity.
  const existing = {
    experimental: { policies: [{ action: "provider.use", resource: "*", effect: "deny" }] },
    plugin: [
      ["file:///C:/Users/Alice/Repo/.toolkit/packages/done", { script: "c:\\users\\alice\\repo\\scripts\\run.ts" }],
    ],
  }
  const compiled = {
    experimental: { policies: [{ action: "provider.use", resource: "*", effect: "deny" }] },
    plugin: [
      ["file:///D:/Work/OtherRepo/.toolkit/packages/done", { script: "D:\\Work\\OtherRepo\\scripts\\run.ts" }],
    ],
  }
  const report = compareConfigParity(existing, compiled, {
    toolkitDir: site.toolkitDir,
    pluginPaths: site.pluginPaths,
  })
  assert.equal(report.parityOk, true, JSON.stringify(report.discrepancies))
})

// ---------------------------------------------------------------------------
// 3. Windows apply.ts fixes: entrypoints, env isolation, generic checkoutFiles, dry-run
// ---------------------------------------------------------------------------

test("inspectModelCheckOutput canonicalizes quoted and Windows plugin entrypoints", () => {
  const site = syntheticSite({ toolkitDir: (dir) => join(dir, ".toolkit") })
  const config = {
    plugin: [
      ["file:///C:/Users/Alice/OpenCode%20V2/.toolkit/packages/done", {}],
      ["file:///C:/Users/Alice/OpenCode%20V2/packages/synthetic-accounts", { provider: "example" }],
    ],
  }
  const stderr = [
    'level=INFO message="loading plugin" entrypoint="file:///c:/users/alice/opencode%20v2/.toolkit/packages/done/index.ts"',
    'level=INFO message="loading plugin" entrypoint="C:\\\\Users\\\\Alice\\\\OpenCode V2\\\\packages\\\\synthetic-accounts\\\\index.ts"',
  ].join("\n")
  const stdout = "example/model\n"
  const inspected = inspectModelCheckOutput(config, stdout, stderr, site, {
    platform: "win32",
    checkoutDir: "C:\\Users\\Alice\\OpenCode V2",
  })
  assert.deepEqual(inspected.problems, [])
  assert.equal(inspected.pluginCount, 2)
  assert.equal(inspected.modelCount, 1)
})

test("modelCheckEnvironment isolates APPDATA/LOCALAPPDATA/TEMP/TMP/TMPDIR, blanks HOMEDRIVE/HOMEPATH on win32, and linkHomePrerequisites uses junctions on win32", (t) => {
  const root = makeTempDir(t, "sync-model-env-")
  const sandboxRoot = join(root, "sandbox")
  const winEnv = modelCheckEnvironment(
    {
      PATH: "C:\\Windows\\System32",
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\alice",
      TEMP: "C:\\Users\\alice\\AppData\\Local\\Temp",
      Tmp: "C:\\Users\\alice\\AppData\\Local\\Temp",
      TMPDIR: "C:\\Users\\alice\\AppData\\Local\\Temp",
      OPENAI_API_KEY: "secret-should-be-stripped",
    },
    sandboxRoot,
    { platform: "win32" },
  )
  assert.equal(winEnv.HOME, join(sandboxRoot, "home"))
  assert.equal(winEnv.USERPROFILE, join(sandboxRoot, "home"))
  assert.equal(winEnv.APPDATA, join(sandboxRoot, "home", "AppData", "Roaming"))
  assert.equal(winEnv.LOCALAPPDATA, join(sandboxRoot, "home", "AppData", "Local"))
  assert.equal(winEnv.HOMEDRIVE, "")
  assert.equal(winEnv.HOMEPATH, "")
  assert.equal(winEnv.TEMP, join(sandboxRoot, "tmp"))
  assert.equal(winEnv.TMP, join(sandboxRoot, "tmp"))
  assert.equal(winEnv.TMPDIR, join(sandboxRoot, "tmp"))
  assert.equal("Tmp" in winEnv, false)
  assert.equal("OPENAI_API_KEY" in winEnv, false)

  const posixEnv = modelCheckEnvironment(
    {
      PATH: "/usr/bin",
      HOMEDRIVE: "C:",
      HOMEPATH: "\\Users\\alice",
      TMPDIR: "/var/folders/host-leak",
    },
    sandboxRoot,
    { platform: "darwin" },
  )
  assert.equal("HOMEDRIVE" in posixEnv, false)
  assert.equal("HOMEPATH" in posixEnv, false)
  assert.equal(posixEnv.TEMP, join(sandboxRoot, "tmp"))
  assert.equal(posixEnv.TMP, join(sandboxRoot, "tmp"))
  assert.equal(posixEnv.TMPDIR, join(sandboxRoot, "tmp"))

  const liveHome = join(root, "live-home")
  const sandboxHome = join(root, "sandbox-home")
  mkdirSync(join(liveHome, ".config", "tool"), { recursive: true })
  put(join(liveHome, ".toolrc"), "x=1\n")
  const recorded: Array<{ source: string; target: string; type: unknown }> = []
  linkHomePrerequisites(
    liveHome,
    sandboxHome,
    [
      { segments: [".config", "tool"], type: "directory" },
      { segments: [".toolrc"], type: "file" },
    ],
    {
      platform: "win32",
      symlink: ((source: string, target: string, type?: string) => {
        recorded.push({ source, target, type })
      }) as typeof import("node:fs").symlinkSync,
    },
  )
  assert.equal(recorded.length, 1, "file links should be skipped on win32 while directory junctions succeed")
  assert.equal(recorded[0]!.type, "junction")
  assert.equal(recorded[0]!.source, resolve(join(liveHome, ".config", "tool")))
})

test("formatLegacyMigrationRollbackCommand emits PowerShell syntax on win32 and POSIX syntax on darwin/linux", () => {
  const ps = formatLegacyMigrationRollbackCommand({
    platform: "win32",
    checkoutDir: "C:\\Users\\alice\\O'Neil\\repo",
    liveConfigPath: "C:\\Users\\alice\\.config\\opencode\\opencode.jsonc",
    priorCommit: "abc123",
    patchApplyScript: "patches:apply",
    configRollbackCommand: "Copy-Item -LiteralPath 'C:\\bak' -Destination 'C:\\live' -Force",
  })
  assert.ok(!ps.includes("&&"))
  assert.ok(ps.includes("git -C 'C:\\Users\\alice\\O''Neil\\repo' checkout 'abc123'; "))
  assert.ok(ps.includes("npm --prefix 'C:\\Users\\alice\\O''Neil\\repo' run patches:apply; "))

  const posixCmd = formatLegacyMigrationRollbackCommand({
    platform: "darwin",
    checkoutDir: "/Users/alice/repo",
    liveConfigPath: "/Users/alice/.config/opencode/opencode.jsonc",
    priorCommit: "abc123",
  })
  assert.ok(posixCmd.includes(" && "))
})

test("generic checkoutFiles requirement fails when missing and succeeds when present, and dryRun handles pending npm/patches cleanly", async (t) => {
  const root = makeTempDir(t, "sync-generic-dryrun-")
  const checkoutDir = join(root, "checkout")
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  const binDir = join(homeDir, ".local", "bin")
  mkdirSync(checkoutDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  put(join(checkoutDir, "rules", "core", "01.md"), "---\nscope: all\n---\n# Core\nRule text.\n")
  put(join(checkoutDir, "scripts", "oc-sync.ts"), "// stub\n")
  put(join(checkoutDir, "scripts", "pdf-text.ts"), "// stub\n")
  put(join(checkoutDir, "package-lock.json"), '{"lockfileVersion":3}\n')
  put(join(configDir, "secrets", "example-key"), "token\n")

  const baseSite = syntheticSite()
  const siteWithCheckoutFile = syntheticSite({
    packs: createPackRegistry([
      ...baseSite.packs.values(),
      definePack({
        id: "env-requiring-pack",
        description: "Needs a checkout-relative file.",
        activation: "optional",
        platforms: PLATFORMS,
        surfaces: SURFACES,
        restartClass: "reload",
        validateOptions: (input) => parseOptions(input, {}),
        requires: { checkoutFiles: [".env.local"] },
      }),
    ]),
    patches: {
      id: "example-patches",
      label: "example",
      applyScript: "example:patch",
      checkScript: "example:check",
      check: () => {
        throw new Error("checkPatches must not be called during dry-run when node_modules is absent")
      },
      apply: () => ({ bundleDigest: "digest", appliedDescriptors: [1] }),
    },
  })

  const manifestData = {
    schemaVersion: 1,
    label: "dry-test",
    platform: process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin",
    arch: process.arch === "arm64" ? "arm64" : "x64",
    surface: "headless",
    checkoutDir,
    homeDir,
    xdg: {
      configDir,
      dataDir: join(homeDir, ".local", "share", "opencode"),
      stateDir: join(homeDir, ".local", "state", "opencode"),
    },
    binaries: {},
    accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
    packs: { "env-requiring-pack": true, "patched-tool": true },
    declinedPacks: [],
    overrides: [],
  }
  put(join(configDir, "machine.json"), JSON.stringify(manifestData, null, 2))

  // Missing .env.local fails cleanly via generic requiredCheckoutFiles mechanism.
  const missingRes = await applyMachine({
    site: siteWithCheckoutFile,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    dryRun: true,
    probes: alwaysOkProbes,
  })
  assert.equal(missingRes.ok, false)
  assert.ok(missingRes.errors.some((e) => e.includes(".env.local") && e.includes("env-requiring-pack")))

  // Once .env.local exists, dry-run with absent node_modules marks patches and model-load-check as planned (no crash, no --skip-model-check needed!).
  put(join(checkoutDir, ".env.local"), "EXAMPLE=1\n")
  let verifyCalled = false
  const dryRes = await applyMachine({
    site: siteWithCheckoutFile,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    dryRun: true,
    probes: alwaysOkProbes,
    deps: {
      probeService: async () => ({ state: "not-running", reason: "test" }),
      verifyModelLoad: () => {
        verifyCalled = true
        return { ok: false, detail: "should not run against absent node_modules" }
      },
    },
  })
  assert.equal(dryRes.ok, true, dryRes.errors.join("; "))
  assert.equal(verifyCalled, false)
  assert.equal(dryRes.steps.find((s) => s.name === "npm-install")?.status, "planned")
  assert.equal(dryRes.steps.find((s) => s.name === "example-patches")?.status, "planned")
  assert.equal(dryRes.steps.find((s) => s.name === "model-load-check")?.status, "planned")
})

test("applyMachine, runDoctor, and uninstallMachine forward options.env to defaultOverrideTarget", async (t) => {
  const root = makeTempDir(t, "sync-env-override-")
  const customXdg = join(root, "custom-xdg-config")
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: customXdg, APPDATA: customXdg }
  const checkoutDir = join(root, "checkout")
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  const binDir = join(homeDir, ".local", "bin")
  mkdirSync(checkoutDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  put(join(checkoutDir, "rules", "core", "01.md"), "---\nscope: all\n---\n# Core\nRule text.\n")
  put(join(checkoutDir, "scripts", "oc-sync.ts"), "// stub\n")
  put(join(checkoutDir, "packages", "context-gauge", "gui", "plugin.toml"), 'id = "context-gauge"\n')
  put(join(configDir, "secrets", "example-key"), "token\n")

  const baseSite = syntheticSite()
  const desktopSite = syntheticSite({
    packs: createPackRegistry([
      ...baseSite.packs.values(),
      definePack({
        id: "gauge-pack",
        description: "Desktop gauge override.",
        activation: "optional",
        platforms: PLATFORMS,
        surfaces: SURFACES,
        restartClass: "desktop",
        validateOptions: (input) => parseOptions(input, {}),
        desktopOverrides: () => ["context-gauge"],
      }),
    ]),
  })
  const hostPlatform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin"
  const hostArch = process.arch === "arm64" ? "arm64" : "x64"
  put(
    join(configDir, "machine.json"),
    JSON.stringify({
      schemaVersion: 1,
      label: "env-test",
      platform: hostPlatform,
      arch: hostArch,
      surface: "desktop",
      checkoutDir,
      homeDir,
      xdg: {
        configDir,
        dataDir: join(homeDir, ".local", "share", "opencode"),
        stateDir: join(homeDir, ".local", "state", "opencode"),
      },
      binaries: {},
      accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
      packs: { "gauge-pack": true },
      declinedPacks: [],
      overrides: [],
    }),
  )

  const seenTargets: string[] = []
  const applied = await applyMachine({
    site: desktopSite,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    skipModelCheck: true,
    env,
    probes: alwaysOkProbes,
    deps: {
      diffDesktopOverride: (_src, target) => {
        seenTargets.push(target)
        return { installed: true, hasMarker: true, missing: [], changed: [], extra: [] }
      },
      probeService: async () => ({ state: "not-running", reason: "test" }),
    },
  })
  assert.equal(applied.ok, true, applied.errors.join("; "))
  assert.ok(seenTargets.length > 0)

  const doctorTargets: string[] = []
  await runDoctor({
    site: desktopSite,
    checkoutDir,
    configDir,
    binDir,
    env,
    probes: alwaysOkProbes,
    deps: {
      diffDesktopOverride: (_src, target) => {
        doctorTargets.push(target)
        return { installed: true, hasMarker: true, missing: [], changed: [], extra: [] }
      },
      probeService: async () => ({ state: "not-running", reason: "test" }),
    },
  })
  assert.deepEqual(doctorTargets, seenTargets)

  const uninstallRes = uninstallMachine({
    site: desktopSite,
    checkoutDir,
    configDir,
    homeDir,
    binDir,
    dryRun: true,
    env,
  })
  assert.equal(uninstallRes.ok, true, uninstallRes.errors.join("; "))
})

// ---------------------------------------------------------------------------
// 4. Systemic Windows path helpers, skills, schedule, cli-shims, check, probes
// ---------------------------------------------------------------------------

test("state.ts sameHostPath, hostPathKey, isInsideOrEqual, and renameWithRetrySync handle Windows semantics", () => {
  assert.equal(sameHostPath("C:\\Users\\Alice\\Repo", "c:/users/alice/repo/", "win32"), true)
  assert.equal(hostPathKey("C:\\Users\\Alice\\File.JSON", "win32"), "c:\\users\\alice\\file.json")
  assert.equal(isInsideOrEqual("/parent", "/parent/..dotdot-child", "linux"), true)
  assert.equal(isInsideOrEqual("/parent", "/parent/..", "linux"), false)
  assert.equal(isInsideOrEqual("C:\\Parent", "c:\\parent\\..child", "win32"), true)
  assert.equal(isInsideOrEqual("C:\\Parent", "C:\\Other", "win32"), false)

  let attempts = 0
  renameWithRetrySync("a", "b", {
    platform: "win32",
    maxAttempts: 4,
    baseDelayMs: 1,
    rename: () => {
      attempts += 1
      if (attempts < 3) {
        const err = new Error("busy") as NodeJS.ErrnoException
        err.code = attempts === 1 ? "EPERM" : "EBUSY"
        throw err
      }
    },
  })
  assert.equal(attempts, 3)
})

test("skills.ts normalizes CRLF in UTF-8 text files and cleans up read-only managed copies", (t) => {
  const root = makeTempDir(t, "sync-skills-win-")
  const lfDir = join(root, "lf")
  const crlfDir = join(root, "crlf")
  put(join(lfDir, "SKILL.md"), "# Skill\nLine 2\n")
  put(join(crlfDir, "SKILL.md"), "# Skill\r\nLine 2\r\n")
  // Binary file with NUL byte must NOT have CRLF altered.
  const binBuf = Buffer.from([0x00, 0x0d, 0x0a, 0xff])
  writeFileSync(join(lfDir, "data.bin"), binBuf)
  writeFileSync(join(crlfDir, "data.bin"), binBuf)
  assert.equal(hashDirectory(lfDir), hashDirectory(crlfDir))

  // Verify uninstallSkills removes a managed copy containing a read-only file.
  const checkoutDir = join(root, "checkout")
  const configDir = join(root, "config")
  const sourceSkill = join(checkoutDir, "skills", "demo")
  put(join(sourceSkill, "SKILL.md"), "# Demo\n")
  put(join(sourceSkill, "readonly.txt"), "immutable\n")
  const destSkill = join(configDir, "skills", "demo")
  put(join(destSkill, "SKILL.md"), "# Demo\n")
  const roFile = put(join(destSkill, "readonly.txt"), "immutable\n")
  const contentSha256 = hashDirectory(sourceSkill)
  put(
    join(destSkill, ".opencode-skill-managed.json"),
    JSON.stringify({ managedBy: "oc-sync", skill: "demo", sourceDir: sourceSkill, contentSha256 }),
  )
  chmodSync(roFile, 0o444)
  const uninstalled = uninstallSkills({ checkoutDir, configDir, skills: ["demo"] })
  assert.equal(uninstalled.ok, true)
  assert.equal(uninstalled.skills[0]?.status, "removed")
})

test("schedule.ts uses non-admin TimeTrigger + RegistrationTrigger and locale-independent Windows absent detection", () => {
  const winFiles = renderScheduleFiles({
    platform: "win32",
    checkoutDir: "C:\\Users\\alice\\repo",
    configDir: "C:\\Users\\alice\\.config\\opencode",
    homeDir: "C:\\Users\\alice",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
    intervalMinutes: 30,
  })
  const xml = winFiles[0]!.content
  assert.ok(!xml.includes("<LogonTrigger>"))
  assert.ok(xml.includes("<TimeTrigger>"))
  assert.ok(xml.includes("<RegistrationTrigger>"))
  assert.ok(xml.includes("<Interval>PT30M</Interval>"))

  // Non-English localized stderr from schtasks /Delete succeeds when /Query /FO CSV /NH proves task is absent.
  const germanAbsent = unregisterScheduledCheck({
    platform: "win32",
    env: {},
    deps: {
      runCommand: (_cmd, args) => {
        if (args.includes("/Delete")) {
          return { exitCode: 1, stdout: "", stderr: "FEHLER: Das System kann die angegebene Datei nicht finden." }
        }
        return { exitCode: 0, stdout: '"\\SomeOtherTask","N/A","Ready"\r\n', stderr: "" }
      },
    },
  })
  assert.equal(germanAbsent.ok, true)

  // If /Query /FO CSV /NH still lists the task, non-English error fails closed (e.g. localized Access Denied).
  const germanAccessDenied = unregisterScheduledCheck({
    platform: "win32",
    env: {},
    deps: {
      runCommand: (_cmd, args) => {
        if (args.includes("/Delete")) {
          return { exitCode: 1, stdout: "", stderr: "FEHLER: Zugriff verweigert." }
        }
        return { exitCode: 0, stdout: '"\\OpenCode-oc-sync-check","N/A","Ready"\r\n', stderr: "" }
      },
    },
  })
  assert.equal(germanAccessDenied.ok, false)
})

test("cli-shims PATH hint reads User PATH, check.ts avoids WinRT in pwsh and uses registered AUMID + case-insensitive win32 env", () => {
  const pathCheck = isBinDirOnPath("C:\\Users\\alice\\.local\\bin", {
    platform: "win32",
    env: { Path: "C:\\Windows\\System32" },
  })
  assert.equal(pathCheck.onPath, false)
  assert.ok(pathCheck.hint?.includes("[Environment]::GetEnvironmentVariable('Path', 'User')"))
  assert.ok(!pathCheck.hint?.includes("$env:Path"))

  const built = buildOsNotificationCommand("win32", "Title", "Body", {})
  assert.ok("spec" in built)
  assert.equal(built.spec.command, "powershell.exe")
  assert.ok(built.spec.args.join(" ").includes("{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"))
  const pwshFallback = built.fallbackSpecs?.find((s) => s.command === "pwsh")
  assert.ok(pwshFallback !== undefined)
  assert.ok(!pwshFallback!.args.join(" ").includes("ContentType = WindowsRuntime"))

  // Case-insensitive win32 env checks skip notifications for lowercase ci / sessionname / ssh_connection.
  assert.ok("skipReason" in buildOsNotificationCommand("win32", "T", "B", { ci: "TRUE" }))
  assert.ok("skipReason" in buildOsNotificationCommand("win32", "T", "B", { sessionname: "Services" }))
  assert.ok("skipReason" in buildOsNotificationCommand("win32", "T", "B", { ssh_connection: "1.2.3.4 22" }))
})

test("probes.ts enforces launchable Windows extensions and resolveNativeOpencodeBinary probes V2_TEST_APP_PATH directory", (t) => {
  const root = makeTempDir(t, "sync-probes-win-")
  put(join(root, "tool.js"), "console.log(1)\n")
  put(join(root, "tool.vbs"), "WScript.Echo 1\n")
  const exePath = put(join(root, "tool.exe"), "MZ")
  assert.equal(isExecutableFile(join(root, "tool.js"), "win32"), false)
  assert.equal(isExecutableFile(join(root, "tool.vbs"), "win32"), false)
  assert.equal(isExecutableFile(exePath, "win32"), true)
  assert.equal(
    resolveOnPath("tool", { platform: "win32", env: { PATHEXT: ".JS;.VBS;.EXE" }, pathDirs: [root] }),
    process.platform === "win32" ? exePath : undefined,
  )

  // V2_TEST_APP_PATH pointing to a directory probes opencode-cli.exe inside it on win32.
  const appDir = join(root, "desktop-app")
  const cliExe = put(join(appDir, "opencode-cli.exe"), "MZ-native-cli")
  const resolved = resolveNativeOpencodeBinary(root, {
    platform: "win32",
    env: { V2_TEST_APP_PATH: appDir },
  })
  assert.equal(resolved.ok, true)
  if (resolved.ok) assert.equal(resolved.path, cliExe)

  // On macOS and Linux, an explicit V2_TEST_APP_PATH that is missing or invalid fails closed
  // instead of falling through to PATH.
  const pathDir = join(root, "path-bin")
  const pathCli = put(join(pathDir, "opencode-cli"), "#!/bin/sh\necho opencode 2.5.0\n")
  if (process.platform !== "win32") {
    chmodSync(pathCli, 0o755)
    for (const platform of ["darwin", "linux"] as const) {
      const missingApp = resolveNativeOpencodeBinary(root, {
        platform,
        env: { V2_TEST_APP_PATH: join(root, "missing-app"), PATH: pathDir },
      })
      assert.equal(missingApp.ok, false, `expected explicit missing V2_TEST_APP_PATH to fail closed on ${platform}`)
      if (!missingApp.ok) assert.match(missingApp.reason, /V2_TEST_APP_PATH/)
    }
    const darwinApp = join(root, "TestOpenCode.app")
    const darwinCli = put(join(darwinApp, "Contents", "Resources", "opencode-cli"), "#!/bin/sh\necho 2.5.0\n")
    chmodSync(darwinCli, 0o755)
    const darwinFound = resolveNativeOpencodeBinary(root, {
      platform: "darwin",
      env: { V2_TEST_APP_PATH: darwinApp, PATH: pathDir },
    })
    assert.equal(darwinFound.ok, true)
    if (darwinFound.ok) assert.equal(darwinFound.path, darwinCli)

    const linuxDir = join(root, "linux-app")
    const linuxCli = put(join(linuxDir, "opencode-cli"), "#!/bin/sh\necho 2.5.0\n")
    chmodSync(linuxCli, 0o755)
    const linuxFound = resolveNativeOpencodeBinary(root, {
      platform: "linux",
      env: { V2_TEST_APP_PATH: linuxDir, PATH: pathDir },
    })
    assert.equal(linuxFound.ok, true)
    if (linuxFound.ok) assert.equal(linuxFound.path, linuxCli)
  }
})

test("dryRun with npmChanged still fails closed when native OpenCode binary is missing, and defers once binary resolves", async (t) => {
  const root = makeTempDir(t, "sync-dryrun-bin-")
  const checkoutDir = join(root, "checkout")
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  const binDir = join(homeDir, ".local", "bin")
  mkdirSync(checkoutDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  put(join(checkoutDir, "rules", "core", "01.md"), "---\nscope: all\n---\n# Core\nRule text.\n")
  put(join(checkoutDir, "scripts", "oc-sync.ts"), "// stub\n")
  put(join(checkoutDir, "scripts", "pdf-text.ts"), "// stub\n")
  put(join(checkoutDir, "package-lock.json"), '{"lockfileVersion":3}\n')
  put(join(configDir, "secrets", "example-key"), "token\n")

  const site = syntheticSite()
  const hostPlatform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin"
  const hostArch = process.arch === "arm64" ? "arm64" : "x64"
  put(
    join(configDir, "machine.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        label: "dry-bin-test",
        platform: hostPlatform,
        arch: hostArch,
        surface: "headless",
        checkoutDir,
        homeDir,
        xdg: {
          configDir,
          dataDir: join(homeDir, ".local", "share", "opencode"),
          stateDir: join(homeDir, ".local", "state", "opencode"),
        },
        binaries: {},
        accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
        packs: {},
        declinedPacks: [],
        overrides: [],
      },
      null,
      2,
    ),
  )

  // Missing native binary must fail closed during dry-run even though node_modules is absent (npmChanged = true).
  const missingBinRes = await applyMachine({
    site,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    dryRun: true,
    probes: alwaysOkProbes,
    env: {
      ...process.env,
      V2_TEST_BINARY_PATH: join(root, "nonexistent-opencode"),
    },
    deps: {
      probeService: async () => ({ state: "not-running", reason: "test" }),
    },
  })
  assert.equal(missingBinRes.ok, false)
  assert.equal(missingBinRes.steps.find((s) => s.name === "npm-install")?.status, "planned")
  assert.equal(missingBinRes.steps.find((s) => s.name === "model-load-check")?.status, "failed")
  assert.ok(missingBinRes.errors.some((e) => e.includes("nonexistent-opencode")))

  // Once a valid native binary resolves, dry-run defers `opencode models` execution while npm install is planned.
  const dummyBin = put(
    join(root, process.platform === "win32" ? "opencode-cli.exe" : "opencode-cli"),
    process.platform === "win32" ? "MZ-fake-native" : "#!/bin/sh\nexit 99\n",
  )
  if (process.platform !== "win32") chmodSync(dummyBin, 0o755)
  const validBinRes = await applyMachine({
    site,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    dryRun: true,
    probes: alwaysOkProbes,
    env: {
      ...process.env,
      V2_TEST_BINARY_PATH: dummyBin,
    },
    deps: {
      probeService: async () => ({ state: "not-running", reason: "test" }),
    },
  })
  assert.equal(validBinRes.ok, true, validBinRes.errors.join("; "))
  assert.equal(validBinRes.steps.find((s) => s.name === "npm-install")?.status, "planned")
  assert.equal(validBinRes.steps.find((s) => s.name === "model-load-check")?.status, "planned")
})

test("init --from-existing on opencode.json -> apply retires legacy opencode.json with private backup and stays idempotent", async (t) => {
  const root = makeTempDir(t, "sync-legacy-json-")
  const checkoutDir = join(root, "checkout")
  const homeDir = join(root, "home")
  const configDir = join(homeDir, ".config", "opencode")
  const binDir = join(homeDir, ".local", "bin")
  mkdirSync(checkoutDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  put(join(checkoutDir, "rules", "core", "01.md"), "---\nscope: all\n---\n# Core\nRule text.\n")
  put(join(checkoutDir, "scripts", "oc-sync.ts"), "// stub\n")
  put(join(checkoutDir, "scripts", "pdf-text.ts"), "// stub\n")
  put(join(configDir, "secrets", "example-key"), "secret-value\n")

  const site = syntheticSite()
  const hostPlatform = process.platform === "win32" ? "win32" : process.platform === "linux" ? "linux" : "darwin"
  const hostArch = process.arch === "arm64" ? "arm64" : "x64"

  // Seed a legacy opencode.json matching what syntheticSite compiles so init --from-existing succeeds cleanly.
  const baseManifest = validateMachineManifest(
    {
      schemaVersion: 1,
      label: "legacy-json-host",
      platform: hostPlatform,
      arch: hostArch,
      surface: "headless",
      checkoutDir,
      homeDir,
      xdg: {
        configDir,
        dataDir: join(homeDir, ".local", "share", "opencode"),
        stateDir: join(homeDir, ".local", "state", "opencode"),
      },
      binaries: {},
      accounts: { provider: "example", secretFile: "secrets/example-key", verified: true },
      packs: {},
      declinedPacks: [],
      overrides: [],
    },
    site,
  )
  const expectedLegacyText = `${JSON.stringify(compileMachineConfig(baseManifest, alwaysOkProbes, site).config, null, 2)}\n`
  const legacyJsonPath = put(join(configDir, "opencode.json"), expectedLegacyText)
  const liveJsoncPath = join(configDir, "opencode.jsonc")

  // 1. init --from-existing imports opencode.json and writes machine.json.
  const initRes = initMachine({
    site,
    checkoutDir,
    configDir,
    homeDir,
    dataDir: join(homeDir, ".local", "share", "opencode"),
    stateDir: join(homeDir, ".local", "state", "opencode"),
    platform: hostPlatform,
    arch: hostArch,
    surface: "headless",
    probes: alwaysOkProbes,
    fromExisting: true,
    dryRun: false,
  })
  assert.equal(initRes.ok, true, initRes.blockingReasons?.join("; "))
  assert.equal(initRes.wroteManifest, true)
  assert.equal(existsSync(legacyJsonPath), true)
  assert.equal(existsSync(liveJsoncPath), false)

  // 2. apply --dry-run plans backing up and retiring opencode.json without modifying disk.
  const dryRes = await applyMachine({
    site,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    dryRun: true,
    skipModelCheck: true,
    probes: alwaysOkProbes,
    deps: { probeService: async () => ({ state: "not-running", reason: "test" }) },
  })
  assert.equal(dryRes.ok, true, dryRes.errors.join("; "))
  assert.equal(dryRes.steps.find((s) => s.name === "pre-cutover-backup")?.status, "planned")
  assert.equal(dryRes.steps.find((s) => s.name === "opencode-config")?.status, "planned")
  assert.ok(dryRes.backups.some((b) => b.original === legacyJsonPath))
  assert.ok(dryRes.guidance.some((g) => g.includes("opencode.json") && g.includes("Rollback:")))
  assert.equal(existsSync(legacyJsonPath), true)
  assert.equal(existsSync(liveJsoncPath), false)

  // 3. Real apply writes opencode.jsonc, backs up opencode.json privately, and removes opencode.json.
  const applyRes = await applyMachine({
    site,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    skipModelCheck: true,
    probes: alwaysOkProbes,
    deps: { probeService: async () => ({ state: "not-running", reason: "test" }) },
  })
  assert.equal(applyRes.ok, true, applyRes.errors.join("; "))
  assert.equal(existsSync(liveJsoncPath), true)
  assert.equal(existsSync(legacyJsonPath), false)
  const legacyBackup = applyRes.backups.find((b) => b.original === legacyJsonPath)
  assert.ok(legacyBackup !== undefined, "expected private backup record for retired opencode.json")
  assert.equal(existsSync(legacyBackup.backup), true)
  assert.equal(readFileSync(legacyBackup.backup, "utf8"), expectedLegacyText)
  assert.ok(applyRes.guidance.some((g) => g.includes(legacyBackup.rollbackCommand)))
  const removeIdx = Math.max(
    legacyBackup.rollbackCommand.indexOf("rm -f"),
    legacyBackup.rollbackCommand.indexOf("Remove-Item"),
  )
  const restoreIdx = Math.max(
    legacyBackup.rollbackCommand.indexOf("cp "),
    legacyBackup.rollbackCommand.indexOf("Copy-Item"),
    legacyBackup.rollbackCommand.indexOf("ln "),
  )
  assert.ok(
    legacyBackup.rollbackCommand.includes(liveJsoncPath) && removeIdx > restoreIdx && restoreIdx >= 0,
    `expected rollback command to restore opencode.json before removing generated opencode.jsonc: ${legacyBackup.rollbackCommand}`,
  )

  // 4. Re-running apply is idempotent and preserves the backup.
  const secondRes = await applyMachine({
    site,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    skipModelCheck: true,
    probes: alwaysOkProbes,
    deps: { probeService: async () => ({ state: "not-running", reason: "test" }) },
  })
  assert.equal(secondRes.ok, true, secondRes.errors.join("; "))
  assert.equal(secondRes.steps.find((s) => s.name === "opencode-config")?.status, "ok")
  assert.equal(secondRes.steps.find((s) => s.name === "pre-cutover-backup")?.status, "ok")
  assert.equal(secondRes.backups.length, 0)
  assert.equal(existsSync(legacyBackup.backup), true)
  assert.equal(existsSync(liveJsoncPath), true)
  assert.equal(existsSync(legacyJsonPath), false)

  // 5. Subsequent init --from-existing sees only opencode.jsonc and does not fail on dual configs.
  const reInit = initMachine({
    site,
    checkoutDir,
    configDir,
    homeDir,
    dataDir: join(homeDir, ".local", "share", "opencode"),
    stateDir: join(homeDir, ".local", "state", "opencode"),
    platform: hostPlatform,
    arch: hostArch,
    surface: "headless",
    probes: alwaysOkProbes,
    fromExisting: true,
    dryRun: true,
  })
  assert.equal(reInit.ok, true, reInit.blockingReasons?.join("; "))

  // 6. Legacy opencode.json symlink into secrets/ must fail closed (both dry-run and real apply).
  if (process.platform !== "win32") {
    symlinkSync(join(configDir, "secrets", "example-key"), legacyJsonPath)
    for (const dryRun of [true, false]) {
      const symlinkRes = await applyMachine({
        site,
        checkoutDir,
        configDir,
        hostHomeDir: homeDir,
        binDir,
        noGit: true,
        dryRun,
        skipModelCheck: true,
        probes: alwaysOkProbes,
        deps: { probeService: async () => ({ state: "not-running", reason: "test" }) },
      })
      assert.equal(symlinkRes.ok, false)
      assert.ok(symlinkRes.errors.some((e) => e.includes("secrets directory")))
      assert.ok(lstatSync(legacyJsonPath).isSymbolicLink())
    }
    rmSync(legacyJsonPath, { force: true })
  }

  // 7. Concurrent edit or symlink replacement of opencode.json between backup and retirement must fail closed and preserve changes.
  rmSync(liveJsoncPath, { force: true })
  writeFileSync(legacyJsonPath, expectedLegacyText, "utf8")
  const editedText = `${expectedLegacyText}\n// concurrent user edit\n`
  const concurrentEditRes = await applyMachine({
    site,
    checkoutDir,
    configDir,
    hostHomeDir: homeDir,
    binDir,
    noGit: true,
    skipModelCheck: true,
    probes: alwaysOkProbes,
    deps: {
      probeService: async () => ({ state: "not-running", reason: "test" }),
      installShims: () => {
        writeFileSync(legacyJsonPath, editedText, "utf8")
        return { ok: true, binDir, nodeExecutable: process.execPath, shims: [] }
      },
    },
  })
  assert.equal(concurrentEditRes.ok, false)
  assert.ok(concurrentEditRes.errors.some((e) => e.includes("file contents changed during apply")))
  assert.equal(concurrentEditRes.guidance.some((g) => g.includes("backed up and retired")), false)
  assert.equal(readFileSync(legacyJsonPath, "utf8"), editedText)
  assert.equal(existsSync(liveJsoncPath), false)

  if (process.platform !== "win32") {
    const outsideTarget = join(root, "outside-target.txt")
    writeFileSync(outsideTarget, "preserve me", { mode: 0o644 })
    writeFileSync(legacyJsonPath, expectedLegacyText, "utf8")
    const concurrentLinkRes = await applyMachine({
      site,
      checkoutDir,
      configDir,
      hostHomeDir: homeDir,
      binDir,
      noGit: true,
      skipModelCheck: true,
      probes: alwaysOkProbes,
      deps: {
        probeService: async () => ({ state: "not-running", reason: "test" }),
        installShims: () => {
          rmSync(legacyJsonPath, { force: true })
          symlinkSync(outsideTarget, legacyJsonPath)
          return { ok: true, binDir, nodeExecutable: process.execPath, shims: [] }
        },
      },
    })
    assert.equal(concurrentLinkRes.ok, false)
    assert.ok(concurrentLinkRes.errors.some((e) => e.includes("entry type changed during apply")))
    assert.ok(lstatSync(legacyJsonPath).isSymbolicLink())
    assert.equal(lstatSync(outsideTarget).mode & 0o777, 0o644)
    assert.equal(existsSync(liveJsoncPath), false)
  }
})
