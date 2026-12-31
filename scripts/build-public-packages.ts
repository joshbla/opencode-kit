// Build compiled ESM (.js + .d.ts) packages for npm in a separate staging directory. The TypeScript sources stay untouched.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import { basename, dirname, isAbsolute, join, posix as pathPosix, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import ts from "typescript"
import { isShipped } from "./check-public-readiness.ts"

const DEFAULT_REPO_ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)))
const DEFAULT_STAGE_DIR = join(DEFAULT_REPO_ROOT, ".local", "public-stage")
const PUBLIC_SCOPE = "@opencode-kit/"
/** Marks a directory as this script's own, so that a rebuild may delete its contents. */
export const STAGE_MARKER_FILE = ".opencode-kit-public-stage"
const STAGE_MARKER_KIND = "opencode-kit-public-stage"
const SKIPPED_WALK_ENTRIES = new Set(["node_modules", ".git", ".tsbuild", ".DS_Store"])
const FORBIDDEN_SHIPPED_PATTERN =
  /(?:^|\/)(?:[^/]*\.test\.[^/]+|tsconfig[^/]*\.json|[^/]*\.tsbuildinfo|synthetic-[^/]+|\.env(?:\.[^/]+)?)$/

export const BUILD_PUBLIC_PACKAGES_USAGE = `Usage: node scripts/build-public-packages.ts [options]

Options:
  --root <dir>     Repository root containing packages/* (default: this repository)
  --out <dir>      Output staging directory: new, empty, or from an earlier build; inside the
                   repository only below .local/ (default: <root>/.local/public-stage)
  --json           Emit machine-readable JSON summary to stdout
  -h, --help       Show this help message`

export type BuildPublicPackagesCliOptions = {
  readonly root: string
  readonly out: string
  readonly json: boolean
  readonly help: boolean
}

export type WorkspaceManifest = {
  readonly name: string
  readonly version: string
  readonly private?: unknown
  readonly license?: unknown
  readonly type?: unknown
  readonly exports?: unknown
  readonly bin?: unknown
  readonly files?: unknown
  readonly dependencies?: Readonly<Record<string, string>>
  readonly peerDependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
}

export type PublicWorkspace = {
  readonly dir: string
  readonly relDir: string
  readonly slug: string
  readonly name: string
  readonly version: string
  readonly manifest: WorkspaceManifest
}

export type BuiltPublicPackage = {
  readonly name: string
  readonly slug: string
  readonly version: string
  readonly sourceDir: string
  readonly stagedDir: string
  readonly compiledFiles: number
  readonly rewrittenNestedManifests: readonly string[]
  readonly binFiles: readonly string[]
}

export type BuildPublicPackagesResult = {
  readonly repoRoot: string
  readonly stageDir: string
  readonly packagesDir: string
  readonly durationMs: number
  readonly packages: readonly BuiltPublicPackage[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/")
}

function walkRelativeFiles(dir: string, base: string = dir): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (SKIPPED_WALK_ENTRIES.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkRelativeFiles(full, base))
    } else if (entry.isFile()) {
      out.push(toPosix(relative(base, full)))
    }
  }
  return out
}

function stringDeps(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return {}
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") out[key] = entry
  }
  return out
}

