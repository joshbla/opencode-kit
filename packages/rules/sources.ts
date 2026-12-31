// Strict frontmatter parser, deterministic Layer 1/2 rule loader,
// and safe local-rules resolution (`machine-local.md` vs legacy `machine-rules.md`).

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  containsReservedFragmentMarker,
  isValidFragmentId,
  isValidInstructionScope,
  type InstructionFragment,
  type InstructionScope,
} from "@opencode-kit/core/instruction-fragments"

export type RuleLayer = "core" | "personal"

export type ParsedRuleSource = {
  readonly scope: InstructionScope
  readonly body: string
}

export type LoadedRuleLayer = {
  readonly layer: RuleLayer
  readonly fragments: readonly InstructionFragment[]
  readonly sources: readonly string[]
}

export type LoadedRuleLayers = {
  readonly coreFragments: readonly InstructionFragment[]
  readonly personalFragments: readonly InstructionFragment[]
  readonly coreSources: readonly string[]
  readonly personalSources: readonly string[]
}

export type LocalMachineRulesKind = "local" | "legacy" | "none"

export type ResolvedLocalMachineRules = {
  readonly kind: LocalMachineRulesKind
  readonly path: string | null
  readonly legacyPath: string | null
  readonly text: string | null
}

const FRONTMATTER_KEY_VALUE = /^([a-zA-Z0-9_-]+):\s*(.+?)\s*$/

/**
 * Strictly parses `---` frontmatter containing only `scope: all | primary | subagent`
 * (no YAML parser dependency) and validates the body is non-empty and free of reserved fence markers.
 */
export function parseRuleSource(raw: string, sourceLabel: string): ParsedRuleSource {
  // Some Windows editors save a UTF-8 byte order mark.
  const normalized = raw.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n")
  if (normalized.includes("\r")) {
    throw new Error(`${sourceLabel}: contains a bare carriage return (CR)`)
  }
  const lines = normalized.split("\n")
  if (lines[0] !== "---") {
    throw new Error(`${sourceLabel}: missing opening frontmatter delimiter (---)`)
  }

  let closingIndex = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === "---") {
      closingIndex = i
      break
    }
  }
  if (closingIndex === -1) {
    throw new Error(`${sourceLabel}: unclosed frontmatter block (missing closing ---)`)
  }

  let scope: InstructionScope | undefined
  for (let i = 1; i < closingIndex; i += 1) {
    const line = lines[i]
    if (line.trim() === "") continue
    const match = FRONTMATTER_KEY_VALUE.exec(line)
    if (match === null) {
      throw new Error(`${sourceLabel}: invalid frontmatter line ${i + 1}: ${line}`)
    }
    const [, key, value] = match
    if (key !== "scope") {
      throw new Error(`${sourceLabel}: unsupported frontmatter key "${key}" (only "scope" is allowed)`)
    }
    if (scope !== undefined) {
      throw new Error(`${sourceLabel}: duplicate frontmatter key "scope"`)
    }
    if (!isValidInstructionScope(value)) {
      throw new Error(`${sourceLabel}: invalid scope "${value}" (expected all, primary, or subagent)`)
    }
    scope = value
  }

  if (scope === undefined) {
    throw new Error(`${sourceLabel}: frontmatter must specify scope (all, primary, or subagent)`)
  }

  const body = lines.slice(closingIndex + 1).join("\n").trim()
  if (body === "") {
    throw new Error(`${sourceLabel}: rule body must be non-empty`)
  }
  const marker = containsReservedFragmentMarker(body)
  if (marker !== undefined) {
    throw new Error(`${sourceLabel}: rule body contains reserved marker "${marker}"`)
  }
  return { scope, body }
}

/**
 * Derives a deterministic fragment ID from a rule filename by stripping `.md` and any
 * leading numeric ordering prefix (`01-execution.md` -> `core.execution`).
 */
export function deriveRuleFragmentId(layer: RuleLayer, filename: string): string {
  if (!filename.endsWith(".md")) {
    throw new Error(`Rule source "${filename}" must end with .md`)
  }
  const withoutExtension = filename.slice(0, -3)
  const stripped = withoutExtension.replace(/^\d+-/, "")
  const id = `${layer}.${stripped}`
  if (stripped === "" || !isValidFragmentId(id)) {
    throw new Error(`Rule source "${filename}" produces invalid fragment id "${id}"`)
  }
  return id
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Loads all `.md` rule files in a single layer directory in deterministic sorted filename order. */
export function loadRuleLayer(dir: string, layer: RuleLayer): LoadedRuleLayer {
  const dirStat = lstatSync(dir, { throwIfNoEntry: false })
  if (dirStat === undefined) {
    throw new Error(`Rule layer directory does not exist: ${dir}`)
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Rule layer path must be a real directory, not a symlink or file: ${dir}`)
  }

  const filenames = readdirSync(dir)
    .filter(name => name.endsWith(".md"))
    .sort(compareCodePoints)

  const fragments: InstructionFragment[] = []
  const sources: string[] = []
  const seenIds = new Set<string>()

  for (const filename of filenames) {
    const filePath = join(dir, filename)
    const stat = lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to read rule source ${filePath}: must be a regular file, not a symlink or directory`)
    }
    const id = deriveRuleFragmentId(layer, filename)
    if (seenIds.has(id)) {
      throw new Error(`Duplicate rule fragment id "${id}" in ${dir} (from ${filename})`)
    }
    seenIds.add(id)
    const raw = readFileSync(filePath, "utf8")
    const { scope, body } = parseRuleSource(raw, filePath)
    fragments.push({ id, scope, text: body })
    sources.push(filePath)
  }

  return { layer, fragments, sources }
}

