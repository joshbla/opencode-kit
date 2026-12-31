#!/usr/bin/env node
// Node built-ins-only bootstrap entrypoint for oc-sync.
// Verifies workspace symlinks before dynamically importing `@opencode-kit/sync/cli`.
// On mutating `apply`, automatically repairs missing/stale/wrong-target workspace links
// with in-place `npm install --ignore-scripts` and hands off to `@opencode-kit/sync/cli`
// so dependency patches and service activation are never skipped. Read-only commands never
// mutate `node_modules`.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export type BootstrapLinkIssueStatus = "missing" | "dangling" | "wrong-target"

export type BootstrapLinkIssue = {
  readonly name: string
  readonly linkPath: string
  readonly expectedDir: string
  readonly status: BootstrapLinkIssueStatus
  readonly actualTarget?: string
  readonly detail: string
}

export type BootstrapLinksCheck = {
  readonly ok: boolean
  readonly configuredWorkspaces: boolean
  readonly expectedCount: number
  readonly issues: readonly BootstrapLinkIssue[]
}

export type BootstrapIo = {
  readonly stdout: (text: string) => void
  readonly stderr: (text: string) => void
}

export type BootstrapNpmOutcome = {
  readonly ok: boolean
  readonly detail: string
}

export type OcSyncCliModule = {
  readonly runOcSyncCli: (
    argv: readonly string[],
    io?: BootstrapIo,
    defaults?: {
      readonly checkoutDir?: string
      readonly homeDir?: string
      readonly configDir?: string
      readonly env?: NodeJS.ProcessEnv
      readonly bootstrapNpmInstalled?: boolean
      readonly bootstrapLockfileHash?: string | null
      readonly site?: unknown
    },
  ) => Promise<0 | 1 | 2>
}

export type OcSyncSiteModule = { readonly site: unknown }

export type BootstrapOptions = {
  readonly checkoutDir?: string
  readonly io?: BootstrapIo
  readonly env?: NodeJS.ProcessEnv
  readonly execArgv?: readonly string[]
  readonly runNpmInstall?: (checkoutDir: string) => BootstrapNpmOutcome | Promise<BootstrapNpmOutcome>
  readonly loadCli?: () => Promise<OcSyncCliModule>
  readonly loadSite?: () => Promise<OcSyncSiteModule>
}

const SCRIPT_CHECKOUT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const PRESERVE_SYMLINKS_RE = /(?:^|\s)--preserve-symlinks(?:-main)?(?=$|\s|=)/
const FLAGS_TAKING_VALUE = new Set([
  "--checkout-dir",
  "--config-dir",
  "--home-dir",
  "--bin-dir",
  "--preset",
  "--label",
  "--surface",
  "--to",
  "--fleet-file",
  "--concurrency",
  "--interval",
  "--against",
])

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function sameCanonicalPath(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

function hashFileIfExists(filePath: string): string | null {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (st === undefined || st.isSymbolicLink() || !st.isFile()) return null
  return createHash("sha256").update(readFileSync(filePath)).digest("hex")
}

function resolveCanonical(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return resolve(targetPath)
  }
}