export function parseBuildArgs(
  argv: readonly string[],
  defaultRoot: string = DEFAULT_REPO_ROOT,
): BuildPublicPackagesCliOptions {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: {
      root: { type: "string" },
      out: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  })
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments: ${positionals.join(", ")}`)
  }
  const root = values.root !== undefined ? resolve(values.root) : resolve(defaultRoot)
  const out = values.out !== undefined
    ? resolve(values.out)
    : (values.root !== undefined ? join(root, ".local", "public-stage") : DEFAULT_STAGE_DIR)
  return {
    root,
    out,
    json: values.json === true,
    help: values.help === true,
  }
}

export function parseManifestObject(raw: unknown, sourceLabel: string): WorkspaceManifest {
  if (!isRecord(raw)) {
    throw new Error(`${sourceLabel}: manifest must be a JSON object`)
  }
  if (typeof raw.name !== "string" || raw.name.trim() === "") {
    throw new Error(`${sourceLabel}: manifest must define a non-empty string "name"`)
  }
  if (typeof raw.version !== "string" || raw.version.trim() === "") {
    throw new Error(`${sourceLabel}: manifest must define a non-empty string "version"`)
  }
  const groups = ["dependencies", "peerDependencies", "optionalDependencies"].filter(group => isRecord(raw[group]))
  return {
    ...raw,
    name: raw.name,
    version: raw.version,
    ...Object.fromEntries(groups.map(group => [group, stringDeps(raw[group])])),
  }
}

/** Discovers every workspace under `<repoRoot>/packages/*` whose `package.json` does not set `private: true`. */
export function discoverPublicWorkspaces(repoRoot: string): PublicWorkspace[] {
  const packagesDir = join(resolve(repoRoot), "packages")
  if (!existsSync(packagesDir) || !statSync(packagesDir).isDirectory()) {
    throw new Error(`Packages directory not found: ${packagesDir}`)
  }

  const seenNames = new Set<string>()
  const result: PublicWorkspace[] = []
  const entries = readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue
    const dir = join(packagesDir, entry.name)
    const manifestPath = join(dir, "package.json")
    if (!existsSync(manifestPath)) continue

    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(manifestPath, "utf8"))
    } catch (error) {
      throw new Error(`Failed to parse ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      })
    }

    if (isRecord(parsed) && parsed.private === true) continue
    const manifest = parseManifestObject(parsed, manifestPath)
    if (seenNames.has(manifest.name)) {
      throw new Error(`Duplicate public workspace name "${manifest.name}" at ${manifestPath}`)
    }
    seenNames.add(manifest.name)

    result.push({
      dir,
      relDir: `packages/${entry.name}`,
      slug: entry.name,
      name: manifest.name,
      version: manifest.version,
      manifest,
    })
  }

  return result.sort((a, b) => a.name.localeCompare(b.name))
}

function containsPath(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`)
}

/** Resolves symlinks in the part of a path that exists and keeps the rest. */
function canonicalPath(path: string): string {
  let existing = resolve(path)
  const missing: string[] = []
  while (lstatSync(existing, { throwIfNoEntry: false }) === undefined) {
    missing.unshift(basename(existing))
    existing = dirname(existing)
  }
  return join(realpathSync.native(existing), ...missing)
}

type StageMarker = { readonly sourceDigest: string | null }

function readStageMarker(stageDir: string): StageMarker | undefined {
  const path = join(stageDir, STAGE_MARKER_FILE)
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined
  try {
    const marker: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(marker) || marker.kind !== STAGE_MARKER_KIND || marker.schemaVersion !== 1) return undefined
    if (marker.sourceDigest !== null && typeof marker.sourceDigest !== "string") return undefined
    return { sourceDigest: marker.sourceDigest }
  } catch {
    return undefined
  }
}

function writeStageMarker(stageDir: string, sourceDigest: string | null): void {
  writeFileSync(join(stageDir, STAGE_MARKER_FILE), `${JSON.stringify({ kind: STAGE_MARKER_KIND, schemaVersion: 1, sourceDigest }, null, 2)}\n`, "utf8")
}

/**
 * Returns the canonical staging directory, or throws without changing anything. A build deletes
 * `packages/` and `node_modules/` there, so a populated directory needs this script's marker.
 */
export function resolveStageDirectory(repoRoot: string, stageDir: string): string {
  const root = realpathSync.native(resolve(repoRoot))
  const stage = canonicalPath(stageDir)
  if (containsPath(stage, root)) {
    throw new Error(`Stage directory must not be or contain the repository root: ${stage}`)
  }
  const local = join(root, ".local")
  if (containsPath(root, stage) && (stage === local || !containsPath(local, stage))) {
    throw new Error(`Stage directory inside the repository must be below ${local}: ${stage}`)
  }
  const stat = lstatSync(stage, { throwIfNoEntry: false })
  if (stat === undefined) return stage
  if (!stat.isDirectory()) throw new Error(`Stage path is not a directory: ${stage}`)
  if (readdirSync(stage).length > 0 && readStageMarker(stage) === undefined) {
    throw new Error(`Refusing to use ${stage}: it is not empty and has no valid ${STAGE_MARKER_FILE} marker. Nothing was deleted.`)
  }
  return stage
}