export type LoadRuleLayersOptions = {
  readonly rulesDir?: string
  readonly coreRulesDir?: string
  readonly personalRulesDir?: string
}

/** Loads Layer 1 (`rules/core/*.md`) and Layer 2 (`rules/personal/*.md`) from a single rules root or split layer directories. */
export function loadRuleLayers(rulesRootDirOrOptions: string | LoadRuleLayersOptions): LoadedRuleLayers {
  let coreDir: string
  let personalDir: string
  if (typeof rulesRootDirOrOptions === "string") {
    coreDir = join(rulesRootDirOrOptions, "core")
    personalDir = join(rulesRootDirOrOptions, "personal")
  } else {
    const { rulesDir, coreRulesDir, personalRulesDir } = rulesRootDirOrOptions
    if (coreRulesDir !== undefined) {
      coreDir = coreRulesDir
    } else if (rulesDir !== undefined) {
      coreDir = join(rulesDir, "core")
    } else {
      throw new Error("loadRuleLayers requires either rulesDir or coreRulesDir")
    }
    if (personalRulesDir !== undefined) {
      personalDir = personalRulesDir
    } else if (rulesDir !== undefined) {
      personalDir = join(rulesDir, "personal")
    } else {
      throw new Error("loadRuleLayers requires either rulesDir or personalRulesDir")
    }
  }
  const core = loadRuleLayer(coreDir, "core")
  const personal = loadRuleLayer(personalDir, "personal")
  return {
    coreFragments: core.fragments,
    personalFragments: personal.fragments,
    coreSources: core.sources,
    personalSources: personal.sources,
  }
}

function canonicalPath(filePath: string): string {
  const absolute = resolve(filePath)
  try {
    return realpathSync.native(absolute)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code
    const parent = dirname(absolute)
    if (code !== "ENOENT" || parent === absolute) throw error
    return join(canonicalPath(parent), basename(absolute))
  }
}

function isWithin(targetPath: string, directory: string): boolean {
  const rel = relative(directory, targetPath)
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function assertOutsideSecrets(targetPath: string, configDir: string): void {
  const lexicalSecrets = resolve(join(configDir, "secrets"))
  const secretsDirs = [lexicalSecrets, canonicalPath(lexicalSecrets)]
  const candidates = [resolve(targetPath), canonicalPath(targetPath)]
  for (const candidate of candidates) {
    if (secretsDirs.some(dir => isWithin(candidate, dir))) {
      throw new Error(`Refusing to read path inside secrets directory: ${targetPath}`)
    }
  }
}

function inspectRegularFile(filePath: string, configDir: string): "missing" | "regular" {
  const stat = lstatSync(filePath, { throwIfNoEntry: false })
  if (stat === undefined) return "missing"
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to read ${filePath}: symbolic links are not allowed`)
  }
  if (!stat.isFile()) {
    throw new Error(`Refusing to read ${filePath}: must be a regular file, not a directory or special file`)
  }
  assertOutsideSecrets(filePath, configDir)
  return "regular"
}

/**
 * Safely resolves local machine instructions without auto-stripping legacy `machine-rules.md`.
 * Precedence: `<configDir>/machine-local.md` (modular), then `<configDir>/machine-rules.md` (legacy),
 * then `<checkoutDir>/machine-rules.md` (legacy). Rejects symlinks, directories, and paths inside secrets.
 */
export function resolveLocalMachineRules(
  configDir: string,
  checkoutDir?: string,
): ResolvedLocalMachineRules {
  const localPath = join(configDir, "machine-local.md")
  const legacyCandidates = [
    join(configDir, "machine-rules.md"),
    ...(checkoutDir !== undefined ? [join(checkoutDir, "machine-rules.md")] : []),
  ]

  const localState = inspectRegularFile(localPath, configDir)
  if (localState === "regular") {
    const text = readFileSync(localPath, "utf8")
    let legacyPath: string | null = null
    for (const candidate of legacyCandidates) {
      const stat = lstatSync(candidate, { throwIfNoEntry: false })
      if (stat !== undefined) {
        legacyPath = candidate
        break
      }
    }
    return { kind: "local", path: localPath, legacyPath, text }
  }

  for (const candidate of legacyCandidates) {
    const state = inspectRegularFile(candidate, configDir)
    if (state === "regular") {
      const text = readFileSync(candidate, "utf8")
      return { kind: "legacy", path: candidate, legacyPath: candidate, text }
    }
  }

  return { kind: "none", path: null, legacyPath: null, text: null }
}