export function verifyBootstrapWorkspaceLinks(checkoutDir: string): BootstrapLinksCheck {
  const rootDir = resolve(checkoutDir)
  const rootPkg = readJsonObject(join(rootDir, "package.json"))
  if (rootPkg === null) {
    return { ok: true, configuredWorkspaces: false, expectedCount: 0, issues: [] }
  }
  const rawWorkspaces = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : rootPkg.workspaces !== null &&
        typeof rootPkg.workspaces === "object" &&
        Array.isArray((rootPkg.workspaces as Record<string, unknown>).packages)
      ? ((rootPkg.workspaces as Record<string, unknown>).packages as unknown[])
      : null
  if (rawWorkspaces === null) {
    return { ok: true, configuredWorkspaces: false, expectedCount: 0, issues: [] }
  }

  const patterns = rawWorkspaces.filter((item): item is string => typeof item === "string" && item.trim() !== "")
  if (patterns.length === 0) {
    return { ok: true, configuredWorkspaces: false, expectedCount: 0, issues: [] }
  }

  const seenNames = new Set<string>()
  const expected: Array<{ readonly name: string; readonly dir: string }> = []

  const addCandidateDir = (candidateDir: string): void => {
    const pkgPath = join(candidateDir, "package.json")
    const pkgStat = lstatSync(pkgPath, { throwIfNoEntry: false })
    if (pkgStat === undefined || pkgStat.isSymbolicLink() || !pkgStat.isFile()) return
    const pkg = readJsonObject(pkgPath)
    if (pkg === null || typeof pkg.name !== "string" || pkg.name.trim() === "") return
    const name = pkg.name.trim()
    if (seenNames.has(name)) return
    seenNames.add(name)
    expected.push({ name, dir: resolve(candidateDir) })
  }

  for (const rawPattern of patterns) {
    const normalized = rawPattern.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
    if (normalized === "" || normalized.startsWith("!")) continue
    if (normalized.endsWith("/*")) {
      const parentRel = normalized.slice(0, -2)
      const parentDir = resolve(rootDir, ...parentRel.split("/").filter(Boolean))
      const parentStat = lstatSync(parentDir, { throwIfNoEntry: false })
      if (parentStat === undefined || !parentStat.isDirectory()) continue
      for (const child of readdirSync(parentDir).sort()) {
        if (child.startsWith(".")) continue
        const childDir = join(parentDir, child)
        const childStat = lstatSync(childDir, { throwIfNoEntry: false })
        if (childStat === undefined || childStat.isSymbolicLink() || !childStat.isDirectory()) continue
        addCandidateDir(childDir)
      }
    } else {
      const targetDir = resolve(rootDir, ...normalized.split("/").filter(Boolean))
      const targetStat = lstatSync(targetDir, { throwIfNoEntry: false })
      if (targetStat === undefined || targetStat.isSymbolicLink() || !targetStat.isDirectory()) continue
      addCandidateDir(targetDir)
    }
  }

  expected.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))

  const issues: BootstrapLinkIssue[] = []
  for (const pkg of expected) {
    const linkPath = join(rootDir, "node_modules", ...pkg.name.split("/"))
    const st = lstatSync(linkPath, { throwIfNoEntry: false })
    if (st === undefined) {
      issues.push({
        name: pkg.name,
        linkPath,
        expectedDir: pkg.dir,
        status: "missing",
        detail: `Missing workspace link ${linkPath} (expected -> ${pkg.dir}).`,
      })
      continue
    }

    let realLink: string
    try {
      realLink = realpathSync(linkPath)
    } catch {
      issues.push({
        name: pkg.name,
        linkPath,
        expectedDir: pkg.dir,
        status: "dangling",
        detail: `Dangling workspace link ${linkPath} (expected -> ${pkg.dir}).`,
      })
      continue
    }

    const realExpected = resolveCanonical(pkg.dir)
    if (!sameCanonicalPath(realLink, realExpected)) {
      issues.push({
        name: pkg.name,
        linkPath,
        expectedDir: realExpected,
        status: "wrong-target",
        actualTarget: realLink,
        detail: `Workspace link ${linkPath} resolves to ${realLink} instead of ${realExpected}.`,
      })
    }
  }

  return {
    ok: issues.length === 0,
    configuredWorkspaces: true,
    expectedCount: expected.length,
    issues,
  }
}

export type ParsedBootstrapIntent = {
  readonly subcommand: string | null
  readonly dryRun: boolean
  readonly help: boolean
  readonly json: boolean
  readonly checkoutDirArg: string | null
  readonly malformedFlag: string | null
  readonly mutatingApply: boolean
}

export function inspectBootstrapArgs(argv: readonly string[]): ParsedBootstrapIntent {
  let subcommand: string | null = null
  let dryRun = false
  let help = false
  let json = false
  let checkoutDirArg: string | null = null
  let malformedFlag: string | null = null

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--") break
    if (arg === "-h" || arg === "--help") {
      help = true
      continue
    }
    if (arg === "--dry-run") {
      dryRun = true
      continue
    }
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--checkout-dir") {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        checkoutDirArg = next
        i += 1
      } else if (malformedFlag === null) {
        malformedFlag = arg
      }
      continue
    }
    if (arg.startsWith("--checkout-dir=")) {
      const value = arg.slice("--checkout-dir=".length)
      if (value.length > 0) checkoutDirArg = value
      else if (malformedFlag === null) malformedFlag = "--checkout-dir"
      continue
    }
    if (arg === "--from-existing") {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        i += 1
      }
      continue
    }
    if (FLAGS_TAKING_VALUE.has(arg)) {
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("-")) {
        i += 1
      } else if (malformedFlag === null) {
        malformedFlag = arg
      }
      continue
    }
    if (arg.startsWith("-")) continue
    if (subcommand === null) {
      subcommand = arg
    }
  }

  const mutatingApply = subcommand === "apply" && !dryRun && !help && malformedFlag === null
  return { subcommand, dryRun, help, json, checkoutDirArg, malformedFlag, mutatingApply }
}