/** Identifies everything a build reads from the repository's public packages. */
function publicSourceDigest(repoRoot: string, workspaces: readonly PublicWorkspace[]): string {
  const hash = createHash("sha256")
  const add = (label: string, path: string) => {
    const content = readFileSync(path)
    hash.update(`${label}\0${content.length}\0`).update(content)
  }
  for (const file of ["LICENSE", "opencode-compat.json"]) add(file, join(repoRoot, file))
  for (const ws of workspaces) {
    const files = Array.isArray(ws.manifest.files) ? ws.manifest.files.filter((entry): entry is string => typeof entry === "string") : []
    for (const path of walkRelativeFiles(ws.dir)) if (isShipped(path, files)) add(`${ws.relDir}/${path}`, join(ws.dir, path))
  }
  return hash.digest("hex")
}

/** Accepts a finished build of the current sources for reuse; throws for anything else. */
export function verifyBuiltStage(repoRoot: string, stageDir: string): string {
  const root = realpathSync.native(resolve(repoRoot))
  const stage = canonicalPath(stageDir)
  const marker = readStageMarker(stage)
  if (marker === undefined) throw new Error(`${stage} is not a public package stage; run npm run build first`)
  if (marker.sourceDigest === null) throw new Error(`${stage} holds an unfinished build; run npm run build again`)
  if (marker.sourceDigest !== publicSourceDigest(root, discoverPublicWorkspaces(root))) {
    throw new Error(`${stage} was built from different sources; run npm run build again`)
  }
  return stage
}

/**
 * Topologically orders public workspaces so every internal `@opencode-kit/*` dependency is built
 * before any workspace that imports it. Deterministic alphabetical tie-breaking; throws on cycles
 * or dependencies on non-public `@opencode-kit/*` workspaces.
 */
export function topologicalSortWorkspaces<T extends { readonly name: string; readonly manifest: Record<string, unknown> }>(
  workspaces: readonly T[],
): T[] {
  const byName = new Map<string, T>(workspaces.map(ws => [ws.name, ws]))
  const inDegree = new Map<string, number>()
  const dependents = new Map<string, string[]>()

  for (const ws of workspaces) {
    inDegree.set(ws.name, 0)
    dependents.set(ws.name, [])
  }

  for (const ws of workspaces) {
    const depNames = new Set<string>()
    for (const group of [stringDeps(ws.manifest.dependencies), stringDeps(ws.manifest.peerDependencies)]) {
      for (const depName of Object.keys(group)) {
        if (!depName.startsWith(PUBLIC_SCOPE)) continue
        if (!byName.has(depName)) {
          throw new Error(`Public workspace ${ws.name} depends on non-public workspace ${depName}`)
        }
        if (depName === ws.name) {
          throw new Error(`Public workspace ${ws.name} depends on itself`)
        }
        depNames.add(depName)
      }
    }
    for (const depName of depNames) {
      inDegree.set(ws.name, (inDegree.get(ws.name)!) + 1)
      dependents.get(depName)!.push(ws.name)
    }
  }

  const ready = [...inDegree.entries()]
    .filter(([, deg]) => deg === 0)
    .map(([name]) => name)
    .sort((a, b) => a.localeCompare(b))

  const ordered: T[] = []
  while (ready.length > 0) {
    const current = ready.shift()!
    ordered.push(byName.get(current)!)
    const nextNames = [...dependents.get(current)!].sort((a, b) => a.localeCompare(b))
    for (const dependent of nextNames) {
      const nextDegree = inDegree.get(dependent)! - 1
      inDegree.set(dependent, nextDegree)
      if (nextDegree === 0) {
        ready.push(dependent)
        ready.sort((a, b) => a.localeCompare(b))
      }
    }
  }

  if (ordered.length !== workspaces.length) {
    const remaining = workspaces
      .map(ws => ws.name)
      .filter(name => !ordered.some(item => item.name === name))
      .sort()
    throw new Error(`Dependency cycle detected among public workspaces: ${remaining.join(", ")}`)
  }

  return ordered
}

function isRawTsTarget(target: string): boolean {
  return target.endsWith(".ts") && !target.endsWith(".d.ts")
}

function replaceTsExtension(target: string, replacement: ".js" | ".d.ts"): string {
  return `${target.slice(0, -".ts".length)}${replacement}`
}

