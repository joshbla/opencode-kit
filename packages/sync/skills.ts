// Cross-platform skills sync supporting POSIX symlinks, Windows NTFS junctions,
// and hash-checked copy fallback with local-modification protection.

import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { resolveXdgPaths } from "@opencode-kit/core/runtime"
import { resolveSupportedPlatform, type SupportedPlatform } from "./cli-shims.ts"
import { renameWithRetrySync, sameHostPath } from "./state.ts"

export const MANAGED_SKILL_MARKER = ".opencode-skill-managed.json"
export const SKILL_MANAGED_BY = "oc-sync"
const SKILL_ENTRY_FILE = "SKILL.md"
const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const JUNCTION_FALLBACK_CODES = new Set(["EPERM", "ENOTSUP", "EINVAL", "EXDEV"])
const COPY_HASH_IGNORE = new Set([MANAGED_SKILL_MARKER])

export interface ManagedSkillMarker {
  /** The installer that wrote it. Earlier versions used another name, so any name is accepted. */
  readonly managedBy: string
  readonly skill: string
  readonly sourceDir: string
  readonly contentSha256: string
}

export type SkillSyncMode = "symlink" | "junction" | "copy"

export type SkillSyncStatus =
  | "linked"
  | "copied"
  | "updated"
  | "up-to-date"
  | "missing-source"
  | "locally-modified"
  | "conflict"

export type SkillCheckStatus =
  | "up-to-date"
  | "missing"
  | "stale"
  | "missing-source"
  | "locally-modified"
  | "conflict"

export type SkillUninstallStatus =
  | "removed"
  | "absent"
  | "locally-modified"
  | "conflict"

export interface SkillSyncEntry {
  readonly name: string
  readonly status: SkillSyncStatus
  readonly mode: SkillSyncMode | null
  readonly sourceDir: string
  readonly destPath: string
  readonly sourceSha256: string | null
  readonly detail: string
}

export interface SkillCheckEntry {
  readonly name: string
  readonly status: SkillCheckStatus
  readonly mode: SkillSyncMode | null
  readonly sourceDir: string
  readonly destPath: string
  readonly sourceSha256: string | null
  readonly destSha256: string | null
  readonly detail: string
}

export interface SkillUninstallEntry {
  readonly name: string
  readonly status: SkillUninstallStatus
  readonly mode: SkillSyncMode | null
  readonly destPath: string
  readonly detail: string
}

export interface SkillsSyncResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly configDir: string
  readonly skillsDir: string
  readonly skills: readonly SkillSyncEntry[]
}

export interface SkillsCheckResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly configDir: string
  readonly skillsDir: string
  readonly skills: readonly SkillCheckEntry[]
}

export interface SkillsUninstallResult {
  readonly ok: boolean
  readonly platform: SupportedPlatform
  readonly checkoutDir: string
  readonly configDir: string
  readonly skillsDir: string
  readonly skills: readonly SkillUninstallEntry[]
}

export interface SkillsSyncOptions {
  readonly checkoutDir: string
  /** Root containing public `skills/` (defaults to `checkoutDir`). Ignored when `skillsSourceDir` is set. */
  readonly toolkitDir?: string
  /** Explicit directory containing `<skill>/SKILL.md` folders (defaults to `join(toolkitDir ?? checkoutDir, "skills")`). */
  readonly skillsSourceDir?: string
  readonly configDir: string
  readonly skills?: readonly string[]
  readonly platform?: SupportedPlatform
  readonly createJunction?: (sourceDir: string, destPath: string) => void
  /** Exact legacy `managedBy` strings accepted alongside `SKILL_MANAGED_BY`. */
  readonly legacyManagedBy?: readonly string[]
  /** Absolute previous source roots whose links and unmodified managed copies may migrate to the current source. They need not exist. */
  readonly legacySourceDirs?: readonly string[]
}

function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function assertAbsolutePath(value: string, label: string): void {
  if (value === "" || /[\0\r\n]/.test(value) || !isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: ${JSON.stringify(value)}`)
  }
}

export function validateSkillName(name: string): string {
  if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\\") || !SKILL_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid skill name ${JSON.stringify(name)}: must match ${SKILL_NAME_PATTERN.source} with no path separators.`)
  }
  return name
}