function defaultRunNpmInstall(checkoutDir: string): BootstrapNpmOutcome {
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm"
  const result = spawnSync(npmBin, ["install", "--ignore-scripts"], {
    cwd: checkoutDir,
    encoding: "utf8",
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  })
  if (result.error !== undefined) {
    return {
      ok: false,
      detail: `npm install --ignore-scripts failed to start: ${result.error.message}`,
    }
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim().split(/\r?\n/).find((line) => line.trim().length > 0)
    const stdout = (result.stdout ?? "").trim().split(/\r?\n/).find((line) => line.trim().length > 0)
    const snippet = stderr ?? stdout ?? `exit code ${result.status ?? 1}`
    return {
      ok: false,
      detail: `npm install --ignore-scripts failed (${snippet}).`,
    }
  }
  return { ok: true, detail: "Ran in-place npm install --ignore-scripts." }
}

function defaultLoadCli(): Promise<OcSyncCliModule> {
  return import(
    /* workspace-dynamic: load @opencode-kit/sync/cli after verifying workspace links */ "@opencode-kit/sync/cli"
  ) as Promise<OcSyncCliModule>
}

function defaultLoadSite(): Promise<OcSyncSiteModule> {
  return import("@opencode-kit/sync/site").then(({ genericSite }) => ({ site: genericSite }))
}

function hasPreserveSymlinks(execArgv: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (execArgv.some((arg) => arg === "--preserve-symlinks" || arg === "--preserve-symlinks-main")) {
    return true
  }
  const nodeOptions = env.NODE_OPTIONS
  return typeof nodeOptions === "string" && PRESERVE_SYMLINKS_RE.test(nodeOptions)
}

function summarizeIssues(issues: readonly BootstrapLinkIssue[]): string {
  const sample = issues
    .slice(0, 4)
    .map((issue) => `${issue.name} (${issue.status})`)
    .join(", ")
  const more = issues.length > 4 ? ` (+${issues.length - 4} more)` : ""
  return `${sample}${more}`
}