/** Rewrites top-level `exports` targets: `*.ts` becomes `{ types: "*.d.ts", default: "*.js" }`, non-TS targets stay unchanged. */
export function rewriteTopLevelExports(exportsField: unknown): unknown {
  if (typeof exportsField === "string") {
    if (isRawTsTarget(exportsField)) {
      return {
        types: replaceTsExtension(exportsField, ".d.ts"),
        default: replaceTsExtension(exportsField, ".js"),
      }
    }
    return exportsField
  }
  if (Array.isArray(exportsField)) {
    return exportsField.map(item => rewriteTopLevelExports(item))
  }
  if (isRecord(exportsField)) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(exportsField)) {
      out[key] = rewriteTopLevelExports(value)
    }
    return out
  }
  return exportsField
}

/** Rewrites `bin` string/record entries ending in `.ts` to `.js`. */
export function rewriteBinField(binField: unknown): unknown {
  if (typeof binField === "string") {
    return isRawTsTarget(binField) ? replaceTsExtension(binField, ".js") : binField
  }
  if (isRecord(binField)) {
    const out: Record<string, unknown> = {}
    for (const [cmd, target] of Object.entries(binField)) {
      out[cmd] = typeof target === "string" && isRawTsTarget(target) ? replaceTsExtension(target, ".js") : target
    }
    return out
  }
  return binField
}

/** Rewrites nested OpenCode plugin manifest `main`/`exports` string targets ending in `.ts` to `.js`. */
function rewriteNestedExportsValue(node: unknown): unknown {
  if (typeof node === "string") {
    return isRawTsTarget(node) ? replaceTsExtension(node, ".js") : node
  }
  if (Array.isArray(node)) {
    return node.map(item => rewriteNestedExportsValue(item))
  }
  if (isRecord(node)) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node)) {
      out[key] = rewriteNestedExportsValue(value)
    }
    return out
  }
  return node
}

export function rewriteNestedPluginManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = { ...manifest }
  if (typeof next.main === "string" && isRawTsTarget(next.main)) {
    next.main = replaceTsExtension(next.main, ".js")
  }
  if (next.exports !== undefined) {
    next.exports = rewriteNestedExportsValue(next.exports)
  }
  return next
}

/** Rewrites the top-level `files` array for compiled output (`.js`, `.d.ts`, `LICENSE`, optional `opencode-compat.json`, zero tests/tsconfig). */
export function rewriteTopLevelFiles(
  sourceFiles: readonly string[],
  options: { readonly includeCompatManifest: boolean },
): string[] {
  const positive: string[] = []
  const negative: string[] = []

  const pushUnique = (list: string[], entry: string) => {
    if (!list.includes(entry)) list.push(entry)
  }

  for (const rawEntry of sourceFiles) {
    const entry = toPosix(rawEntry.trim())
    if (entry === "") continue
    if (entry.startsWith("!")) {
      const pattern = entry.slice(1)
      if (pattern === "*.test.ts" || pattern === "*.system.test.ts") {
        pushUnique(negative, "!*.test.*")
        pushUnique(negative, "!*.system.test.*")
      } else if (pattern === "**/*.test.ts" || pattern === "**/*.system.test.ts") {
        pushUnique(negative, "!**/*.test.*")
        pushUnique(negative, "!**/*.system.test.*")
      } else if (pattern === "synthetic-site.ts") {
        pushUnique(negative, "!synthetic-site.*")
      } else {
        pushUnique(negative, entry)
      }
      continue
    }

    if (entry === "*.ts") {
      pushUnique(positive, "*.js")
      pushUnique(positive, "*.d.ts")
    } else if (isRawTsTarget(entry)) {
      pushUnique(positive, replaceTsExtension(entry, ".js"))
      pushUnique(positive, replaceTsExtension(entry, ".d.ts"))
    } else {
      pushUnique(positive, entry)
    }
  }

  if (options.includeCompatManifest) {
    pushUnique(positive, "opencode-compat.json")
  }
  pushUnique(positive, "README.md")
  pushUnique(positive, "LICENSE")

  // Ensure every compiled package explicitly excludes test/tsconfig files after all positive globs.
  pushUnique(negative, "!*.test.*")
  pushUnique(negative, "!**/*.test.*")
  pushUnique(negative, "!**/*.system.test.*")
  pushUnique(negative, "!tsconfig*.json")
  pushUnique(negative, "!**/tsconfig*.json")

  return [...positive, ...negative]
}

