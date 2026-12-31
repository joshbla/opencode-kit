// End-to-end blank-home `npm pack` tarball verification for public `@opencode-kit/*` packages.
// Stages:
//   1. Pack every public workspace (`private !== true`) and audit file lists, file contents, imports and manifest.
//   2. Install packed `.tgz` tarballs into a blank directory outside the repo (no workspace symlinks).
//   3. Dynamically import public JS/TS exports and execute standalone CLIs and the sync lifecycle from the blank tarball install.
//   4. Boot a disposable OpenCode V2 server against a blank home loading packed plugins via `file://` URLs.

import { execFile, spawn } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, posix as pathPosix, relative, resolve, sep } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs, promisify } from "node:util"
import { isBuiltin } from "node:module"
import { startV2Server, type V2Server } from "@opencode-kit/v2-harness"
import {
  buildPublicPackages,
  discoverPublicWorkspaces,
  parseManifestObject,
  verifyBuiltStage,
  type PublicWorkspace,
  type WorkspaceManifest,
} from "./build-public-packages.ts"
import { scanContentForLeaks } from "./check-public-readiness.ts"
import { moduleReferences } from "./check-workspace-boundaries.ts"

export { discoverPublicWorkspaces, type PublicWorkspace, type WorkspaceManifest }

const execFileAsync = promisify(execFile)

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)))
const DEFAULT_CONCURRENCY = 4
const PUBLIC_SCOPE = "@opencode-kit/"
const IMPORTABLE_EXTENSIONS = /\.[cm]?[jt]sx?$/i
const SERVER_LOG_ERROR_PATTERN =
  /failed to load plugin|\blevel=ERROR\b|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|rpc\.unavailable|not provided by OpenCode/i
const REGISTRY_SCOPE_LOOKUP_PATTERN = /registry\.npmjs\.org\/(?:@opencode-kit|@opencode-kit%2f)/i

export const VERIFY_PUBLIC_PACK_USAGE = `Usage: node scripts/verify-public-pack.ts [options]

Options:
  --root <dir>          Repository root containing packages/* (default: this repository)
  --stage-dir <path>    Verify an existing \`npm run build\` stage of the current sources (default: build a fresh one)
  --concurrency <n>     Max concurrent \`npm pack\` processes (default: ${DEFAULT_CONCURRENCY})
  --skip-server         Skip Stage 4 (disposable OpenCode V2 server verification)
  --json                Emit machine-readable JSON summary to stdout
  --keep-temp           Preserve temporary directories after completion
  -h, --help            Show this help message`

export type VerifyPublicPackOptions = {
  readonly root: string
  readonly stageDir?: string
  readonly skipServer: boolean
  readonly concurrency: number
  readonly json: boolean
  readonly keepTemp: boolean
  readonly help: boolean
}

export type PackedFileAuditResult = {
  readonly ok: boolean
  readonly packageName: string
  readonly errors: readonly string[]
  readonly fileCount: number
}

export type PackedWorkspace = {
  readonly workspace: PublicWorkspace
  readonly tgzPath: string
  readonly filename: string
  readonly files: readonly string[]
  readonly packedManifest: WorkspaceManifest
}

export type PackedTarballInput = {
  readonly name: string
  readonly tgzPath: string
  readonly dependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
}

export type TarballInstallManifest = {
  readonly name: string
  readonly private: true
  readonly type: "module"
  readonly dependencies: Record<string, string>
  readonly overrides: Record<string, string>
}

export type VerifyInstalledPackagesResult = {
  readonly ok: boolean
  readonly verified: readonly string[]
  readonly errors: readonly string[]
}

export type DisposablePluginSpec = {
  readonly key: string
  readonly packageName: string
  readonly subpath?: string
  readonly expectedPluginId: string
  readonly buildOptions?: (paths: DisposableServerLayout) => Record<string, unknown>
}

export type DisposableServerLayout = {
  readonly workspace: string
  readonly stateDir: string
  readonly dataDir: string
  readonly binDir: string
}

export type StageOutcome = {
  readonly status: "passed" | "failed" | "skipped"
  readonly detail: string
  readonly errors: readonly string[]
  readonly durationMs?: number
}