function emitBootstrapError(
  io: BootstrapIo,
  intent: ParsedBootstrapIntent,
  message: string,
  extra: Record<string, unknown> = {},
): 1 {
  if (intent.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: false,
          exitCode: 1,
          dryRun: intent.dryRun,
          activation: "none",
          pendingRestart: null,
          backups: [],
          steps: [{ name: "workspace-bootstrap", status: "failed", detail: message }],
          errors: [message],
          guidance: [],
          newOptionalPacks: [],
          state: null,
          error: message,
          ...extra,
        },
        null,
        2,
      )}\n`,
    )
  } else {
    io.stderr(`${message}\n`)
  }
  return 1
}

export async function runOcSyncBootstrap(
  argv: readonly string[],
  options: BootstrapOptions = {},
): Promise<0 | 1 | 2> {
  const scriptCheckoutDir = resolve(options.checkoutDir ?? SCRIPT_CHECKOUT_DIR)
  const io: BootstrapIo = options.io ?? {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  }
  const env = options.env ?? process.env
  const execArgv = options.execArgv ?? process.execArgv
  const runNpmInstall = options.runNpmInstall ?? defaultRunNpmInstall
  const loadCli = options.loadCli ?? defaultLoadCli
  const loadSite = options.loadSite ?? defaultLoadSite

  const intent = inspectBootstrapArgs(argv)
  const targetCheckoutDir = intent.checkoutDirArg !== null ? resolve(intent.checkoutDirArg) : scriptCheckoutDir
  const targetsScriptCheckout = sameCanonicalPath(
    resolveCanonical(targetCheckoutDir),
    resolveCanonical(scriptCheckoutDir),
  )
  const linksBefore = verifyBootstrapWorkspaceLinks(scriptCheckoutDir)

  let didBootstrapNpm = false
  let bootstrapLockfileHash: string | null | undefined

  if (linksBefore.configuredWorkspaces && !linksBefore.ok) {
    const issueSummary = summarizeIssues(linksBefore.issues)
    if (intent.malformedFlag !== null) {
      const msg =
        `Refusing workspace bootstrap for malformed command (missing value for ${intent.malformedFlag}). ` +
        `Fix the arguments or run \`npm install --ignore-scripts\` in ${scriptCheckoutDir} first.`
      return emitBootstrapError(io, intent, msg, {
        code: "INVALID_ARGUMENTS",
        checkoutDir: scriptCheckoutDir,
      })
    }
    if (!intent.mutatingApply) {
      const msg =
        `Workspace links are missing or stale in ${scriptCheckoutDir} (${issueSummary}). ` +
        `Read-only command \`oc-sync ${intent.subcommand ?? "(help)"}\` will not run npm install; ` +
        `run \`npm install --ignore-scripts\` or \`oc-sync apply\` in ${scriptCheckoutDir} first.`
      return emitBootstrapError(io, intent, msg, {
        code: "WORKSPACE_LINKS_INVALID",
        checkoutDir: scriptCheckoutDir,
        issues: linksBefore.issues,
      })
    }
    if (!targetsScriptCheckout) {
      const msg =
        `Refusing to mutate launcher checkout ${scriptCheckoutDir} while --checkout-dir targets ${targetCheckoutDir} ` +
        `(workspace links invalid: ${issueSummary}). Run \`node scripts/oc-sync.ts\` from ${targetCheckoutDir} ` +
        `or run \`npm install --ignore-scripts\` in ${scriptCheckoutDir} first.`
      return emitBootstrapError(io, intent, msg, {
        code: "WORKSPACE_CHECKOUT_MISMATCH",
        checkoutDir: scriptCheckoutDir,
        targetCheckoutDir,
        issues: linksBefore.issues,
      })
    }

    const lockfilePath = join(scriptCheckoutDir, "package-lock.json")
    const preLockfileHash = hashFileIfExists(lockfilePath)
    const outcome = await runNpmInstall(scriptCheckoutDir)
    if (!outcome.ok) {
      return emitBootstrapError(
        io,
        intent,
        `oc-sync workspace bootstrap failed: ${outcome.detail}`,
        { code: "WORKSPACE_BOOTSTRAP_FAILED", checkoutDir: scriptCheckoutDir },
      )
    }

    const postLockfileHash = hashFileIfExists(lockfilePath)
    if (preLockfileHash !== null && postLockfileHash !== preLockfileHash) {
      return emitBootstrapError(
        io,
        intent,
        `oc-sync workspace bootstrap aborted: package-lock.json drifted during npm install --ignore-scripts (${preLockfileHash.slice(0, 12)} -> ${postLockfileHash ? postLockfileHash.slice(0, 12) : "missing"}).`,
        { code: "LOCKFILE_DRIFT", checkoutDir: scriptCheckoutDir },
      )
    }

    const linksAfter = verifyBootstrapWorkspaceLinks(scriptCheckoutDir)
    if (linksAfter.configuredWorkspaces && !linksAfter.ok) {
      return emitBootstrapError(
        io,
        intent,
        `oc-sync workspace bootstrap aborted: workspace links remain invalid after npm install --ignore-scripts (${summarizeIssues(linksAfter.issues)}).`,
        {
          code: "WORKSPACE_LINKS_INVALID",
          checkoutDir: scriptCheckoutDir,
          issues: linksAfter.issues,
        },
      )
    }

    didBootstrapNpm = true
    bootstrapLockfileHash = postLockfileHash
  }

  let cli: OcSyncCliModule
  let siteModule: OcSyncSiteModule
  let loading = "@opencode-kit/sync/cli"
  try {
    cli = await loadCli()
    loading = "@opencode-kit/sync/site"
    siteModule = await loadSite()
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error)
    const preserveHint = hasPreserveSymlinks(execArgv, env)
      ? " Detected --preserve-symlinks in Node options; unset it so Node 24 can strip TypeScript types through workspace symlinks."
      : ""
    return emitBootstrapError(
      io,
      intent,
      `Failed to load ${loading}: ${rawMsg}.${preserveHint}`,
      { code: "WORKSPACE_CLI_LOAD_FAILED", checkoutDir: scriptCheckoutDir },
    )
  }

  return cli.runOcSyncCli(argv, io, {
    checkoutDir: scriptCheckoutDir,
    env,
    site: siteModule.site,
    ...(didBootstrapNpm && targetsScriptCheckout
      ? { bootstrapNpmInstalled: true, bootstrapLockfileHash }
      : {}),
  })
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exitCode = await runOcSyncBootstrap(process.argv.slice(2))
  process.exitCode = exitCode
}