export function rewriteTopLevelManifest(
  manifest: Record<string, unknown>,
  options: { readonly includeCompatManifest: boolean },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...manifest }
  if (next.exports !== undefined) {
    next.exports = rewriteTopLevelExports(next.exports)
  }
  if (next.bin !== undefined) {
    next.bin = rewriteBinField(next.bin)
  }
  if (Array.isArray(next.files) && next.files.every((entry): entry is string => typeof entry === "string")) {
    next.files = rewriteTopLevelFiles(next.files, options)
  }
  return next
}

function collectBinTargets(binField: unknown): string[] {
  if (typeof binField === "string") return [binField]
  if (!isRecord(binField)) return []
  return Object.values(binField).filter((value): value is string => typeof value === "string")
}

function formatTsDiagnostics(diagnostics: readonly ts.Diagnostic[], currentDir: string): string {
  const host: ts.FormatDiagnosticsHost = {
    getCurrentDirectory: () => currentDir,
    getCanonicalFileName: fileName => fileName,
    getNewLine: () => "\n",
  }
  return ts.formatDiagnostics(diagnostics, host).trim()
}

function setupStageNodeModules(repoRoot: string, stageDir: string): string {
  const repoNodeModules = join(repoRoot, "node_modules")
  if (!existsSync(repoNodeModules) || !statSync(repoNodeModules).isDirectory()) {
    throw new Error(`Repository node_modules not found at ${repoNodeModules}; run npm ci first`)
  }
  const stageNodeModules = join(stageDir, "node_modules")
  rmSync(stageNodeModules, { recursive: true, force: true })
  mkdirSync(stageNodeModules, { recursive: true })

  for (const entry of readdirSync(repoNodeModules, { withFileTypes: true })) {
    if (entry.name === "@opencode-kit" || entry.name === ".bin") continue
    const source = join(repoNodeModules, entry.name)
    const linkPath = join(stageNodeModules, entry.name)
    const stat = lstatSync(source)
    const linkType = stat.isDirectory() ? (process.platform === "win32" ? "junction" : "dir") : "file"
    symlinkSync(source, linkPath, linkType)
  }

  mkdirSync(join(stageNodeModules, "@opencode-kit"), { recursive: true })
  return stageNodeModules
}

function linkBuiltWorkspace(stageNodeModules: string, slug: string, stagedPkgDir: string): void {
  const linkPath = join(stageNodeModules, "@opencode-kit", slug)
  rmSync(linkPath, { recursive: true, force: true })
  symlinkSync(stagedPkgDir, linkPath, process.platform === "win32" ? "junction" : "dir")
}

function compileStagedPackage(stagedPkgDir: string, tsFiles: readonly string[], packageName: string): void {
  if (tsFiles.length === 0) return

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    rewriteRelativeImportExtensions: true,
    declaration: true,
    emitDeclarationOnly: false,
    noEmit: false,
    strict: true,
    skipLibCheck: true,
    types: ["node"],
    rootDir: stagedPkgDir,
    outDir: stagedPkgDir,
  }

  const host = ts.createCompilerHost(compilerOptions)
  host.getCurrentDirectory = () => stagedPkgDir

  const program = ts.createProgram([...tsFiles], compilerOptions, host)
  const preEmitDiagnostics = ts.getPreEmitDiagnostics(program)
  const preEmitErrors = preEmitDiagnostics.filter(d => d.category === ts.DiagnosticCategory.Error)
  if (preEmitErrors.length > 0) {
    throw new Error(`TypeScript compile failed for ${packageName}:\n${formatTsDiagnostics(preEmitErrors, stagedPkgDir)}`)
  }

  const emitResult = program.emit()
  const emitErrors = emitResult.diagnostics.filter(d => d.category === ts.DiagnosticCategory.Error)
  if (emitResult.emitSkipped || emitErrors.length > 0) {
    const detail = emitErrors.length > 0 ? formatTsDiagnostics(emitErrors, stagedPkgDir) : "emitSkipped=true"
    throw new Error(`TypeScript emit failed for ${packageName}:\n${detail}`)
  }

  for (const sourceTs of tsFiles) {
    const jsPath = replaceTsExtension(sourceTs, ".js")
    const dtsPath = replaceTsExtension(sourceTs, ".d.ts")
    if (!existsSync(jsPath)) {
      throw new Error(`${packageName}: expected compiled JS file missing: ${jsPath}`)
    }
    if (!existsSync(dtsPath)) {
      throw new Error(`${packageName}: expected compiled declaration file missing: ${dtsPath}`)
    }
    unlinkSync(sourceTs)
  }
}