function assertValidSourceSkillDir(sourceDir: string): { ok: true } | { ok: false; reason: string } {
  const dirStat = lstatSync(sourceDir, { throwIfNoEntry: false })
  if (dirStat === undefined) {
    return { ok: false, reason: `Source skill directory does not exist: ${sourceDir}` }
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { ok: false, reason: `Source skill path is not a regular directory: ${sourceDir}` }
  }
  const skillMdPath = join(sourceDir, SKILL_ENTRY_FILE)
  const skillMdStat = lstatSync(skillMdPath, { throwIfNoEntry: false })
  if (skillMdStat === undefined || skillMdStat.isSymbolicLink() || !skillMdStat.isFile()) {
    return { ok: false, reason: `Source skill is missing regular ${SKILL_ENTRY_FILE}: ${skillMdPath}` }
  }
  return { ok: true }
}

function resolveSkillsSourceRoot(
  options: Pick<SkillsSyncOptions, "checkoutDir" | "toolkitDir" | "skillsSourceDir">,
): string {
  if (options.skillsSourceDir !== undefined) {
    assertAbsolutePath(options.skillsSourceDir, "skillsSourceDir")
    return options.skillsSourceDir
  }
  if (options.toolkitDir !== undefined) {
    assertAbsolutePath(options.toolkitDir, "toolkitDir")
    return join(options.toolkitDir, "skills")
  }
  return join(options.checkoutDir, "skills")
}

function assertSafeSkillsSourceRoot(root: string): { root: string; exists: boolean } {
  const rootStat = lstatSync(root, { throwIfNoEntry: false })
  if (rootStat === undefined) return { root, exists: false }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Checkout skills path is not a regular directory: ${root}`)
  }
  return { root, exists: true }
}

export function discoverCheckoutSkills(checkoutDir: string, skillsSourceDir?: string): readonly string[] {
  assertAbsolutePath(checkoutDir, "checkoutDir")
  const sourceRoot = skillsSourceDir !== undefined ? skillsSourceDir : join(checkoutDir, "skills")
  if (skillsSourceDir !== undefined) assertAbsolutePath(skillsSourceDir, "skillsSourceDir")
  const { root, exists } = assertSafeSkillsSourceRoot(sourceRoot)
  if (!exists) return []

  const discovered: string[] = []
  const names = readdirSync(root).sort(compareCodepoints)
  for (const name of names) {
    if (name === ".DS_Store" || name.startsWith(".")) continue
    validateSkillName(name)
    const dir = join(root, name)
    if (assertValidSourceSkillDir(dir).ok) {
      discovered.push(name)
    }
  }
  return discovered
}

export interface HashDirectoryOptions {
  readonly ignoreNames?: ReadonlySet<string>
}

const UTF8_STRICT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Normalizes CRLF to LF for valid UTF-8 text files so hashes match across git autocrlf checkouts; binary files stay raw. */
function normalizeBytesForHash(bytes: Buffer): Buffer {
  if (bytes.includes(0)) return bytes
  try {
    const decoded = UTF8_STRICT_DECODER.decode(bytes)
    if (!decoded.includes("\r\n")) return bytes
    return Buffer.from(decoded.replaceAll("\r\n", "\n"), "utf8")
  } catch {
    return bytes
  }
}

export function hashDirectory(dirPath: string, options: HashDirectoryOptions = {}): string {
  assertAbsolutePath(dirPath, "dirPath")
  const rootStat = lstatSync(dirPath, { throwIfNoEntry: false })
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Cannot hash non-directory or symlink path: ${dirPath}`)
  }

  const hash = createHash("sha256")
  const ignoreNames = options.ignoreNames

  const walk = (currentAbs: string, currentRel: string): void => {
    const entries = readdirSync(currentAbs).sort(compareCodepoints)
    for (const entry of entries) {
      if (entry === ".DS_Store") continue
      if (ignoreNames !== undefined && ignoreNames.has(entry)) continue
      const entryAbs = join(currentAbs, entry)
      const entryRel = currentRel === "" ? entry : `${currentRel}/${entry}`
      const st = lstatSync(entryAbs)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to hash symlink inside skill directory: ${entryAbs}`)
      }
      if (st.isDirectory()) {
        hash.update(`dir\0${entryRel}\n`)
        walk(entryAbs, entryRel)
      } else if (st.isFile()) {
        const bytes = normalizeBytesForHash(readFileSync(entryAbs))
        hash.update(`file\0${entryRel}\0${bytes.length}\0`)
        hash.update(bytes)
        hash.update("\n")
      } else {
        throw new Error(`Unsupported filesystem entry inside skill directory: ${entryAbs}`)
      }
    }
  }

  walk(dirPath, "")
  return hash.digest("hex")
}

/** Canonicalizes the longest existing part of a directory path, so a deleted folder can still be compared. */
function canonicalizeMissingDir(dir: string): string {
  try {
    return realpathSync.native(dir)
  } catch {
    const parent = dirname(dir)
    return parent === dir ? dir : join(canonicalizeMissingDir(parent), basename(dir))
  }
}

/** Whether `path` is exactly `<legacySourceDir>/<skillName>` for a configured root. Neither path needs to exist. */
export function matchesLegacySkillSource(
  path: string,
  skillName: string,
  legacySourceDirs: readonly string[] | undefined,
  platform: SupportedPlatform,
): boolean {
  if (legacySourceDirs === undefined || !isAbsolute(path)) return false
  // Only the parent is canonicalized: following the last component could match a folder the legacy source merely links to.
  const key = (value: string): string => {
    const resolved = resolve(value)
    const canonical = join(canonicalizeMissingDir(dirname(resolved)), basename(resolved))
    return platform === "win32" ? canonical.toLowerCase() : canonical
  }
  const actual = key(path)
  return legacySourceDirs.some((root) => {
    assertAbsolutePath(root, "legacySourceDirs")
    return key(join(root, skillName)) === actual
  })
}

function copyDirectoryRecursive(sourceDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true })
  const entries = readdirSync(sourceDir).sort(compareCodepoints)
  for (const entry of entries) {
    if (entry === ".DS_Store" || entry === MANAGED_SKILL_MARKER) continue
    const srcAbs = join(sourceDir, entry)
    const dstAbs = join(destDir, entry)
    const st = lstatSync(srcAbs)
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to copy symlink inside skill directory: ${srcAbs}`)
    }
    if (st.isDirectory()) {
      copyDirectoryRecursive(srcAbs, dstAbs)
    } else if (st.isFile()) {
      copyFileSync(srcAbs, dstAbs)
    } else {
      throw new Error(`Unsupported filesystem entry inside skill directory: ${srcAbs}`)
    }
  }
}