export type VerifyPublicPackReport = {
  readonly ok: boolean
  readonly root: string
  readonly publicPackageCount: number
  readonly buildDurationMs?: number
  readonly totalDurationMs?: number
  readonly stages: {
    readonly packAudit: StageOutcome
    readonly blankInstall: StageOutcome
    readonly runtimeSmoke: StageOutcome
    readonly disposableServer: StageOutcome
  }
  readonly tempRoot?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

export function parseVerifyArgs(
  argv: readonly string[],
  defaultRoot: string = DEFAULT_REPO_ROOT,
): VerifyPublicPackOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: {
      root: { type: "string" },
      "stage-dir": { type: "string" },
      concurrency: { type: "string" },
      "skip-server": { type: "boolean" },
      json: { type: "boolean" },
      "keep-temp": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(", ")}`)
  }
  let concurrency = DEFAULT_CONCURRENCY
  if (values.concurrency !== undefined) {
    if (!/^[1-9]\d*$/.test(values.concurrency)) {
      throw new Error(`--concurrency must be a positive integer, got ${JSON.stringify(values.concurrency)}`)
    }
    concurrency = Number(values.concurrency)
  }
  return {
    root: values.root !== undefined ? resolve(values.root) : resolve(defaultRoot),
    ...(values["stage-dir"] !== undefined ? { stageDir: resolve(values["stage-dir"]) } : {}),
    skipServer: values["skip-server"] === true,
    concurrency,
    json: values.json === true,
    keepTemp: values["keep-temp"] === true,
    help: values.help === true,
  }
}

function normalizeRelativeTarget(rawTarget: string): string | null {
  const normalized = toPosix(rawTarget.trim())
  if (normalized === "" || normalized.startsWith("/") || /^[A-Za-z]:\//.test(normalized)) {
    return null
  }
  const joined = pathPosix.normalize(normalized)
  if (joined === "." || joined === ".." || joined.startsWith("../")) {
    return null
  }
  return joined.replace(/^\.\//, "")
}

/** Recursively collects all target file paths referenced by a package.json `exports` field. */
export function collectExportTargets(exportsField: unknown): string[] {
  const targets: string[] = []
  const visit = (node: unknown) => {
    if (typeof node === "string") {
      targets.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (isRecord(node)) {
      for (const value of Object.values(node)) {
        if (value !== null) visit(value)
      }
    }
  }
  visit(exportsField)
  return targets
}

/** Collects `{ command, target }` entries declared by a package.json `bin` field. */
export function collectBinTargets(
  binField: unknown,
  packageName: string,
): Array<{ readonly command: string; readonly target: string }> {
  if (typeof binField === "string") {
    const slash = packageName.lastIndexOf("/")
    const command = slash === -1 ? packageName : packageName.slice(slash + 1)
    return [{ command, target: binField }]
  }
  if (!isRecord(binField)) return []
  const out: Array<{ readonly command: string; readonly target: string }> = []
  for (const [command, target] of Object.entries(binField)) {
    if (typeof target === "string") {
      out.push({ command, target })
    }
  }
  return out
}

/** Returns a reason string if a package-relative packed file path is forbidden in public tarballs, else `null`. */
export function matchForbiddenPackedFile(relativePath: string): string | null {
  const normalized = toPosix(relativePath).replace(/^\.\//, "").replace(/^package\//, "")
  const segments = normalized.split("/").filter(segment => segment !== "")
  if (segments.length === 0) return null
  const fileName = segments[segments.length - 1]!

  if (segments.includes(".tsbuild")) return "matches forbidden .tsbuild/** artifact"
  if (/\.system\.test\.[^/]+$/i.test(fileName)) return "matches forbidden *.system.test.* test file"
  if (/\.test\.[^/]+$/i.test(fileName)) return "matches forbidden *.test.* test file"
  if (fileName === "tsconfig.json" || /^tsconfig\..+\.json$/.test(fileName)) {
    return "matches forbidden tsconfig.json file"
  }
  if (fileName.startsWith(".env")) return "matches forbidden .env* file"
  if (/^synthetic-site\.[^/]+$/i.test(fileName)) return "matches forbidden synthetic-site.* fixture"
  if (fileName.endsWith(".ts") && !fileName.endsWith(".d.ts")) {
    return "matches forbidden raw TypeScript source file (*.ts)"
  }
  return null
}

/** Audits the entry list and manifest of a packed public tarball. */
export function auditPackedFiles(
  manifest: WorkspaceManifest,
  packedFiles: readonly string[],
): PackedFileAuditResult {
  const errors: string[] = []
  const normalizedSet = new Set<string>()

  for (const rawEntry of packedFiles) {
    const clean = toPosix(rawEntry.trim()).replace(/^\.\//, "").replace(/\/+$/, "")
    if (clean === "" || clean === "package") continue
    const rel = clean.startsWith("package/") ? clean.slice("package/".length) : clean
    if (rel === "") continue
    normalizedSet.add(rel)

    const forbiddenReason = matchForbiddenPackedFile(rel)
    if (forbiddenReason !== null) {
      errors.push(`${manifest.name}: forbidden file packed: package/${rel} (${forbiddenReason})`)
    }
  }

  if (!normalizedSet.has("package.json")) {
    errors.push(`${manifest.name}: missing required packed file package/package.json`)
  }
  if (!normalizedSet.has("README.md")) {
    errors.push(`${manifest.name}: missing required packed file package/README.md`)
  }
  if (!normalizedSet.has("LICENSE")) {
    errors.push(`${manifest.name}: missing required packed file package/LICENSE`)
  }
  if (manifest.name === "@opencode-kit/core" && !normalizedSet.has("opencode-compat.json")) {
    errors.push(`${manifest.name}: missing required packed file package/opencode-compat.json`)
  }

  if (manifest.private === true) {
    errors.push(`${manifest.name}: packed package.json has private === true`)
  }
  if (manifest.license !== "MIT") {
    errors.push(`${manifest.name}: packed package.json must have license === "MIT" (got ${JSON.stringify(manifest.license)})`)
  }

  for (const rawTarget of collectExportTargets(manifest.exports)) {
    const relTarget = normalizeRelativeTarget(rawTarget)
    if (relTarget === null) {
      errors.push(`${manifest.name}: invalid export target ${JSON.stringify(rawTarget)}`)
      continue
    }
    if (!normalizedSet.has(relTarget)) {
      errors.push(`${manifest.name}: declared export target ${JSON.stringify(rawTarget)} is missing from tarball (expected package/${relTarget})`)
    }
  }

  for (const { command, target } of collectBinTargets(manifest.bin, manifest.name)) {
    const relTarget = normalizeRelativeTarget(target)
    if (relTarget === null) {
      errors.push(`${manifest.name}: invalid bin target for ${JSON.stringify(command)}: ${JSON.stringify(target)}`)
      continue
    }
    if (!normalizedSet.has(relTarget)) {
      errors.push(`${manifest.name}: declared bin ${JSON.stringify(command)} target ${JSON.stringify(target)} is missing from tarball (expected package/${relTarget})`)
    }
  }

  return {
    ok: errors.length === 0,
    packageName: manifest.name,
    errors,
    fileCount: normalizedSet.size,
  }
}

/**
 * Builds the `package.json` manifest for a blank-directory tarball install:
 * - Maps every packed public `@opencode-kit/*` package directly to `"file:<tgzPath>"` in both `dependencies` and `overrides`.
 * - Adds all external runtime dependencies declared across the packed packages.
 * - Fails loudly if any public package depends on a non-public `@opencode-kit/*` workspace or declares conflicting external versions.
 */
export function buildTarballInstallManifest(packed: readonly PackedTarballInput[]): TarballInstallManifest {
  if (packed.length === 0) {
    throw new Error("Cannot build blank install manifest with zero packed tarballs")
  }

  const packedSpecs = new Map<string, string>()
  for (const item of packed) {
    if (!isAbsolute(item.tgzPath)) {
      throw new Error(`Tarball path for ${item.name} must be absolute, got ${JSON.stringify(item.tgzPath)}`)
    }
    if (packedSpecs.has(item.name)) {
      throw new Error(`Duplicate packed tarball entry for ${item.name}`)
    }
    packedSpecs.set(item.name, `file:${toPosix(item.tgzPath)}`)
  }

  const externalDeps = new Map<string, { version: string; declaredBy: string }>()
  for (const item of packed) {
    const groups = [item.dependencies, item.peerDependencies]
    for (const group of groups) {
      if (group === undefined) continue
      for (const [depName, depVersion] of Object.entries(group)) {
        if (depName.startsWith(PUBLIC_SCOPE)) {
          if (!packedSpecs.has(depName)) {
            throw new Error(
              `Public package ${item.name} depends on non-public workspace ${depName} (${depVersion}); refusing to allow registry lookup`,
            )
          }
          continue
        }
        const existing = externalDeps.get(depName)
        if (existing !== undefined && existing.version !== depVersion) {
          throw new Error(
            `Conflicting external dependency version for ${depName}: ${existing.declaredBy} declares ${existing.version}, ${item.name} declares ${depVersion}`,
          )
        }
        externalDeps.set(depName, { version: depVersion, declaredBy: item.name })
      }
    }
  }

  const dependencies: Record<string, string> = {}
  const overrides: Record<string, string> = {}

  for (const name of [...packedSpecs.keys()].sort()) {
    const spec = packedSpecs.get(name)!
    dependencies[name] = spec
    overrides[name] = spec
  }
  for (const depName of [...externalDeps.keys()].sort()) {
    dependencies[depName] = externalDeps.get(depName)!.version
  }

  return {
    name: "opencode-kit-blank-install-check",
    private: true,
    type: "module",
    dependencies,
    overrides,
  }
}

function scanDirectoryForEscapingSymlinks(
  dir: string,
  installRealRoot: string,
  repoRealRoot: string,
  pkgLabel: string,
  errors: string[],
): void {
  const entries = readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = join(dir, entry.name)
    const stat = lstatSync(fullPath)
    if (stat.isSymbolicLink()) {
      let targetReal: string
      try {
        targetReal = realpathSync(fullPath)
      } catch {
        errors.push(`${pkgLabel}: broken symlink inside installed package at ${fullPath}`)
        continue
      }
      if (containsPath(repoRealRoot, targetReal)) {
        errors.push(`${pkgLabel}: symlink ${fullPath} escapes into repository checkout (${targetReal})`)
      } else if (!containsPath(installRealRoot, targetReal)) {
        errors.push(`${pkgLabel}: symlink ${fullPath} escapes blank install directory (${targetReal})`)
      }
      continue
    }
    if (stat.isDirectory()) {
      scanDirectoryForEscapingSymlinks(fullPath, installRealRoot, repoRealRoot, pkgLabel, errors)
    }
  }
}