/**
 * Stages and compiles all public `@opencode-kit/*` workspaces into `<stageDir>/packages/<slug>`
 * as plain ESM `.js` + `.d.ts` packages ready for `npm pack`.
 */
export async function buildPublicPackages(
  repoRoot: string,
  stageDir: string,
): Promise<BuildPublicPackagesResult> {
  const startedAt = Date.now()
  const resolvedRoot = realpathSync.native(resolve(repoRoot))
  const resolvedStage = resolveStageDirectory(resolvedRoot, stageDir)

  const rootLicense = join(resolvedRoot, "LICENSE")
  if (!existsSync(rootLicense) || !statSync(rootLicense).isFile()) {
    throw new Error(`Root MIT LICENSE file not found: ${rootLicense}`)
  }
  const rootCompat = join(resolvedRoot, "opencode-compat.json")
  if (!existsSync(rootCompat) || !statSync(rootCompat).isFile()) {
    throw new Error(`Root opencode-compat.json not found: ${rootCompat}`)
  }

  const sourceWorkspaces = discoverPublicWorkspaces(resolvedRoot)
  if (sourceWorkspaces.length === 0) {
    throw new Error(`No public workspaces (private !== true) found under ${join(resolvedRoot, "packages")}`)
  }
  const ordered = topologicalSortWorkspaces(sourceWorkspaces)

  const sourceDigest = publicSourceDigest(resolvedRoot, sourceWorkspaces)

  mkdirSync(resolvedStage, { recursive: true })
  writeStageMarker(resolvedStage, null)
  const stagedPackagesRoot = join(resolvedStage, "packages")
  rmSync(stagedPackagesRoot, { recursive: true, force: true })
  mkdirSync(stagedPackagesRoot, { recursive: true })

  const stageNodeModules = setupStageNodeModules(resolvedRoot, resolvedStage)
  const built: BuiltPublicPackage[] = []

  try {
    for (const ws of ordered) {
      const stagedPkgDir = join(stagedPackagesRoot, ws.slug)
      mkdirSync(stagedPkgDir, { recursive: true })

      const rawFiles = ws.manifest.files
      if (!Array.isArray(rawFiles) || rawFiles.length === 0 || !rawFiles.every((entry): entry is string => typeof entry === "string")) {
        throw new Error(`${ws.relDir}/package.json: explicit non-empty string[] "files" field required`)
      }

      const present = walkRelativeFiles(ws.dir)
      const shipped = present.filter(relPath => isShipped(relPath, rawFiles))
      for (const relPath of shipped) {
        if (FORBIDDEN_SHIPPED_PATTERN.test(relPath)) {
          throw new Error(`${ws.name}: forbidden source file matched by files list: ${relPath}`)
        }
        const dest = join(stagedPkgDir, relPath)
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(join(ws.dir, relPath), dest)
      }

      // Copy root MIT LICENSE into every public package.
      copyFileSync(rootLicense, join(stagedPkgDir, "LICENSE"))

      // Bundle root opencode-compat.json inside @opencode-kit/core so installed consumers resolve it cleanly.
      const includeCompatManifest = ws.name === "@opencode-kit/core"
      if (includeCompatManifest) {
        copyFileSync(rootCompat, join(stagedPkgDir, "opencode-compat.json"))
      }

      // Collect all staged `.ts` files (excluding `.d.ts` and `gui/**`) and compile to `.js` + `.d.ts`.
      const stagedRelative = walkRelativeFiles(stagedPkgDir)
      const tsFiles = stagedRelative
        .filter(relPath => isRawTsTarget(relPath) && !relPath.startsWith("gui/") && !relPath.includes("/gui/"))
        .map(relPath => join(stagedPkgDir, relPath))

      compileStagedPackage(stagedPkgDir, tsFiles, ws.name)

      // Rewrite top-level package.json.
      const rewrittenTop = rewriteTopLevelManifest(ws.manifest, { includeCompatManifest })
      writeFileSync(join(stagedPkgDir, "package.json"), `${JSON.stringify(rewrittenTop, null, 2)}\n`, "utf8")

      // Ensure bin scripts start with #!/usr/bin/env node and are executable (0o755).
      const binFiles: string[] = []
      for (const target of collectBinTargets(rewrittenTop.bin)) {
        const normalizedTarget = pathPosix.normalize(toPosix(target)).replace(/^\.\//, "")
        const binFullPath = join(stagedPkgDir, normalizedTarget)
        if (!existsSync(binFullPath)) {
          throw new Error(`${ws.name}: compiled bin target missing: ${normalizedTarget}`)
        }
        const content = readFileSync(binFullPath, "utf8")
        if (!content.startsWith("#!/usr/bin/env node\n")) {
          writeFileSync(binFullPath, `#!/usr/bin/env node\n${content.replace(/^#![^\n]*\r?\n/, "")}`, "utf8")
        }
        chmodSync(binFullPath, 0o755)
        binFiles.push(normalizedTarget)
      }

      // Rewrite nested OpenCode plugin manifests (main/exports .ts -> .js).
      const rewrittenNestedManifests: string[] = []
      for (const relPath of walkRelativeFiles(stagedPkgDir)) {
        if (relPath === "package.json" || basename(relPath) !== "package.json") continue
        const nestedPath = join(stagedPkgDir, relPath)
        const parsedNested: unknown = JSON.parse(readFileSync(nestedPath, "utf8"))
        if (!isRecord(parsedNested)) {
          throw new Error(`${ws.name}: nested manifest ${relPath} must be a JSON object`)
        }
        const rewrittenNested = rewriteNestedPluginManifest(parsedNested)
        writeFileSync(nestedPath, `${JSON.stringify(rewrittenNested, null, 2)}\n`, "utf8")
        rewrittenNestedManifests.push(relPath)
      }

      // Verify zero raw `.ts` (non-`.d.ts`) files remain in the staged package.
      const remainingRawTs = walkRelativeFiles(stagedPkgDir).filter(relPath => isRawTsTarget(relPath))
      if (remainingRawTs.length > 0) {
        throw new Error(`${ws.name}: uncompiled raw .ts file(s) remained in staged package: ${remainingRawTs.join(", ")}`)
      }

      // Link this built package into <stageDir>/node_modules/@opencode-kit/<slug> so downstream
      // packages in topological order resolve its emitted `.d.ts` and rewritten `exports`.
      linkBuiltWorkspace(stageNodeModules, ws.slug, stagedPkgDir)

      built.push({
        name: ws.name,
        slug: ws.slug,
        version: ws.version,
        sourceDir: ws.dir,
        stagedDir: stagedPkgDir,
        compiledFiles: tsFiles.length,
        rewrittenNestedManifests,
        binFiles,
      })
    }
  } finally {
    rmSync(stageNodeModules, { recursive: true, force: true })
  }
  writeStageMarker(resolvedStage, sourceDigest)

  return {
    repoRoot: resolvedRoot,
    stageDir: resolvedStage,
    packagesDir: stagedPackagesRoot,
    durationMs: Date.now() - startedAt,
    packages: built,
  }
}

async function main(): Promise<void> {
  let options: BuildPublicPackagesCliOptions
  try {
    options = parseBuildArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${BUILD_PUBLIC_PACKAGES_USAGE}`)
    process.exitCode = 2
    return
  }

  if (options.help) {
    process.stdout.write(`${BUILD_PUBLIC_PACKAGES_USAGE}\n`)
    return
  }

  const result = await buildPublicPackages(options.root, options.out)
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    const totalFiles = result.packages.reduce((sum, pkg) => sum + pkg.compiledFiles, 0)
    process.stdout.write(
      `Built ${result.packages.length} public package(s) (${totalFiles} TypeScript module(s)) in ${result.durationMs}ms -> ${result.packagesDir}\n`,
    )
  }
}

if (import.meta.main) {
  await main()
}