function isAcceptedSkillOwner(managedBy: string, legacyManagedBy: readonly string[] = []): boolean {
  return managedBy === SKILL_MANAGED_BY || legacyManagedBy.includes(managedBy)
}

export function hasSkillOwnershipMarker(destDir: string, legacyManagedBy: readonly string[] = []): boolean {
  return readManagedMarker(destDir, legacyManagedBy) !== undefined
}

function readManagedMarker(destDir: string, legacyManagedBy: readonly string[] = []): ManagedSkillMarker | undefined {
  const markerPath = join(destDir, MANAGED_SKILL_MARKER)
  const st = lstatSync(markerPath, { throwIfNoEntry: false })
  if (st === undefined || st.isSymbolicLink() || !st.isFile()) return undefined
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Partial<ManagedSkillMarker> | null
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      typeof parsed.managedBy !== "string" ||
      !isAcceptedSkillOwner(parsed.managedBy, legacyManagedBy) ||
      typeof parsed.skill !== "string" ||
      typeof parsed.sourceDir !== "string" ||
      typeof parsed.contentSha256 !== "string" ||
      !SHA256_HEX.test(parsed.contentSha256)
    ) {
      return undefined
    }
    return parsed as ManagedSkillMarker
  } catch {
    return undefined
  }
}

/** Makes a verified managed directory tree writable so read-only files can be cleaned up on Windows/POSIX. */
function makeTreeWritable(targetPath: string): void {
  const st = lstatSync(targetPath, { throwIfNoEntry: false })
  if (st === undefined || st.isSymbolicLink()) return
  if (st.isDirectory()) {
    try {
      chmodSync(targetPath, 0o700)
    } catch {
      // Best-effort before descending.
    }
    for (const entry of readdirSync(targetPath)) {
      makeTreeWritable(join(targetPath, entry))
    }
    return
  }
  try {
    chmodSync(targetPath, 0o600)
  } catch {
    // Best-effort.
  }
}

/** Removes a symlink or Windows NTFS junction itself without touching its target. */
function removeLinkPath(targetPath: string): void {
  if (process.platform === "win32") {
    try {
      rmdirSync(targetPath)
      return
    } catch (error) {
      const code = errorCode(error)
      if (code !== "ENOTDIR" && code !== "EINVAL") throw error
    }
  }
  unlinkSync(targetPath)
}

/** Removes a verified managed directory copy, clearing read-only attributes if needed. */
function removeManagedDirectory(targetPath: string): void {
  try {
    rmSync(targetPath, { recursive: true, force: true })
  } catch (error) {
    const code = errorCode(error)
    if (code !== "EPERM" && code !== "EACCES") throw error
    makeTreeWritable(targetPath)
    rmSync(targetPath, { recursive: true, force: true })
  }
}

/** Removes a link itself, never what it points to, or a whole directory. */
function removeLinkOrDirectory(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false })
  if (st === undefined) return
  if (st.isSymbolicLink()) removeLinkPath(path)
  else removeManagedDirectory(path)
}