/** Verifies every installed `@opencode-kit/*` package in `installDir` is a real extracted directory with no symlinks back into `repoRoot`. */
export function verifyInstalledPackages(options: {
  readonly installDir: string
  readonly repoRoot: string
  readonly expectedPackages: readonly string[]
}): VerifyInstalledPackagesResult {
  const errors: string[] = []
  const verified: string[] = []
  const installRealRoot = realpathSync(options.installDir)
  const repoRealRoot = realpathSync(options.repoRoot)

  if (containsPath(repoRealRoot, installRealRoot)) {
    errors.push(`Blank install directory ${installRealRoot} must lie outside repository checkout ${repoRealRoot}`)
  }

  const scopeDir = join(installRealRoot, "node_modules", "@opencode-kit")
  if (!existsSync(scopeDir)) {
    errors.push(`Missing installed scope directory: ${scopeDir}`)
    return { ok: false, verified, errors }
  }
  const scopeStat = lstatSync(scopeDir)
  if (scopeStat.isSymbolicLink() || !scopeStat.isDirectory()) {
    errors.push(`Expected real directory at ${scopeDir}, found ${scopeStat.isSymbolicLink() ? "symlink" : "non-directory"}`)
    return { ok: false, verified, errors }
  }

  for (const pkgName of options.expectedPackages) {
    const pkgDir = join(installRealRoot, "node_modules", ...pkgName.split("/"))
    if (!existsSync(pkgDir)) {
      errors.push(`${pkgName}: not installed under ${pkgDir}`)
      continue
    }
    const stat = lstatSync(pkgDir)
    if (stat.isSymbolicLink()) {
      let resolvedTarget = "(unresolvable)"
      try {
        resolvedTarget = realpathSync(pkgDir)
      } catch {
        // Keep unresolvable marker.
      }
      errors.push(`${pkgName}: installed package is a symlink (${pkgDir} -> ${resolvedTarget}); expected extracted tarball directory`)
      continue
    }
    if (!stat.isDirectory()) {
      errors.push(`${pkgName}: expected directory at ${pkgDir}`)
      continue
    }

    const pkgReal = realpathSync(pkgDir)
    if (containsPath(repoRealRoot, pkgReal)) {
      errors.push(`${pkgName}: realpath ${pkgReal} resolves inside repository checkout ${repoRealRoot}`)
      continue
    }
    if (!containsPath(installRealRoot, pkgReal)) {
      errors.push(`${pkgName}: realpath ${pkgReal} escapes blank install directory ${installRealRoot}`)
      continue
    }

    const installedPkgJson = join(pkgDir, "package.json")
    if (!existsSync(installedPkgJson) || lstatSync(installedPkgJson).isSymbolicLink()) {
      errors.push(`${pkgName}: missing or symlinked package.json at ${installedPkgJson}`)
      continue
    }

    scanDirectoryForEscapingSymlinks(pkgDir, installRealRoot, repoRealRoot, pkgName, errors)
    verified.push(pkgName)
  }

  return {
    ok: errors.length === 0,
    verified,
    errors,
  }
}

function isRuntimeImportableTarget(target: string): boolean {
  return !/\.d\.[cm]?ts$/i.test(target) && IMPORTABLE_EXTENSIONS.test(target)
}

/** Collects Node-importable specifiers (`.` and JS/TS sub-exports, skipping GUI-only / declaration-only / non-JS exports). */
export function collectImportableSpecifiers(workspaces: readonly PublicWorkspace[]): string[] {
  const specifiers: string[] = []
  for (const ws of workspaces) {
    const exportsField = ws.manifest.exports
    if (typeof exportsField === "string") {
      if (isRuntimeImportableTarget(exportsField)) {
        specifiers.push(ws.name)
      }
      continue
    }
    if (!isRecord(exportsField)) {
      specifiers.push(ws.name)
      continue
    }
    for (const [subpath, target] of Object.entries(exportsField)) {
      if (subpath === "./gui-experimental" || subpath.startsWith("./gui/")) continue
      const targets = collectExportTargets(target)
      const isGuiOnly = targets.some(item => toPosix(item).includes("/gui/") || toPosix(item).startsWith("./gui/"))
      const isImportable = targets.some(item => isRuntimeImportableTarget(item))
      if (!isImportable || isGuiOnly) continue
      specifiers.push(subpath === "." ? ws.name : `${ws.name}/${subpath.replace(/^\.\//, "")}`)
    }
  }
  return specifiers.sort()
}