function swapIntoPlace(stagedPath: string, destPath: string, backupPath: string): void {
  renameWithRetrySync(destPath, backupPath)
  try {
    renameWithRetrySync(stagedPath, destPath)
  } catch (swapError) {
    renameWithRetrySync(backupPath, destPath)
    throw swapError
  }
  removeLinkOrDirectory(backupPath)
}

/** Replaces an owned link or copy with a new link. If `createLink` throws, the destination is untouched. */
function replaceWithLink(
  skillsDir: string,
  destPath: string,
  skillName: string,
  createLink: (path: string) => void,
): void {
  const suffix = `${process.pid}.${randomBytes(4).toString("hex")}`
  const stagedPath = join(skillsDir, `.${skillName}.staged.${suffix}`)
  try {
    createLink(stagedPath)
    if (process.platform !== "win32" && lstatSync(destPath).isSymbolicLink()) {
      renameWithRetrySync(stagedPath, destPath)
    } else {
      // Windows cannot rename over a junction, and no platform can rename a link over a directory.
      swapIntoPlace(stagedPath, destPath, join(skillsDir, `.${skillName}.prev.${suffix}`))
    }
  } catch (error) {
    removeLinkOrDirectory(stagedPath)
    throw error
  }
}

function writeManagedCopy(
  skillsDir: string,
  destPath: string,
  skillName: string,
  sourceDir: string,
  contentSha256: string,
  replacingExisting: boolean,
): void {
  const suffix = `${process.pid}.${randomBytes(4).toString("hex")}`
  const stagedPath = join(skillsDir, `.${skillName}.staged.${suffix}`)
  const backupPath = join(skillsDir, `.${skillName}.prev.${suffix}`)

  try {
    copyDirectoryRecursive(sourceDir, stagedPath)
    const marker: ManagedSkillMarker = {
      managedBy: SKILL_MANAGED_BY,
      skill: skillName,
      sourceDir,
      contentSha256,
    }
    writeFileSync(join(stagedPath, MANAGED_SKILL_MARKER), `${JSON.stringify(marker, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    })

    if (replacingExisting) {
      swapIntoPlace(stagedPath, destPath, backupPath)
    } else {
      renameWithRetrySync(stagedPath, destPath)
    }
  } catch (error) {
    removeManagedDirectory(stagedPath)
    throw error
  }
}

function assertSafeSkillsParentDir(skillsDir: string, createIfMissing: boolean): void {
  const existing = lstatSync(skillsDir, { throwIfNoEntry: false })
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Destination skills directory must be a regular directory: ${skillsDir}`)
    }
    return
  }
  if (createIfMissing) {
    mkdirSync(skillsDir, { recursive: true })
  }
}

function resolveSkillList(
  checkoutDir: string,
  skillsSourceRoot: string,
  requested?: readonly string[],
): readonly string[] {
  if (requested === undefined) return discoverCheckoutSkills(checkoutDir, skillsSourceRoot)
  const seen = new Set<string>()
  const names: string[] = []
  for (const raw of requested) {
    const validated = validateSkillName(raw)
    if (!seen.has(validated)) {
      seen.add(validated)
      names.push(validated)
    }
  }
  return names
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : undefined
}

function defaultCreateJunction(sourceDir: string, destPath: string): void {
  symlinkSync(sourceDir, destPath, "junction")
}

type DestinationState =
  | { readonly kind: "absent" }
  | { readonly kind: "link-match"; readonly mode: "symlink" | "junction" }
  | { readonly kind: "legacy-link"; readonly mode: "symlink" | "junction"; readonly previousSource: string }
  | { readonly kind: "legacy-copy"; readonly mode: "copy"; readonly previousSource: string; readonly liveSha256: string }
  | { readonly kind: "copy-clean"; readonly marker: ManagedSkillMarker; readonly liveSha256: string }
  | { readonly kind: "copy-modified"; readonly marker: ManagedSkillMarker; readonly liveSha256: string }
  | { readonly kind: "conflict"; readonly reason: string }