export const DISPOSABLE_SERVER_PLUGINS: readonly DisposablePluginSpec[] = [
  { key: "instruction-dedup", packageName: "@opencode-kit/instruction-dedup", expectedPluginId: "local.instruction-dedup" },
  { key: "elapsed-time", packageName: "@opencode-kit/elapsed-time", expectedPluginId: "local.elapsed-time" },
  { key: "done", packageName: "@opencode-kit/done", expectedPluginId: "local.done" },
  { key: "rename-guard", packageName: "@opencode-kit/rename-guard", expectedPluginId: "local.rename-guard" },
  { key: "title-reminder", packageName: "@opencode-kit/title-reminder", expectedPluginId: "local.title-reminder" },
  {
    key: "afk",
    packageName: "@opencode-kit/afk",
    expectedPluginId: "local.afk",
    buildOptions: layout => ({ stateFile: join(layout.stateDir, "afk.json") }),
  },
  {
    key: "efficiency",
    packageName: "@opencode-kit/efficiency",
    expectedPluginId: "local.efficiency",
    buildOptions: layout => ({
      stateFile: join(layout.stateDir, "efficiency.json"),
      globalHome: layout.workspace,
      checkAgents: ["reviewer", "explorer"],
      answerAgents: ["builder"],
      minToolCalls: 4,
      reviewAt: 5,
    }),
  },
  { key: "cache-miss", packageName: "@opencode-kit/cache-miss", expectedPluginId: "local.cache-miss" },
  {
    key: "cache-expiry-alarm",
    packageName: "@opencode-kit/cache-expiry-alarm",
    expectedPluginId: "local.cache-expiry-alarm",
    buildOptions: () => ({ tick: 15, pureWaitSeconds: 60 }),
  },
  {
    key: "compaction/context-checkpoint",
    packageName: "@opencode-kit/compaction",
    subpath: "context-checkpoint",
    expectedPluginId: "local.context-checkpoint",
    buildOptions: () => ({ notifyParent: true }),
  },
  {
    key: "compaction/agent-compaction",
    packageName: "@opencode-kit/compaction",
    subpath: "agent-compaction",
    expectedPluginId: "agent-compaction",
    buildOptions: layout => ({ transcripts: join(layout.dataDir, "compaction-transcripts") }),
  },
  {
    key: "orchestration/subagent-keep",
    packageName: "@opencode-kit/orchestration",
    subpath: "subagent-keep",
    expectedPluginId: "local.subagent-keep",
    buildOptions: () => ({
      orchestration: true,
      rootIdleSeconds: 10800,
      agents: ["builder", "reviewer"],
      tick: 60,
    }),
  },
  {
    key: "orchestration/subagent-cancel",
    packageName: "@opencode-kit/orchestration",
    subpath: "subagent-cancel",
    expectedPluginId: "local.subagent-cancel",
  },
  {
    key: "orchestration/subagent-edits",
    packageName: "@opencode-kit/orchestration",
    subpath: "subagent-edits",
    expectedPluginId: "local.subagent-edits",
    buildOptions: () => ({ agents: ["light"] }),
  },
  { key: "session-handoff", packageName: "@opencode-kit/session-handoff", expectedPluginId: "session-handoff" },
  { key: "session-channels", packageName: "@opencode-kit/session-channels", expectedPluginId: "session-channels" },
  {
    key: "move-session",
    packageName: "@opencode-kit/move-session",
    expectedPluginId: "local.move-session",
    buildOptions: layout => ({ server: { registrationFile: join(layout.stateDir, "service.json") } }),
  },
  {
    key: "media/media-prep",
    packageName: "@opencode-kit/media",
    subpath: "media-prep",
    expectedPluginId: "local.media-prep",
    buildOptions: layout => ({
      ffmpeg: join(layout.binDir, "ffmpeg"),
      ffprobe: join(layout.binDir, "ffprobe"),
      outputDir: join(layout.dataDir, "media-prep"),
      maxSegmentBytes: 14680064,
      maxSegments: 6,
    }),
  },
  {
    key: "media/visual-diff",
    packageName: "@opencode-kit/media",
    subpath: "visual-diff",
    expectedPluginId: "local.visual-diff",
    buildOptions: layout => ({
      ffmpeg: join(layout.binDir, "ffmpeg"),
      ffprobe: join(layout.binDir, "ffprobe"),
      outputDir: join(layout.dataDir, "visual-diff"),
      maxFrames: 14,
    }),
  },
  {
    key: "mcp-plugins/mcp-memory",
    packageName: "@opencode-kit/mcp-plugins",
    subpath: "mcp-memory",
    expectedPluginId: "local.mcp-memory",
  },
  {
    key: "mcp-plugins/supabase-rows",
    packageName: "@opencode-kit/mcp-plugins",
    subpath: "supabase-rows",
    expectedPluginId: "local.supabase-rows",
  },
  {
    key: "mcp-plugins/firecrawl-guard",
    packageName: "@opencode-kit/mcp-plugins",
    subpath: "firecrawl-guard",
    expectedPluginId: "local.firecrawl-guard",
  },
  {
    key: "machine-guard/process-ownership",
    packageName: "@opencode-kit/machine-guard",
    subpath: "process-ownership",
    expectedPluginId: "local.process-ownership",
  },
  {
    key: "openrouter-reroute",
    packageName: "@opencode-kit/openrouter-reroute",
    expectedPluginId: "local.openrouter-reroute",
    buildOptions: layout => ({ server: { registrationFile: join(layout.stateDir, "service.json") } }),
  },
] as const

export function buildDisposableServerConfig(options: {
  readonly installDir: string
  readonly layout: DisposableServerLayout
  readonly specs?: readonly DisposablePluginSpec[]
}): { readonly config: Record<string, unknown>; readonly expectedPluginIds: readonly string[] } {
  const specs = options.specs !== undefined ? options.specs : DISPOSABLE_SERVER_PLUGINS
  const pluginEntries: unknown[] = []
  const expectedPluginIds: string[] = []

  for (const spec of specs) {
    const parts = [options.installDir, "node_modules", ...spec.packageName.split("/")]
    if (spec.subpath !== undefined) parts.push(...spec.subpath.split("/"))
    const pluginDir = join(...parts)
    if (!existsSync(pluginDir) || !statSync(pluginDir).isDirectory()) {
      throw new Error(`Packed plugin directory missing for ${spec.key}: ${pluginDir}`)
    }
    const url = pathToFileURL(pluginDir).href
    if (spec.buildOptions !== undefined) {
      pluginEntries.push([url, spec.buildOptions(options.layout)])
    } else {
      pluginEntries.push(url)
    }
    expectedPluginIds.push(spec.expectedPluginId)
  }

  return {
    config: {
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      snapshot: false,
      compaction: { auto: false },
      plugin: pluginEntries,
    },
    expectedPluginIds,
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current]!)
    }
  })
  await Promise.all(workers)
  return results
}

/** Runs npm. Node refuses to start `npm.cmd` without a shell, and a shell needs arguments with spaces quoted. */
async function runNpm(args: readonly string[], options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv; readonly timeoutMs: number }) {
  const windows = process.platform === "win32"
  return await runProcess(
    windows ? "npm.cmd" : "npm",
    windows ? args.map(arg => (/\s/.test(arg) ? `"${arg}"` : arg)) : args,
    { ...options, shell: windows },
  )
}

/** Creates blank home and XDG directories, and returns the variables that point child processes at them. */
export function blankHomeEnv(dir: string): Record<string, string> {
  const paths: Record<string, string> = {
    HOME: join(dir, "home"),
    USERPROFILE: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CACHE_HOME: join(dir, "cache"),
    ...(process.platform === "win32"
      ? { APPDATA: join(dir, "home", "AppData", "Roaming"), LOCALAPPDATA: join(dir, "home", "AppData", "Local") }
      : {}),
  }
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true })
  return paths
}

function cleanSubprocessEnv(extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of [
    "PATH",
    "Path",
    "PATHEXT",
    "TMPDIR",
    "TMP",
    "TEMP",
    "USER",
    "USERNAME",
    "LANG",
    "LC_ALL",
    "TERM",
    "SystemRoot",
    "ComSpec",
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key]
  }
  const nodeBinDir = dirname(process.execPath)
  const pathDelimiter = process.platform === "win32" ? ";" : ":"
  if (typeof env.PATH === "string" && env.PATH !== "") {
    if (!env.PATH.split(pathDelimiter).includes(nodeBinDir)) {
      env.PATH = `${nodeBinDir}${pathDelimiter}${env.PATH}`
    }
  } else {
    env.PATH = nodeBinDir
  }
  return { ...env, ...extra }
}

async function runProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env: NodeJS.ProcessEnv
    readonly timeoutMs: number
    readonly shell?: boolean
  },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell === true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGKILL")
    }, options.timeoutMs)
    timer.unref()

    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk: string) => { stdout += chunk })
    child.stderr.on("data", (chunk: string) => { stderr += chunk })
    child.once("error", error => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.once("close", code => {
      clearTimeout(timer)
      if (timedOut) {
        rejectPromise(new Error(`Command timed out after ${options.timeoutMs}ms: ${command} ${args.join(" ")}`))
        return
      }
      resolvePromise({ exitCode: code === null ? 1 : code, stdout, stderr })
    })
  })
}

async function readTarEntries(tgzPath: string): Promise<string[]> {
  const { stdout } = await execFileAsync("tar", ["-tzf", tgzPath], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
  return stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line !== "")
}

async function readTarPackedManifest(tgzPath: string): Promise<WorkspaceManifest> {
  const { stdout } = await execFileAsync("tar", ["-xOf", tgzPath, "package/package.json"], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
  })
  return parseManifestObject(JSON.parse(stdout), `${basename(tgzPath)}!package/package.json`)
}