function inspectSkillDestination(
  destPath: string,
  skillName: string,
  expectedSourceDir: string,
  platform: SupportedPlatform,
  legacyManagedBy?: readonly string[],
  legacySourceDirs?: readonly string[],
): DestinationState {
  const st = lstatSync(destPath, { throwIfNoEntry: false })
  if (st === undefined) {
    return { kind: "absent" }
  }

  if (st.isSymbolicLink()) {
    let rawTarget: string
    try {
      rawTarget = readlinkSync(destPath)
    } catch {
      return { kind: "conflict", reason: `${destPath} is an unreadable symlink.` }
    }
    const resolvedTarget = resolve(dirname(destPath), rawTarget)
    if (sameHostPath(resolvedTarget, expectedSourceDir, platform)) {
      return { kind: "link-match", mode: platform === "win32" ? "junction" : "symlink" }
    }
    if (matchesLegacySkillSource(resolvedTarget, skillName, legacySourceDirs, platform)) {
      return { kind: "legacy-link", mode: platform === "win32" ? "junction" : "symlink", previousSource: resolvedTarget }
    }
    return {
      kind: "conflict",
      reason: `${destPath} links to ${resolvedTarget} instead of ${expectedSourceDir}.`,
    }
  }

  if (!st.isDirectory()) {
    return { kind: "conflict", reason: `${destPath} exists and is not a directory or symlink.` }
  }

  const marker = readManagedMarker(destPath, legacyManagedBy)
  if (marker === undefined) {
    return { kind: "conflict", reason: `${destPath} is an unmanaged directory (missing valid ${MANAGED_SKILL_MARKER}).` }
  }
  const fromCurrentSource = sameHostPath(marker.sourceDir, expectedSourceDir, platform)
  if (
    marker.skill !== skillName ||
    (!fromCurrentSource && !matchesLegacySkillSource(marker.sourceDir, skillName, legacySourceDirs, platform))
  ) {
    return {
      kind: "conflict",
      reason: `${destPath} is managed for skill ${marker.skill} (${marker.sourceDir}), not ${skillName} (${expectedSourceDir}).`,
    }
  }

  let liveSha256: string
  try {
    liveSha256 = hashDirectory(destPath, { ignoreNames: COPY_HASH_IGNORE })
  } catch (error) {
    return {
      kind: "conflict",
      reason: `Failed to verify copied skill at ${destPath}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  if (!fromCurrentSource) {
    if (liveSha256 !== marker.contentSha256) {
      return {
        kind: "conflict",
        reason: `${destPath} was copied from previous source ${marker.sourceDir} and has local modifications; refusing to migrate or remove it.`,
      }
    }
    return { kind: "legacy-copy", mode: "copy", previousSource: marker.sourceDir, liveSha256 }
  }

  if (liveSha256 !== marker.contentSha256) {
    return { kind: "copy-modified", marker, liveSha256 }
  }

  return { kind: "copy-clean", marker, liveSha256 }
}

export function syncSkills(options: SkillsSyncOptions): SkillsSyncResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  assertAbsolutePath(options.checkoutDir, "checkoutDir")
  assertAbsolutePath(options.configDir, "configDir")
  const skillsSourceRoot = resolveSkillsSourceRoot(options)
  assertSafeSkillsSourceRoot(skillsSourceRoot)
  const skillsDir = join(options.configDir, "skills")
  assertSafeSkillsParentDir(skillsDir, true)

  const skillNames = resolveSkillList(options.checkoutDir, skillsSourceRoot, options.skills)
  const createJunction = options.createJunction === undefined ? defaultCreateJunction : options.createJunction
  const entries: SkillSyncEntry[] = []
  let ok = true

  for (const name of skillNames) {
    const sourceDir = join(skillsSourceRoot, name)
    const destPath = join(skillsDir, name)

    const sourceCheck = assertValidSourceSkillDir(sourceDir)
    if (!sourceCheck.ok) {
      ok = false
      entries.push({
        name,
        status: "missing-source",
        mode: null,
        sourceDir,
        destPath,
        sourceSha256: null,
        detail: sourceCheck.reason,
      })
      continue
    }

    const sourceSha256 = hashDirectory(sourceDir)
    const state = inspectSkillDestination(destPath, name, sourceDir, platform, options.legacyManagedBy, options.legacySourceDirs)

    if (state.kind === "conflict") {
      ok = false
      entries.push({
        name,
        status: "conflict",
        mode: null,
        sourceDir,
        destPath,
        sourceSha256,
        detail: state.reason,
      })
      continue
    }

    if (state.kind === "copy-modified") {
      ok = false
      entries.push({
        name,
        status: "locally-modified",
        mode: "copy",
        sourceDir,
        destPath,
        sourceSha256,
        detail: `Refusing to overwrite locally modified skill copy at ${destPath}.`,
      })
      continue
    }

    if (state.kind === "link-match") {
      entries.push({
        name,
        status: "up-to-date",
        mode: state.mode,
        sourceDir,
        destPath,
        sourceSha256,
        detail: `Skill ${name} is up to date (${state.mode}).`,
      })
      continue
    }

    if (state.kind === "legacy-link" || state.kind === "legacy-copy") {
      let mode: SkillSyncMode = platform === "win32" ? "junction" : "symlink"
      try {
        replaceWithLink(skillsDir, destPath, name, (path) => {
          if (platform === "win32") createJunction(sourceDir, path)
          else symlinkSync(sourceDir, path, "dir")
        })
      } catch (error) {
        const code = errorCode(error)
        if (platform !== "win32" || code === undefined || !JUNCTION_FALLBACK_CODES.has(code)) throw error
        writeManagedCopy(skillsDir, destPath, name, sourceDir, sourceSha256, true)
        mode = "copy"
      }
      entries.push({
        name,
        status: "updated",
        mode,
        sourceDir,
        destPath,
        sourceSha256,
        detail: `Migrated skill ${name} from ${state.previousSource} to ${sourceDir} (${mode}).`,
      })
      continue
    }

    if (state.kind === "copy-clean") {
      if (platform !== "win32") {
        ok = false
        entries.push({
          name,
          status: "conflict",
          mode: "copy",
          sourceDir,
          destPath,
          sourceSha256,
          detail: `${destPath} is a copied skill directory on POSIX; remove it before creating a symlink.`,
        })
        continue
      }
      if (state.liveSha256 === sourceSha256) {
        entries.push({
          name,
          status: "up-to-date",
          mode: "copy",
          sourceDir,
          destPath,
          sourceSha256,
          detail: `Skill ${name} is up to date (copy).`,
        })
        continue
      }
      writeManagedCopy(skillsDir, destPath, name, sourceDir, sourceSha256, true)
      entries.push({
        name,
        status: "updated",
        mode: "copy",
        sourceDir,
        destPath,
        sourceSha256,
        detail: `Updated managed copy for skill ${name}.`,
      })
      continue
    }

    // Destination is absent.
    if (platform === "win32") {
      try {
        createJunction(sourceDir, destPath)
        entries.push({
          name,
          status: "linked",
          mode: "junction",
          sourceDir,
          destPath,
          sourceSha256,
          detail: `Created NTFS junction for skill ${name}.`,
        })
      } catch (error) {
        const code = errorCode(error)
        if (code === undefined || !JUNCTION_FALLBACK_CODES.has(code)) {
          throw error
        }
        writeManagedCopy(skillsDir, destPath, name, sourceDir, sourceSha256, false)
        entries.push({
          name,
          status: "copied",
          mode: "copy",
          sourceDir,
          destPath,
          sourceSha256,
          detail: `Junction failed (${code}); created hash-checked copy for skill ${name}.`,
        })
      }
      continue
    }

    symlinkSync(sourceDir, destPath, "dir")
    entries.push({
      name,
      status: "linked",
      mode: "symlink",
      sourceDir,
      destPath,
      sourceSha256,
      detail: `Created symlink for skill ${name}.`,
    })
  }

  return {
    ok,
    platform,
    checkoutDir: options.checkoutDir,
    configDir: options.configDir,
    skillsDir,
    skills: entries,
  }
}

export function checkSkills(options: Omit<SkillsSyncOptions, "createJunction">): SkillsCheckResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  assertAbsolutePath(options.checkoutDir, "checkoutDir")
  assertAbsolutePath(options.configDir, "configDir")
  const skillsSourceRoot = resolveSkillsSourceRoot(options)
  assertSafeSkillsSourceRoot(skillsSourceRoot)
  const skillsDir = join(options.configDir, "skills")
  assertSafeSkillsParentDir(skillsDir, false)

  const skillNames = resolveSkillList(options.checkoutDir, skillsSourceRoot, options.skills)
  const entries: SkillCheckEntry[] = []
  let ok = true

  for (const name of skillNames) {
    const sourceDir = join(skillsSourceRoot, name)
    const destPath = join(skillsDir, name)

    const sourceCheck = assertValidSourceSkillDir(sourceDir)
    if (!sourceCheck.ok) {
      ok = false
      entries.push({
        name,
        status: "missing-source",
        mode: null,
        sourceDir,
        destPath,
        sourceSha256: null,
        destSha256: null,
        detail: sourceCheck.reason,
      })
      continue
    }

    const sourceSha256 = hashDirectory(sourceDir)
    const state = inspectSkillDestination(destPath, name, sourceDir, platform, options.legacyManagedBy, options.legacySourceDirs)

    if (state.kind === "absent") {
      ok = false
      entries.push({
        name,
        status: "missing",
        mode: null,
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: null,
        detail: `Skill ${name} is not installed at ${destPath}.`,
      })
      continue
    }

    if (state.kind === "conflict") {
      ok = false
      entries.push({
        name,
        status: "conflict",
        mode: null,
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: null,
        detail: state.reason,
      })
      continue
    }

    if (state.kind === "copy-modified") {
      ok = false
      entries.push({
        name,
        status: "locally-modified",
        mode: "copy",
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: state.liveSha256,
        detail: `Copied skill ${name} at ${destPath} has local modifications.`,
      })
      continue
    }

    if (state.kind === "link-match") {
      entries.push({
        name,
        status: "up-to-date",
        mode: state.mode,
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: sourceSha256,
        detail: `Skill ${name} is up to date (${state.mode}).`,
      })
      continue
    }

    if (state.kind === "legacy-link" || state.kind === "legacy-copy") {
      ok = false
      entries.push({
        name,
        status: "stale",
        mode: state.mode,
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: state.kind === "legacy-copy" ? state.liveSha256 : null,
        detail: `Skill ${name} at ${destPath} still uses previous source ${state.previousSource} instead of ${sourceDir}.`,
      })
      continue
    }

    // copy-clean
    if (state.liveSha256 === sourceSha256) {
      entries.push({
        name,
        status: "up-to-date",
        mode: "copy",
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: state.liveSha256,
        detail: `Skill ${name} is up to date (copy).`,
      })
    } else {
      ok = false
      entries.push({
        name,
        status: "stale",
        mode: "copy",
        sourceDir,
        destPath,
        sourceSha256,
        destSha256: state.liveSha256,
        detail: `Copied skill ${name} at ${destPath} is out of date with checkout source.`,
      })
    }
  }

  return {
    ok,
    platform,
    checkoutDir: options.checkoutDir,
    configDir: options.configDir,
    skillsDir,
    skills: entries,
  }
}

export function uninstallSkills(options: Omit<SkillsSyncOptions, "createJunction">): SkillsUninstallResult {
  const platform = options.platform === undefined ? resolveSupportedPlatform() : options.platform
  assertAbsolutePath(options.checkoutDir, "checkoutDir")
  assertAbsolutePath(options.configDir, "configDir")
  const skillsSourceRoot = resolveSkillsSourceRoot(options)
  assertSafeSkillsSourceRoot(skillsSourceRoot)
  const skillsDir = join(options.configDir, "skills")
  assertSafeSkillsParentDir(skillsDir, false)

  const skillNames = resolveSkillList(options.checkoutDir, skillsSourceRoot, options.skills)
  const entries: SkillUninstallEntry[] = []
  let ok = true

  for (const name of skillNames) {
    const sourceDir = join(skillsSourceRoot, name)
    const destPath = join(skillsDir, name)
    const state = inspectSkillDestination(destPath, name, sourceDir, platform, options.legacyManagedBy, options.legacySourceDirs)

    if (state.kind === "absent") {
      entries.push({
        name,
        status: "absent",
        mode: null,
        destPath,
        detail: `Skill ${name} is already absent.`,
      })
      continue
    }

    if (state.kind === "conflict") {
      ok = false
      entries.push({
        name,
        status: "conflict",
        mode: null,
        destPath,
        detail: state.reason,
      })
      continue
    }

    if (state.kind === "copy-modified") {
      ok = false
      entries.push({
        name,
        status: "locally-modified",
        mode: "copy",
        destPath,
        detail: `Refusing to remove locally modified skill copy at ${destPath}.`,
      })
      continue
    }

    if (state.kind === "link-match" || state.kind === "legacy-link") {
      removeLinkPath(destPath)
      entries.push({
        name,
        status: "removed",
        mode: state.mode,
        destPath,
        detail: `Removed managed ${state.mode} for skill ${name}.`,
      })
      continue
    }

    // copy-clean or legacy-copy
    removeManagedDirectory(destPath)
    entries.push({
      name,
      status: "removed",
      mode: "copy",
      destPath,
      detail: `Removed managed copy for skill ${name}.`,
    })
  }

  return {
    ok,
    platform,
    checkoutDir: options.checkoutDir,
    configDir: options.configDir,
    skillsDir,
    skills: entries,
  }
}

const SKILLS_SYNC_USAGE = [
  "Usage: skills-sync.ts <--sync | --check | --uninstall> [options]",
  "",
  "Options:",
  "  --only <names>         Comma-separated skill names (default: all checkout skills)",
  "  --config-dir <dir>     OpenCode config root (default: XDG config/opencode)",
  "  --checkout-dir <dir>   Checkout root directory (default: repository root)",
  "  --platform <os>        Override platform (darwin, linux, win32)",
  "  --json                 Print machine-readable JSON result",
  "  --help                 Show this help message",
].join("\n")

type SkillsSyncAction = "sync" | "check" | "uninstall"

export interface ParsedSkillsSyncArgs {
  readonly action: SkillsSyncAction
  readonly skills: readonly string[] | undefined
  readonly configDir: string
  readonly checkoutDir: string
  readonly platform: SupportedPlatform
  readonly json: boolean
}

function takeSkillsSyncValue(argv: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const arg = argv[index]
  const eq = arg.indexOf("=")
  if (eq !== -1) {
    const value = arg.slice(eq + 1)
    if (value === "") throw new Error(`${flag} requires a value.`)
    return { value, nextIndex: index }
  }
  const value = argv[index + 1]
  if (value === undefined || value === "" || value.startsWith("--")) {
    throw new Error(`${flag} requires a value.`)
  }
  return { value, nextIndex: index + 1 }
}

export function parseSkillsSyncArgs(
  argv: readonly string[],
  defaults: { checkoutDir: string; configDir: string; platform: SupportedPlatform },
): ParsedSkillsSyncArgs | "help" {
  let action: SkillsSyncAction | undefined
  let skills: string[] | undefined
  let configDir = defaults.configDir
  let checkoutDir = defaults.checkoutDir
  let platform = defaults.platform
  let json = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") return "help"
    if (arg === "--sync" || arg === "--check" || arg === "--uninstall") {
      const chosen: SkillsSyncAction = arg === "--sync" ? "sync" : arg === "--check" ? "check" : "uninstall"
      if (action !== undefined && action !== chosen) {
        throw new Error("Specify only one of --sync, --check, or --uninstall.")
      }
      action = chosen
      continue
    }
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg === "--only" || arg.startsWith("--only=")) {
      const taken = takeSkillsSyncValue(argv, i, "--only")
      i = taken.nextIndex
      const parsed = taken.value.split(",").map((part) => part.trim()).filter((part) => part !== "")
      if (parsed.length === 0) throw new Error("--only requires at least one skill name.")
      skills = parsed.map((name) => validateSkillName(name))
      continue
    }
    if (arg === "--config-dir" || arg.startsWith("--config-dir=")) {
      const taken = takeSkillsSyncValue(argv, i, "--config-dir")
      i = taken.nextIndex
      configDir = taken.value
      continue
    }
    if (arg === "--checkout-dir" || arg.startsWith("--checkout-dir=")) {
      const taken = takeSkillsSyncValue(argv, i, "--checkout-dir")
      i = taken.nextIndex
      checkoutDir = taken.value
      continue
    }
    if (arg === "--platform" || arg.startsWith("--platform=")) {
      const taken = takeSkillsSyncValue(argv, i, "--platform")
      i = taken.nextIndex
      platform = resolveSupportedPlatform(taken.value as NodeJS.Platform)
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }

  if (action === undefined) {
    throw new Error("Missing action: specify one of --sync, --check, or --uninstall.")
  }

  return { action, skills, configDir, checkoutDir, platform, json }
}

export function runSkillsSyncCli(
  argv: readonly string[],
  defaultCheckoutDir: string,
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly platform?: NodeJS.Platform
    readonly homeDir?: string
    readonly legacyManagedBy?: readonly string[]
    readonly legacySourceDirs?: readonly string[]
  } = {},
): number {
  const hostEnv = options.env ?? process.env
  const hostPlatform = options.platform ?? process.platform
  const hostHomeDir = options.homeDir ?? homedir()
  const defaultConfigDir = resolveXdgPaths(hostEnv, hostPlatform, hostHomeDir).config
  let parsed: ParsedSkillsSyncArgs | "help"
  try {
    parsed = parseSkillsSyncArgs(argv, {
      checkoutDir: defaultCheckoutDir,
      configDir: defaultConfigDir,
      platform: resolveSupportedPlatform(hostPlatform),
    })
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${SKILLS_SYNC_USAGE}`)
    return 2
  }

  if (parsed === "help") {
    console.log(SKILLS_SYNC_USAGE)
    return 0
  }

  const syncOptions = {
    checkoutDir: parsed.checkoutDir,
    configDir: parsed.configDir,
    skills: parsed.skills,
    platform: parsed.platform,
    legacyManagedBy: options.legacyManagedBy,
    legacySourceDirs: options.legacySourceDirs,
  }

  const result = parsed.action === "sync"
    ? syncSkills(syncOptions)
    : parsed.action === "check"
      ? checkSkills(syncOptions)
      : uninstallSkills(syncOptions)

  if (parsed.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const skill of result.skills) {
      console.log(`[${skill.status}] ${skill.name}: ${skill.detail}`)
    }
  }

  return result.ok ? 0 : 1
}