async function packSingleWorkspace(workspace: PublicWorkspace, tarballsDir: string, homeEnv: Readonly<Record<string, string>>): Promise<PackedWorkspace> {
  const result = await runNpm(
    ["pack", "--json", "--pack-destination", tarballsDir],
    {
      cwd: workspace.dir,
      env: cleanSubprocessEnv(homeEnv),
      timeoutMs: 60_000,
    },
  )
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() !== "" ? result.stderr.trim() : result.stdout.trim()
    throw new Error(`npm pack failed for ${workspace.name} (exit ${result.exitCode}): ${detail}`)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(
      `npm pack --json returned non-JSON output for ${workspace.name}: ${result.stdout.slice(0, 400)}`,
      { cause: error },
    )
  }

  if (!Array.isArray(parsed) || parsed.length !== 1 || !isRecord(parsed[0]) || typeof parsed[0].filename !== "string") {
    throw new Error(`Unexpected npm pack --json payload for ${workspace.name}`)
  }

  const filename = parsed[0].filename
  const tgzPath = join(tarballsDir, filename)
  if (!existsSync(tgzPath)) {
    throw new Error(`Packed tarball not found at ${tgzPath}`)
  }

  const tarEntries = await readTarEntries(tgzPath)
  const packedManifest = await readTarPackedManifest(tgzPath)
  return { workspace, tgzPath, filename, files: tarEntries, packedManifest }
}

/** Reports bare imports in compiled JavaScript that the package's own manifest does not declare. */
export function findUndeclaredImports(manifest: WorkspaceManifest, relPath: string, source: string): string[] {
  const declared = new Set([manifest.dependencies, manifest.peerDependencies, manifest.optionalDependencies].flatMap(group => (group === undefined ? [] : Object.keys(group))))
  const errors: string[] = []
  for (const { specifier, line } of moduleReferences(relPath, source)) {
    if (specifier === undefined || /^(?:\.{0,2}\/|\.{1,2}$|#|node:|file:|data:)/.test(specifier) || isBuiltin(specifier)) continue
    const name = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/")
    // OpenCode Desktop supplies this module to GUI plugins; npm never installs it.
    if (relPath.startsWith("gui/") && name === "@opencode/ui") continue
    if (name !== manifest.name && !declared.has(name)) {
      errors.push(`${manifest.name}: ${relPath}:${line} imports ${JSON.stringify(specifier)}, but package.json does not declare ${name}`)
    }
  }
  return errors
}

/** Scans every extracted file of a packed tarball for private content and undeclared imports. */
export function auditExtractedPackage(manifest: WorkspaceManifest, packageDir: string): string[] {
  const errors: string[] = []
  for (const entry of readdirSync(packageDir, { withFileTypes: true, recursive: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    const relPath = toPosix(relative(packageDir, path))
    if (!entry.isFile()) {
      errors.push(`${manifest.name}: ${relPath} is not a regular file`)
      continue
    }
    const text = readFileSync(path, "utf8")
    errors.push(...scanContentForLeaks(`${manifest.name}/${relPath}`, text))
    if (/\.[cm]?js$/.test(relPath)) errors.push(...findUndeclaredImports(manifest, relPath, text))
  }
  return errors
}

export async function auditTarballContent(manifest: WorkspaceManifest, tgzPath: string, extractDir: string): Promise<string[]> {
  await mkdir(extractDir, { recursive: true })
  await execFileAsync("tar", ["-xzf", tgzPath, "-C", extractDir])
  return auditExtractedPackage(manifest, join(extractDir, "package"))
}

export async function runStage1PackAudit(
  workspaces: readonly PublicWorkspace[],
  tarballsDir: string,
  concurrency: number,
  extractRoot: string,
  homeEnv: Readonly<Record<string, string>>,
): Promise<{ readonly outcome: StageOutcome; readonly packed: readonly PackedWorkspace[] }> {
  const packed = await mapWithConcurrency(workspaces, concurrency, ws => packSingleWorkspace(ws, tarballsDir, homeEnv))
  const errors: string[] = []

  for (const item of packed) {
    for (const entry of item.files) {
      const clean = toPosix(entry).replace(/^\.\//, "")
      if (clean !== "package" && clean !== "package/" && !clean.startsWith("package/")) {
        errors.push(`${item.workspace.name}: tarball entry outside package/ prefix: ${entry}`)
      }
    }
    const audit = auditPackedFiles(item.packedManifest, item.files)
    if (!audit.ok) {
      errors.push(...audit.errors)
    }
    errors.push(...await auditTarballContent(item.packedManifest, item.tgzPath, join(extractRoot, item.workspace.slug)))
  }

  return {
    packed,
    outcome: {
      status: errors.length === 0 ? "passed" : "failed",
      detail:
        errors.length === 0
          ? `Packed and audited ${packed.length} public workspace tarball(s) cleanly.`
          : `Tarball audit found ${errors.length} violation(s) across ${packed.length} public package(s).`,
      errors,
    },
  }
}

async function runStage2BlankInstall(
  packed: readonly PackedWorkspace[],
  installDir: string,
  repoRoot: string,
  homeEnv: Readonly<Record<string, string>>,
): Promise<StageOutcome> {
  const manifest = buildTarballInstallManifest(
    packed.map(item => ({
      name: item.packedManifest.name,
      tgzPath: item.tgzPath,
      dependencies: item.packedManifest.dependencies,
      peerDependencies: item.packedManifest.peerDependencies,
    })),
  )
  await writeFile(join(installDir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8")

  const installResult = await runNpm(
    ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
    {
      cwd: installDir,
      env: cleanSubprocessEnv(homeEnv),
      timeoutMs: 180_000,
    },
  )

  const combinedOutput = `${installResult.stdout}\n${installResult.stderr}`
  const errors: string[] = []

  if (REGISTRY_SCOPE_LOOKUP_PATTERN.test(combinedOutput)) {
    errors.push("npm install attempted an npm registry lookup for an @opencode-kit/* package.")
  }
  if (installResult.exitCode !== 0) {
    errors.push(
      `npm install failed in blank directory (exit ${installResult.exitCode}): ${combinedOutput.trim().slice(0, 1500)}`,
    )
    return {
      status: "failed",
      detail: "Blank-directory tarball npm install failed.",
      errors,
    }
  }

  const verification = verifyInstalledPackages({
    installDir,
    repoRoot,
    expectedPackages: packed.map(item => item.packedManifest.name),
  })
  errors.push(...verification.errors)

  return {
    status: errors.length === 0 ? "passed" : "failed",
    detail:
      errors.length === 0
        ? `Installed ${verification.verified.length} public tarball(s) as real extracted directories in ${installDir}.`
        : `Blank-directory install verification failed with ${errors.length} error(s).`,
    errors,
  }
}

type CliSmokeSpec = {
  readonly binName: string
  readonly args: readonly string[]
  readonly expectPattern: RegExp
  readonly expectExitCode?: number
  readonly extraEnv?: Readonly<Record<string, string>>
}

const STANDALONE_CLI_SMOKES: readonly CliSmokeSpec[] = [
  { binName: "pdf-text", args: ["--help"], expectPattern: /pdf-text|usage/i },
  {
    binName: "opencode-playwright-cli",
    args: ["--help"],
    expectPattern: /playwright-cli|usage/i,
    extraEnv: { OPENCODE_SESSION_ID: "ses_public_pack_smoke" },
  },
  // Only this wrapper requires a session; the upstream CLI prints its help and exits 0.
  { binName: "opencode-playwright-cli", args: ["--help"], expectPattern: /OPENCODE_SESSION_ID is not set/, expectExitCode: 1 },
  { binName: "machine-status", args: ["--help"], expectPattern: /machine-status|usage/i },
  { binName: "remote-run", args: ["--help"], expectPattern: /remote-run|usage/i },
  { binName: "oc-sync", args: ["--help"], expectPattern: /oc-sync|usage/i },
  { binName: "oc-sync", args: ["init", "--dry-run"], expectPattern: /oc-sync init/i },
]

function binShimPath(installDir: string, binName: string): string {
  return join(installDir, "node_modules", ".bin", process.platform === "win32" ? `${binName}.cmd` : binName)
}

/** The script an installed command runs: a symlink's target, or on Windows the path inside npm's `.cmd` shim. */
function resolveBinShim(shim: string): string {
  if (process.platform !== "win32") return realpathSync(shim)
  const target = /"%(?:~dp0|dp0%)\\([^"%]+\.[cm]?js)"/i.exec(readFileSync(shim, "utf8"))
  if (target === null) throw new Error("unrecognized npm shim")
  return realpathSync(join(dirname(shim), target[1]!))
}

/** Checks that every declared command runs its own package, not another package's command of the same name. */
export function verifyInstalledBins(workspaces: readonly PublicWorkspace[], installDir: string): string[] {
  const errors: string[] = []
  for (const ws of workspaces) {
    for (const { command } of collectBinTargets(ws.manifest.bin, ws.name)) {
      const shim = binShimPath(installDir, command)
      const packageDir = join(installDir, "node_modules", ...ws.name.split("/"))
      try {
        const target = resolveBinShim(shim)
        if (!containsPath(realpathSync(packageDir), target)) errors.push(`CLI ${command} runs ${target}, which is outside ${ws.name}`)
      } catch (error) {
        errors.push(`CLI ${command} (${ws.name}) cannot be resolved at ${shim}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  return errors
}

export type ImportProbeEvaluation = {
  readonly importedCount: number
  readonly errors: readonly string[]
}

/** Accepts only a clean exit with a complete report in which every specifier was imported. */
export function evaluateImportProbe(
  result: { readonly exitCode: number; readonly stdout: string; readonly stderr: string },
  specifiers: readonly string[],
): ImportProbeEvaluation {
  const errors: string[] = []
  if (result.exitCode !== 0) {
    errors.push(`Runtime import probe exited ${result.exitCode}: ${result.stderr.trim().slice(0, 1000)}`)
  }
  let report: unknown
  try {
    report = JSON.parse(result.stdout)
  } catch {
    // Reported below with every other malformed response.
  }
  if (!isRecord(report) || typeof report.importedCount !== "number" || !Array.isArray(report.failed)) {
    errors.push(`Runtime import probe returned no valid report: ${JSON.stringify(result.stdout.slice(0, 400))}`)
    return { importedCount: 0, errors }
  }
  for (const failure of report.failed) {
    errors.push(
      isRecord(failure)
        ? `import(${JSON.stringify(failure.specifier)}) failed [${String(failure.code)}]: ${String(failure.message)}`
        : `Runtime import probe reported a malformed failure: ${JSON.stringify(failure)}`,
    )
  }
  if (report.importedCount !== specifiers.length) {
    errors.push(`Runtime import probe imported ${report.importedCount} of ${specifiers.length} public export(s)`)
  }
  return { importedCount: report.importedCount, errors }
}

/**
 * A small site taken through apply, check, doctor and uninstall by the installed @opencode-kit/sync.
 * The host and the schedule are stand-ins, and git and the service are left out, so the result does not
 * depend on the machine running this.
 */
const SYNC_LIFECYCLE_SOURCE = `
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { loadCompatManifest } from "@opencode-kit/core/compat"
import { applyMachine, createPackRegistry, definePack, genericSite, parseOptions, runCheck, runDoctor, uninstallMachine } from "@opencode-kit/sync"

const root = realpathSync(process.argv[2])
const homeDir = join(root, "home"), checkoutDir = join(root, "checkout"), binDir = join(homeDir, ".local", "bin")
const configDir = join(homeDir, ".config", "opencode")
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
put(join(checkoutDir, "scripts", "oc-sync.ts"), "console.log('ok')\\n")
put(join(checkoutDir, "rules", "core", "01-base.md"), "---\\nscope: all\\n---\\n\\nCore rule.\\n")

const site = {
  ...genericSite,
  packs: createPackRegistry([definePack({
    platforms: ["darwin", "linux", "win32"], surfaces: ["desktop", "headless"],
    id: "docs-server", description: "An MCP server.", activation: "optional", restartClass: "reload",
    validateOptions: input => parseOptions(input, {}),
    mcp: () => [{ id: "docs", toolPrefix: "docs_", startEnabled: false, definition: { type: "remote", url: "https://docs.example.com/mcp" } }],
    instructions: { mcpInventoryLine: "Documentation search." },
  })]),
}
put(join(configDir, "machine.json"), JSON.stringify({
  schemaVersion: 1, label: "Test", platform: process.platform, arch: process.arch, surface: "headless", checkoutDir, homeDir,
  xdg: { configDir, dataDir: join(homeDir, ".local", "share", "opencode"), stateDir: join(homeDir, ".local", "state", "opencode") },
  packs: { "docs-server": true },
}))
const probes = { hasBinary: () => false, resolveBinary: () => undefined, hasSecret: () => false }
const common = { site, checkoutDir, configDir, probes }
const apply = () => applyMachine({ ...common, hostHomeDir: homeDir, binDir, noGit: true, skipModelCheck: true, deps: { detectOpencodeVersion: () => "0.0.0" } })
const config = join(configDir, "opencode.jsonc")

const applied = await apply()
assert.equal(applied.ok, true, "apply: " + applied.errors.join("; "))
assert.match(readFileSync(config, "utf8"), /docs\\.example\\.com/)
assert.equal((await apply()).activation, "none", "a second apply changes nothing")

const checked = await runCheck({ ...common, noGit: true })
assert.equal(checked.ok, true, "check: " + checked.summary)
assert.equal(checked.upToDate, true, "check: " + JSON.stringify(checked.reasons))

const compat = loadCompatManifest() // bundled in @opencode-kit/core
const doctor = await runDoctor({ ...common, binDir, deps: {
  loadCompatManifest: () => compat,
  detectHost: () => ({
    platform: process.platform, surface: "headless", binary: { status: "found", path: "opencode", version: compat.pinnedVersion },
    packages: Object.fromEntries(Object.entries(compat.packages).map(([name, version]) => [name, { status: "found", version }])),
    repoEffectAbi: compat.effectAbi, hostEffectAbi: compat.effectAbi,
  }),
  checkSchedule: () => ({ installed: false, detail: "Not installed." }),
} })
assert.equal(doctor.ok, true, "doctor: " + JSON.stringify(doctor.checks.filter(check => check.status === "fail")))
assert.equal(doctor.checks.find(check => check.id === "config-drift")?.status, "pass")

const removed = uninstallMachine({ configDir, checkoutDir, homeDir, binDir })
assert.equal(removed.ok, true, "uninstall: " + removed.errors.join("; "))
assert.equal(existsSync(config), false, "uninstall removes the generated configuration")
process.stdout.write("sync lifecycle passed\\n")
`

export async function runStage3RuntimeSmoke(
  workspaces: readonly PublicWorkspace[],
  installDir: string,
  workDir: string,
  homeEnv: Readonly<Record<string, string>>,
): Promise<StageOutcome> {
  const errors: string[] = []
  const specifiers = collectImportableSpecifiers(workspaces)
  const importProbeFile = join(installDir, "_verify-public-imports.mjs")

  const probeSource = `
const specifiers = ${JSON.stringify(specifiers)};
const failed = [];
let importedCount = 0;
for (const specifier of specifiers) {
  try {
    await import(specifier);
    importedCount += 1;
  } catch (error) {
    failed.push({
      specifier,
      code: error && typeof error === "object" && "code" in error ? String(error.code) : "UNKNOWN",
      message: error instanceof Error ? error.message : String(error),
    });
  }
}
process.stdout.write(JSON.stringify({ importedCount, failed }) + "\\n");
if (failed.length > 0) process.exitCode = 1;
`
  await writeFile(importProbeFile, probeSource, "utf8")

  const importResult = await runProcess(process.execPath, [importProbeFile], {
    cwd: installDir,
    env: cleanSubprocessEnv(homeEnv),
    timeoutMs: 90_000,
  })

  const { importedCount, errors: importErrors } = evaluateImportProbe(importResult, specifiers)
  errors.push(...importErrors)

  const lifecycleFile = join(installDir, "_verify-sync-lifecycle.mjs")
  const lifecycleDir = join(workDir, "sync-lifecycle")
  await mkdir(lifecycleDir, { recursive: true })
  await writeFile(lifecycleFile, SYNC_LIFECYCLE_SOURCE, "utf8")
  const lifecycle = await runProcess(process.execPath, [lifecycleFile, lifecycleDir], {
    cwd: installDir,
    env: cleanSubprocessEnv(blankHomeEnv(join(workDir, "sync-home"))),
    timeoutMs: 60_000,
  })
  if (lifecycle.exitCode !== 0 || !lifecycle.stdout.includes("sync lifecycle passed")) {
    errors.push(`@opencode-kit/sync apply/check/doctor/uninstall failed (exit ${lifecycle.exitCode}): ${`${lifecycle.stderr}\n${lifecycle.stdout}`.trim().slice(0, 1500)}`)
  }

  errors.push(...verifyInstalledBins(workspaces, installDir))
  for (const ws of workspaces) {
    for (const { command } of collectBinTargets(ws.manifest.bin, ws.name)) {
      if (!STANDALONE_CLI_SMOKES.some(smoke => smoke.binName === command)) errors.push(`CLI ${command} (${ws.name}) has no smoke test`)
    }
  }

  let sawNodeModulesTypeStripping = errors.some(error => error.includes("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING"))
  let passedClis = 0
  for (const smoke of STANDALONE_CLI_SMOKES) {
    const binEntry = binShimPath(installDir, smoke.binName)
    if (!existsSync(binEntry)) {
      errors.push(`CLI bin shim missing for ${smoke.binName}: expected ${binEntry}`)
      continue
    }
    const env = cleanSubprocessEnv({ ...homeEnv, ...smoke.extraEnv })
    const cliCommand = process.platform === "win32"
      ? (process.env.ComSpec !== undefined ? process.env.ComSpec : "cmd.exe")
      : binEntry
    const cliArgs = process.platform === "win32"
      ? ["/c", binEntry, ...smoke.args]
      : smoke.args

    const cliResult = await runProcess(cliCommand, cliArgs, {
      cwd: installDir,
      env,
      timeoutMs: 30_000,
    })
    const output = `${cliResult.stdout}\n${cliResult.stderr}`
    if (output.includes("ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING")) {
      sawNodeModulesTypeStripping = true
    }
    if (cliResult.exitCode !== (smoke.expectExitCode === undefined ? 0 : smoke.expectExitCode)) {
      errors.push(
        `CLI \`${smoke.binName} ${smoke.args.join(" ")}\` exited ${cliResult.exitCode}: ${output.trim().slice(0, 500)}`,
      )
      continue
    }
    if (!smoke.expectPattern.test(output)) {
      errors.push(
        `CLI \`${smoke.binName} ${smoke.args.join(" ")}\` output did not match ${smoke.expectPattern}: ${output.trim().slice(0, 300)}`,
      )
      continue
    }
    passedClis += 1
  }

  if (sawNodeModulesTypeStripping) {
    errors.unshift(
      "Node.js refused to strip TypeScript types under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING): published npm packages targeting Node consumers must ship compiled JS or a non-TS entrypoint.",
    )
  }

  return {
    status: errors.length === 0 ? "passed" : "failed",
    detail:
      errors.length === 0
        ? `Imported ${importedCount}/${specifiers.length} public export(s), completed the sync lifecycle and passed ${passedClis}/${STANDALONE_CLI_SMOKES.length} CLI smoke(s).`
        : `Runtime smoke failed: ${importedCount}/${specifiers.length} exports imported, ${passedClis}/${STANDALONE_CLI_SMOKES.length} CLIs passed (${errors.length} error(s)).`,
    errors,
  }
}

async function runStage4DisposableServer(
  installDir: string,
  serverTempRoot: string,
): Promise<StageOutcome> {
  let server: V2Server | undefined
  const errors: string[] = []
  try {
    await mkdir(serverTempRoot, { recursive: true })
    server = await startV2Server({
      name: "public-pack-verify",
      tempRoot: serverTempRoot,
      cleanupTemp: false,
      autoStart: false,
      disableProjectConfig: true,
      watchdogMs: 120_000,
      startTimeoutMs: 45_000,
    })

    const stateDir = join(serverTempRoot, "state", "opencode")
    const dataDir = join(serverTempRoot, "data", "opencode")
    const binDir = join(serverTempRoot, "bin")
    for (const dir of [stateDir, dataDir, binDir]) {
      await mkdir(dir, { recursive: true })
    }

    const { config, expectedPluginIds } = buildDisposableServerConfig({
      installDir,
      layout: {
        workspace: server.workspace,
        stateDir,
        dataDir,
        binDir,
      },
    })

    const configJsoncPath = join(server.configDir, "opencode.jsonc")
    await writeFile(configJsoncPath, `${JSON.stringify(config, null, 2)}\n`, "utf8")

    await server.start()
    const listed = await server.client.waitForPlugins(expectedPluginIds, {
      timeoutMs: 30_000,
      checkError: () => server!.assertRunning("tarball plugin activation"),
    })

    const statusById = new Map(listed.map(item => [item.id, item.state.status]))
    for (const id of expectedPluginIds) {
      const status = statusById.get(id)
      if (status !== "active") {
        errors.push(`Expected tarball plugin ${id} to be active, got ${status === undefined ? "missing" : status}`)
      }
    }
    for (const item of listed) {
      if (item.state.status === "error" || item.state.status === "failed") {
        errors.push(`Disposable server reported failed plugin ${item.id}: ${JSON.stringify(item.state)}`)
      }
    }

    const cleanStop = await server.stop()
    if (!cleanStop) {
      errors.push("Disposable OpenCode V2 server had to be force-killed during shutdown.")
    }

    const errorLines = server.logs
      .split(/\r?\n/)
      .filter(line => SERVER_LOG_ERROR_PATTERN.test(line))
    if (errorLines.length > 0) {
      for (const line of errorLines.slice(0, 20)) {
        errors.push(`Server log error: ${line}`)
      }
    }

    return {
      status: errors.length === 0 ? "passed" : "failed",
      detail:
        errors.length === 0
          ? `Disposable OpenCode V2 (${server.version}) loaded all ${expectedPluginIds.length} tarball plugin(s) cleanly with zero errors.`
          : `Disposable OpenCode V2 verification failed with ${errors.length} error(s).`,
      errors,
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
    if (server !== undefined && server.logs !== "") {
      const errorLines = server.logs
        .split(/\r?\n/)
        .filter(line => SERVER_LOG_ERROR_PATTERN.test(line))
        .slice(-20)
      for (const line of errorLines) {
        errors.push(`Server log: ${line}`)
      }
    }
    return {
      status: "failed",
      detail: "Disposable OpenCode V2 server verification failed.",
      errors,
    }
  } finally {
    if (server !== undefined) {
      await server.close().catch(() => {})
    }
  }
}

export async function runVerifyPublicPack(options: VerifyPublicPackOptions): Promise<VerifyPublicPackReport> {
  const totalStartedAt = Date.now()
  const sourceWorkspaces = discoverPublicWorkspaces(options.root)
  if (sourceWorkspaces.length === 0) {
    throw new Error(`No public workspaces (private !== true) found under ${join(options.root, "packages")}`)
  }

  const tempBase = join(tmpdir(), "opencode")
  await mkdir(tempBase, { recursive: true })
  const tempRoot = realpathSync(await mkdtemp(join(tempBase, "public-pack-verify-")))
  const extractRoot = join(tempRoot, "extracted")
  const tarballsDir = join(tempRoot, "tarballs")
  const installDir = join(tempRoot, "install")
  const cliHomeDir = join(tempRoot, "cli-home")
  const serverTempRoot = join(tempRoot, "v2-server")

  await mkdir(tarballsDir, { recursive: true })
  await mkdir(installDir, { recursive: true })
  const homeEnv = blankHomeEnv(cliHomeDir)

  let buildDurationMs = 0
  let packAudit: StageOutcome = { status: "skipped", detail: "Not run.", errors: [] }
  let blankInstall: StageOutcome = { status: "skipped", detail: "Skipped because Stage 1 failed.", errors: [] }
  let runtimeSmoke: StageOutcome = { status: "skipped", detail: "Skipped because Stage 2 failed.", errors: [] }
  let disposableServer: StageOutcome = options.skipServer
    ? { status: "skipped", detail: "Skipped via --skip-server.", errors: [] }
    : { status: "skipped", detail: "Skipped because Stage 2 failed.", errors: [] }

  try {
    const sourceWorkspaces = discoverPublicWorkspaces(options.root)
    let stageDir: string
    if (options.stageDir !== undefined) {
      stageDir = verifyBuiltStage(options.root, options.stageDir)
    } else {
      const built = await buildPublicPackages(options.root, join(tempRoot, "stage"))
      stageDir = built.stageDir
      buildDurationMs = built.durationMs
    }
    const stagedWorkspaces = discoverPublicWorkspaces(stageDir)
    const sourceKeys = sourceWorkspaces.map((ws) => `${ws.name}@${ws.version}`).sort()
    const stagedKeys = stagedWorkspaces.map((ws) => `${ws.name}@${ws.version}`).sort()
    if (sourceKeys.length !== stagedKeys.length || sourceKeys.some((key, index) => key !== stagedKeys[index])) {
      throw new Error(
        `Staged public workspaces in ${stageDir} do not match source workspaces (expected ${sourceKeys.length}: ${sourceKeys.join(", ")}; found ${stagedKeys.length}: ${stagedKeys.join(", ")}).`,
      )
    }

    const stage1Start = Date.now()
    const stage1 = await runStage1PackAudit(stagedWorkspaces, tarballsDir, options.concurrency, extractRoot, homeEnv)
    packAudit = { ...stage1.outcome, durationMs: Date.now() - stage1Start }

    if (packAudit.status === "passed") {
      const stage2Start = Date.now()
      const stage2 = await runStage2BlankInstall(stage1.packed, installDir, options.root, homeEnv)
      blankInstall = { ...stage2, durationMs: Date.now() - stage2Start }
    }

    if (blankInstall.status === "passed") {
      const stage3Start = Date.now()
      const stage3 = await runStage3RuntimeSmoke(stagedWorkspaces, installDir, tempRoot, homeEnv)
      runtimeSmoke = { ...stage3, durationMs: Date.now() - stage3Start }
      if (!options.skipServer) {
        const stage4Start = Date.now()
        const stage4 = await runStage4DisposableServer(installDir, serverTempRoot)
        disposableServer = { ...stage4, durationMs: Date.now() - stage4Start }
      }
    }
  } finally {
    if (!options.keepTemp) {
      await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  const ok =
    packAudit.status === "passed" &&
    blankInstall.status === "passed" &&
    runtimeSmoke.status === "passed" &&
    (options.skipServer ? disposableServer.status === "skipped" : disposableServer.status === "passed")

  return {
    ok,
    root: options.root,
    publicPackageCount: sourceWorkspaces.length,
    buildDurationMs,
    totalDurationMs: Date.now() - totalStartedAt,
    stages: {
      packAudit,
      blankInstall,
      runtimeSmoke,
      disposableServer,
    },
    ...(options.keepTemp ? { tempRoot } : {}),
  }
}

function formatTextReport(report: VerifyPublicPackReport): string {
  const buildNote = report.buildDurationMs !== undefined ? `, build ${report.buildDurationMs}ms` : ""
  const totalNote = report.totalDurationMs !== undefined ? `, total ${report.totalDurationMs}ms` : ""
  const lines: string[] = [
    `Public pack verification: ${report.ok ? "PASSED" : "FAILED"} (${report.publicPackageCount} public package(s)${buildNote}${totalNote})`,
  ]
  const ordered: ReadonlyArray<readonly [string, StageOutcome]> = [
    ["Stage 1 (Pack & audit)", report.stages.packAudit],
    ["Stage 2 (Blank install)", report.stages.blankInstall],
    ["Stage 3 (Runtime & CLI smoke)", report.stages.runtimeSmoke],
    ["Stage 4 (Disposable V2 server)", report.stages.disposableServer],
  ]
  for (const [label, stage] of ordered) {
    const timing = stage.durationMs !== undefined ? ` (${stage.durationMs}ms)` : ""
    lines.push(`  [${stage.status.toUpperCase()}] ${label}${timing}: ${stage.detail}`)
    for (const err of stage.errors) {
      lines.push(`    - ${err}`)
    }
  }
  if (report.tempRoot !== undefined) {
    lines.push(`Temp directory preserved at: ${report.tempRoot}`)
  }
  return `${lines.join("\n")}\n`
}

async function main(): Promise<void> {
  let options: VerifyPublicPackOptions
  try {
    options = parseVerifyArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${VERIFY_PUBLIC_PACK_USAGE}`)
    process.exitCode = 2
    return
  }

  if (options.help) {
    process.stdout.write(`${VERIFY_PUBLIC_PACK_USAGE}\n`)
    return
  }

  const report = await runVerifyPublicPack(options)
  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(formatTextReport(report))
  }
  process.exitCode = report.ok ? 0 : 1
}

if (import.meta.main) {
  await main()
}
