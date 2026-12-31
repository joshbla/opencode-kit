import { randomUUID } from "node:crypto"
import { readFileSync, realpathSync, statSync } from "node:fs"
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { isAutomation, isWrapUp, recordNotice, withKitMetadata } from "@opencode-kit/core/messages"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { createMessageID } from "@opencode-kit/core/runtime"
import { Schema } from "effect"

export const label = "Efficiency (OpenCode local plugin)"
export const toolName = "efficiency"
export const reviewDescription = "Efficiency review"
export const autoReviewDescription = "Efficiency review due"
export const answerHeading = "Inefficiencies noticed:"
export const reportHeading = "Inefficiencies this sub-agent logged (efficiency plugin):"
const KEEP_WARM_LABEL = "Keep-warm (OpenCode local plugin):"
/** Most items one silent check or one answer block may add, so a runaway reply cannot flood the list. */
const MAX_ITEMS_PER_CHECK = 5
/** Cap on durable in-memory lookup tables so long-running service processes stay bounded. */
export const BOOKKEEPING_CAP = 512
/** How long an unrefreshed review claim stays valid before another eligible conversation may take it. */
export const CLAIM_TTL_MS = 60 * 60 * 1000
/** Shortest gap between claim refreshes written for a reviewer's ordinary tool calls. */
export const CLAIM_REFRESH_MS = 60 * 1000

export type Scope = "project" | "global"
export type Impact = "low" | "medium" | "high"
export type Item = { id: string; title: string; detail?: string; impact: Impact; count: number; notes?: string[] }
export type ReviewClaim = { session: string; at: number; count: number }
export type ReviewState = { count: number; claim?: ReviewClaim }
export type Reviews = { global: ReviewState; projects: { [root: string]: ReviewState } }
/** `projects` is keyed by canonical Git repository root (or canonical directory outside Git). */
export type EfficiencyState = { global: Item[]; projects: { [root: string]: Item[] }; reviews: Reviews }
export type NewItem = { scope: Scope; impact: Impact; title: string; detail?: string }
/** `checkAgents` get the silent end-of-run check; `answerAgents` report through an answer block instead.
 * `globalHome` is the project whose chats see global items in automatic reviews, `/efficiency` and default listing. */
export type EfficiencyOptions = { stateFile: string; globalHome: string; checkAgents: readonly string[]; answerAgents: readonly string[]; minToolCalls: number; reviewAt: number }

const IMPACTS: readonly Impact[] = ["low", "medium", "high"]
const SCOPES: readonly Scope[] = ["project", "global"]

export const emptyReview = (): ReviewState => ({ count: 0 })
export const emptyState = (): EfficiencyState => ({ global: [], projects: {}, reviews: { global: emptyReview(), projects: {} } })

function agentList(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.every(agent => typeof agent === "string" && agent !== "")) throw new Error(`Efficiency needs an explicit ${name} list of agent names`)
  return value
}

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error(`Efficiency needs ${name} as a positive integer`)
  return value
}

export function efficiencyOptions(options: Readonly<Record<string, unknown>>): EfficiencyOptions {
  if (typeof options.stateFile !== "string" || !isAbsolute(options.stateFile)) throw new Error("Efficiency needs an absolute stateFile path")
  if (typeof options.globalHome !== "string" || !isAbsolute(options.globalHome)) throw new Error("Efficiency needs an absolute globalHome path")
  return { stateFile: options.stateFile, globalHome: options.globalHome, checkAgents: agentList(options.checkAgents, "checkAgents"), answerAgents: agentList(options.answerAgents, "answerAgents"),
    minToolCalls: positiveInteger(options.minToolCalls, "minToolCalls"), reviewAt: positiveInteger(options.reviewAt, "reviewAt") }
}

// ---- Project identity ----

const normalizeWindowsPath = (value: string) =>
  value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "").replace(/^[a-z]:/, drive => drive.toUpperCase())

export function canonicalPath(target: string): string {
  const resolved = resolve(target)
  try { return normalizeWindowsPath(realpathSync.native(resolved)) }
  catch { return normalizeWindowsPath(resolved) }
}

function gitCommonRoot(worktreeDir: string, dotGitFile: string): string | undefined {
  let content: string
  try { content = readFileSync(dotGitFile, "utf8") } catch { return undefined }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content)
  if (match === null) return undefined
  const gitDir = canonicalPath(resolve(worktreeDir, match[1]))
  let commonDir = gitDir
  try {
    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim()
    if (common !== "") commonDir = canonicalPath(resolve(gitDir, common))
  } catch { /* No commondir file: use gitDir itself. */ }
  return basename(commonDir) === ".git" ? canonicalPath(dirname(commonDir)) : commonDir
}

/** Resolves the canonical Git repository root for a directory (including nested subdirectories,
 * standalone worktrees and multi-repo workspace worktrees), or its canonical path outside Git. */
export function projectRoot(directory: string): string {
  const start = canonicalPath(directory)
  let current = start
  for (;;) {
    const dotGit = join(current, ".git")
    let stat
    try { stat = statSync(dotGit) } catch { stat = undefined }
    if (stat !== undefined) {
      if (stat.isDirectory()) return canonicalPath(current)
      if (stat.isFile()) {
        const resolved = gitCommonRoot(current, dotGit)
        if (resolved !== undefined) return resolved
      }
    }
    const parent = dirname(current)
    if (parent === current) return start
    current = parent
  }
}

// ---- Store ----

const normalize = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
const dedupeKey = (scope: Scope, title: string) => `${scope}\0${normalize(title)}`
const isPlainObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const isNonNegativeSafeInt = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0

function isItem(value: unknown): value is Item {
  if (!isPlainObject(value)) return false
  return Object.keys(value).every(key => ["id", "title", "detail", "impact", "count", "notes"].includes(key)) &&
    typeof value.id === "string" && typeof value.title === "string" && normalize(value.title) !== "" &&
    (value.detail === undefined || typeof value.detail === "string") &&
    IMPACTS.includes(value.impact as Impact) && typeof value.count === "number" && Number.isSafeInteger(value.count) && value.count >= 1 &&
    (value.notes === undefined || (Array.isArray(value.notes) && value.notes.length > 0 && value.notes.every(note => typeof note === "string" && note.trim() !== "")))
}

function isReviewClaim(value: unknown): value is ReviewClaim {
  if (!isPlainObject(value)) return false
  return Object.keys(value).every(key => ["session", "at", "count"].includes(key)) &&
    typeof value.session === "string" && value.session !== "" &&
    isNonNegativeSafeInt(value.at) && isNonNegativeSafeInt(value.count)
}

function isReviewState(value: unknown): value is ReviewState {
  if (!isPlainObject(value)) return false
  return Object.keys(value).every(key => key === "count" || key === "claim") &&
    isNonNegativeSafeInt(value.count) &&
    (value.claim === undefined || isReviewClaim(value.claim))
}

type RawReviews = { global?: ReviewState; projects: { [root: string]: ReviewState } }

function parseReviews(value: unknown): RawReviews | undefined {
  if (value === undefined) return { projects: {} }
  if (!isPlainObject(value)) return undefined
  if (!Object.keys(value).every(key => key === "global" || key === "projects")) return undefined
  if (value.global !== undefined && !isReviewState(value.global)) return undefined
  if (value.projects !== undefined) {
    if (!isPlainObject(value.projects)) return undefined
    if (!Object.entries(value.projects).every(([root, review]) => isAbsolute(root) && isReviewState(review))) return undefined
  }
  return {
    ...(value.global === undefined ? {} : { global: value.global }),
    projects: value.projects === undefined ? {} : (value.projects as { [root: string]: ReviewState }),
  }
}

/** A list with open items but no review record predates review tracking (every write keeps a record while
 * items are open), so its open items count as unreviewed reports and an existing backlog becomes due. */
const seededReview = (review: ReviewState | undefined, items: readonly Item[]): ReviewState =>
  review !== undefined ? review : { count: items.length }

/** A state file whose content cannot be parsed into a state. */
export class MalformedState extends Error {}

/** The state file is shared by every plugin instance and service process, so it is read fresh each time. */
export async function readState(path: string): Promise<EfficiencyState> {
  let raw: string
  try { raw = await readFile(path, "utf8") }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
    throw error
  }
  const malformed = new MalformedState(`Efficiency state is malformed: ${path}`)
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { throw malformed }
  if (!isPlainObject(parsed)) throw malformed
  const { global, projects, reviews: rawReviews } = parsed
  const reviews = parseReviews(rawReviews)
  const valid = Object.keys(parsed).every(key => key === "global" || key === "projects" || key === "reviews") &&
    Array.isArray(global) && global.every(isItem) && isPlainObject(projects) &&
    Object.entries(projects).every(([root, items]) => isAbsolute(root) && Array.isArray(items) && items.every(isItem)) &&
    reviews !== undefined
  if (!valid) throw malformed
  const lists = projects as { [root: string]: Item[] }
  const projectReviews = { ...reviews.projects }
  for (const [root, items] of Object.entries(lists)) {
    if (items.length > 0) projectReviews[root] = seededReview(projectReviews[root], items)
  }
  return { global: global as Item[], projects: lists, reviews: { global: seededReview(reviews.global, global as Item[]), projects: projectReviews } }
}

type Snapshot = { key: string; state: EfficiencyState }
const snapshots = new Map<string, Snapshot>()

/** The state as of the file's current identity (inode, size and modification time), parsed again only
 * when that changes, so per-step checks cost one stat while nothing has been written. */
export async function cachedState(path: string): Promise<EfficiencyState> {
  let info
  try { info = await stat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
    throw error
  }
  const key = `${info.ino}:${info.size}:${info.mtimeNs}`
  const hit = snapshots.get(path)
  if (hit !== undefined && hit.key === key) return hit.state
  const state = await readState(path)
  putBounded(snapshots, path, { key, state }, 16)
  return state
}

/** Keeps a record (even at count 0) while a scope has open items, so a reviewed list is never re-seeded. */
function cleanReview(review: ReviewState | undefined, hasItems: boolean): ReviewState | undefined {
  if (review === undefined) return undefined
  if (!hasItems && review.claim === undefined) return undefined
  return review.claim === undefined ? { count: review.count } : { count: review.count, claim: review.claim }
}

export type WriteOps = {
  rename?: (from: string, to: string) => Promise<void>
  sleep?: (ms: number) => Promise<unknown>
  platform?: NodeJS.Platform
}

/** Writes the state atomically, dropping empty unclaimed buckets, or removes the file when nothing is open or claimed. */
export async function writeState(path: string, state: EfficiencyState, ops: WriteOps = {}): Promise<void> {
  const projects = Object.fromEntries(Object.entries(state.projects).filter(([, items]) => items.length > 0))
  const globalReview = cleanReview(state.reviews.global, state.global.length > 0)
  const projectReviews: { [root: string]: ReviewState } = {}
  for (const [root, review] of Object.entries(state.reviews.projects)) {
    const cleaned = cleanReview(review, (projects[root]?.length ?? 0) > 0)
    if (cleaned !== undefined) projectReviews[root] = cleaned
  }
  if (state.global.length === 0 && Object.keys(projects).length === 0 && globalReview === undefined && Object.keys(projectReviews).length === 0) {
    await rm(path, { force: true })
    return
  }
  const reviews: { global?: ReviewState; projects?: { [root: string]: ReviewState } } = {}
  if (globalReview !== undefined) reviews.global = globalReview
  if (Object.keys(projectReviews).length > 0) reviews.projects = projectReviews
  const payload = Object.keys(reviews).length === 0
    ? { global: state.global, projects }
    : { global: state.global, projects, reviews }
  const move = ops.rename ?? rename
  const pause = ops.sleep ?? sleep
  const platform = ops.platform ?? process.platform
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temp, JSON.stringify(payload, null, 1))
    const maxAttempts = platform === "win32" ? 5 : 1
    for (let attempt = 1; ; attempt++) {
      try { await move(temp, path); break }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const retryable = platform === "win32" && (code === "EPERM" || code === "EBUSY")
        if (!retryable || attempt >= maxAttempts) throw error
        await pause(25)
      }
    }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

export type LockTiming = { wait: number }
export type LockOps = {
  open?: (lock: string, flags: string) => Promise<{ close(): Promise<void> }>
  rm?: typeof rm
  sleep?: (ms: number) => Promise<unknown>
  now?: () => number
  platform?: NodeJS.Platform
}

/** Holds an exclusive lock file beside the state file for a read-modify-write, so separate
 * service processes cannot drop each other's changes. A lock is never taken over by age. */
export async function withLock<T>(path: string, action: () => Promise<T>, timing: LockTiming, ops: LockOps = {}): Promise<T> {
  const openFile = ops.open ?? open
  const removeFile = ops.rm ?? rm
  const pause = ops.sleep ?? sleep
  const now = ops.now ?? Date.now
  const platform = ops.platform ?? process.platform
  const lock = `${path}.lock`
  await mkdir(dirname(path), { recursive: true })
  const deadline = now() + timing.wait
  for (;;) {
    try { await (await openFile(lock, "wx")).close(); break }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const retryable = code === "EEXIST" || (platform === "win32" && code === "EPERM")
      if (!retryable) throw error
      if (now() > deadline) {
        if (code === "EEXIST") throw new Error(`The efficiency list is locked by ${lock}. If no efficiency update is running, delete that file and try again.`)
        throw error
      }
      await pause(25)
    }
  }
  try { return await action() }
  finally { await removeFile(lock, { force: true, ...(platform === "win32" ? { maxRetries: 3, retryDelay: 25 } : {}) }) }
}

const updates = new Map<string, Promise<unknown>>()

/** Applies a change to the state file, one at a time per file in this process and under the lock across processes.
 * A change that returns the state it was given writes nothing. */
export function updateState<T>(path: string, change: (state: EfficiencyState) => { state: EfficiencyState; result: T }, timing: LockTiming = { wait: 5000 }): Promise<T> {
  const previous = updates.get(path)
  const run = (async () => {
    if (previous !== undefined) await previous.catch(() => {})
    return withLock(path, async () => {
      const current = await readState(path)
      const outcome = change(current)
      if (outcome.state !== current) await writeState(path, outcome.state)
      return outcome.result
    }, timing)
  })()
  updates.set(path, run)
  return run.finally(() => { if (updates.get(path) === run) updates.delete(path) })
}

export function itemsFor(state: EfficiencyState, scope: Scope, root: string): Item[] {
  if (scope === "global") return state.global
  const items = state.projects[root]
  return items === undefined ? [] : items
}

function withItems(state: EfficiencyState, scope: Scope, root: string, items: Item[]): EfficiencyState {
  return scope === "global" ? { ...state, global: items } : { ...state, projects: { ...state.projects, [root]: items } }
}

export function reviewFor(state: EfficiencyState, scope: Scope, root: string): ReviewState {
  if (scope === "global") return state.reviews.global
  const review = state.reviews.projects[root]
  return review === undefined ? emptyReview() : review
}

function withReview(state: EfficiencyState, scope: Scope, root: string, review: ReviewState): EfficiencyState {
  return scope === "global"
    ? { ...state, reviews: { ...state.reviews, global: review } }
    : { ...state, reviews: { ...state.reviews, projects: { ...state.reviews.projects, [root]: review } } }
}

/** Claims held by `session` in any scope, with how long ago each was last refreshed. */
export function heldClaims(state: EfficiencyState, session: string): ReviewClaim[] {
  return [state.reviews.global, ...Object.values(state.reviews.projects)]
    .flatMap(review => review.claim?.session === session ? [review.claim] : [])
}

/** Refreshes the timestamp of every claim `session` holds, in every scope, so a reviewer busy on
 * long work (such as fixing an item) keeps its claim. Other sessions' claims are untouched. */
export function refreshClaims(state: EfficiencyState, session: string | undefined, now: number): { state: EfficiencyState; result: number } {
  if (session === undefined) return { state, result: 0 }
  let refreshed = 0
  const refresh = (review: ReviewState): ReviewState => {
    if (review.claim?.session !== session) return review
    refreshed++
    return { ...review, claim: { ...review.claim, at: now } }
  }
  const projects = Object.fromEntries(Object.entries(state.reviews.projects).map(([root, review]) => [root, refresh(review)]))
  const global = refresh(state.reviews.global)
  if (refreshed === 0) return { state, result: 0 }
  return { state: { ...state, reviews: { global, projects } }, result: refreshed }
}

const refreshed = (state: EfficiencyState, session: string | undefined, now: number) => refreshClaims(state, session, now).state

/** Whether any claim `session` holds is at least `CLAIM_REFRESH_MS` old, so an ordinary tool call should refresh it. */
export const refreshDue = (state: EfficiencyState, session: string, now: number): boolean =>
  heldClaims(state, session).some(claim => now - claim.at >= CLAIM_REFRESH_MS)

/** The throttled refresh for ordinary tool calls: returns the state unchanged (so nothing is written) unless a claim is due a refresh. */
export function refreshIfDue(state: EfficiencyState, session: string, now: number): { state: EfficiencyState; result: number } {
  return refreshDue(state, session, now) ? refreshClaims(state, session, now) : { state, result: 0 }
}

function newID(scope: Scope, taken: readonly Item[]): string {
  for (;;) {
    const id = `${scope === "global" ? "g" : "p"}-${randomUUID().slice(0, 5)}`
    if (!taken.some(item => item.id === id)) return id
  }
}

export type Logged = { scope: Scope; item: Item; repeated: boolean }
export type Bumped = { scope: Scope; item: Item }
export type Noted = { scope: Scope; item: Item }

/** Adds an item, or bumps the open item with the same title, raising its impact if the new one is higher.
 * Both new logs and re-reports increment that scope's review counter. */
export function logItem(state: EfficiencyState, root: string, entry: NewItem): { state: EfficiencyState; result: Logged } {
  const items = itemsFor(state, entry.scope, root)
  const title = entry.title.replace(/\s+/g, " ").trim()
  const key = normalize(title)
  if (key === "") throw new Error("Efficiency title must include letters or numbers.")
  const detail = entry.detail === undefined ? undefined : entry.detail.trim()
  const review = reviewFor(state, entry.scope, root)
  const nextReports = review.count + 1
  if (!Number.isSafeInteger(nextReports)) throw new Error("Efficiency report count exceeds maximum safe integer.")
  const nextReview: ReviewState = review.claim === undefined ? { count: nextReports } : { count: nextReports, claim: review.claim }
  const existing = items.find(item => normalize(item.title) === key)
  if (existing !== undefined) {
    const count = existing.count + 1
    if (!Number.isSafeInteger(count)) throw new Error("Efficiency count exceeds maximum safe integer.")
    const impact = IMPACTS.indexOf(entry.impact) > IMPACTS.indexOf(existing.impact) ? entry.impact : existing.impact
    const item: Item = { ...existing, impact, count,
      ...(existing.detail === undefined && detail !== undefined && detail !== "" ? { detail } : {}) }
    const next = withReview(withItems(state, entry.scope, root, items.map(each => each === existing ? item : each)), entry.scope, root, nextReview)
    return { state: next, result: { scope: entry.scope, item, repeated: true } }
  }
  const item: Item = { id: newID(entry.scope, items), title, ...(detail === undefined || detail === "" ? {} : { detail }), impact: entry.impact, count: 1 }
  const next = withReview(withItems(state, entry.scope, root, [...items, item]), entry.scope, root, nextReview)
  return { state: next, result: { scope: entry.scope, item, repeated: false } }
}

function locate(state: EfficiencyState, root: string, id: string): { scope: Scope; item: Item } | undefined {
  for (const scope of SCOPES) {
    const item = itemsFor(state, scope, root).find(each => each.id === id)
    if (item !== undefined) return { scope, item }
  }
  return undefined
}

export function bumpItem(state: EfficiencyState, root: string, id: string, by = 1, session?: string, now = Date.now()): { state: EfficiencyState; result: Bumped } {
  if (typeof by !== "number" || !Number.isSafeInteger(by) || by < 1) throw new Error("bump by must be a safe positive integer.")
  const found = locate(state, root, id)
  if (found === undefined) throw new Error(`No open inefficiency ${id} in this project or the global list; use action list to see the IDs.`)
  const count = found.item.count + by
  if (!Number.isSafeInteger(count)) throw new Error("Efficiency count exceeds maximum safe integer.")
  const item = { ...found.item, count }
  const next = refreshed(withItems(state, found.scope, root, itemsFor(state, found.scope, root).map(each => each.id === id ? item : each)), session, now)
  return { state: next, result: { scope: found.scope, item } }
}

export type Merged = { scope: Scope; item: Item; removed: Item }

/** Folds a duplicate into the item kept, in one locked write: adds the duplicate's current count,
 * keeps the higher impact, fills a missing detail, carries notes over and removes the duplicate. */
export function mergeItems(state: EfficiencyState, root: string, id: string, into: string, session?: string, now = Date.now()): { state: EfficiencyState; result: Merged } {
  if (id === into) throw new Error("merge needs two different items: id is the duplicate to remove and into is the item to keep.")
  const source = locate(state, root, id)
  if (source === undefined) throw new Error(`No open inefficiency ${id} in this project or the global list; use action list to see the IDs.`)
  const target = locate(state, root, into)
  if (target === undefined) throw new Error(`No open inefficiency ${into} in this project or the global list; use action list to see the IDs.`)
  if (source.scope !== target.scope) throw new Error(`merge only combines items in the same list: ${id} is ${source.scope} and ${into} is ${target.scope}.`)
  const count = target.item.count + source.item.count
  if (!Number.isSafeInteger(count)) throw new Error("Efficiency count exceeds maximum safe integer.")
  const impact = IMPACTS.indexOf(source.item.impact) > IMPACTS.indexOf(target.item.impact) ? source.item.impact : target.item.impact
  const notes = [...(target.item.notes === undefined ? [] : target.item.notes), ...(source.item.notes === undefined ? [] : source.item.notes)]
  const item: Item = { ...target.item, impact, count,
    ...(target.item.detail === undefined && source.item.detail !== undefined ? { detail: source.item.detail } : {}),
    ...(notes.length === 0 ? {} : { notes }) }
  const next = withItems(state, target.scope, root, itemsFor(state, target.scope, root).flatMap(each => each.id === id ? [] : each.id === into ? [item] : [each]))
  return { state: refreshed(next, session, now), result: { scope: target.scope, item, removed: source.item } }
}

/** Appends a short review note to an open item so later reviewers do not repeat the same investigation. */
export function noteItem(state: EfficiencyState, root: string, id: string, note: string, session?: string, now = Date.now()): { state: EfficiencyState; result: Noted } {
  const clean = note.replace(/\s+/g, " ").trim()
  if (clean === "") throw new Error("note must be a non-empty string.")
  const found = locate(state, root, id)
  if (found === undefined) throw new Error(`No open inefficiency ${id} in this project or the global list; use action list to see the IDs.`)
  const notes = found.item.notes === undefined ? [clean] : [...found.item.notes, clean]
  const item: Item = { ...found.item, notes }
  const next = refreshed(withItems(state, found.scope, root, itemsFor(state, found.scope, root).map(each => each.id === id ? item : each)), session, now)
  return { state: next, result: { scope: found.scope, item } }
}

export function removeItem(state: EfficiencyState, root: string, id: string, session?: string, now = Date.now()): { state: EfficiencyState; result: Item } {
  const found = locate(state, root, id)
  if (found === undefined) throw new Error(`No open inefficiency ${id} in this project or the global list; use action list to see the IDs.`)
  const next = refreshed(withItems(state, found.scope, root, itemsFor(state, found.scope, root).filter(each => each.id !== id)), session, now)
  return { state: next, result: found.item }
}

// ---- Review claims ----

export const isClaimActive = (claim: ReviewClaim | undefined, now: number, ttlMs = CLAIM_TTL_MS): boolean =>
  claim !== undefined && now - claim.at < ttlMs

/** Scopes with open items, at least `reviewAt` reports since the last review, and no active claim. */
export function dueScopes(state: EfficiencyState, root: string, scopes: readonly Scope[], reviewAt: number, now: number, ttlMs = CLAIM_TTL_MS): Scope[] {
  return scopes.filter(scope => {
    if (itemsFor(state, scope, root).length === 0) return false
    const review = reviewFor(state, scope, root)
    return review.count >= reviewAt && !isClaimActive(review.claim, now, ttlMs)
  })
}

/** Whether any list in the file is due, ignoring which conversation could claim it: the cheap first gate of each step check. */
export function anyDue(state: EfficiencyState, reviewAt: number, now: number, ttlMs = CLAIM_TTL_MS): boolean {
  const due = (items: readonly Item[], review: ReviewState) => items.length > 0 && review.count >= reviewAt && !isClaimActive(review.claim, now, ttlMs)
  return due(state.global, state.reviews.global) ||
    Object.entries(state.projects).some(([root, items]) => due(items, reviewFor(state, "project", root)))
}

export type DueClaim = { claimed: Scope[]; counts: Partial<Record<Scope, number>> }

/** Atomically claims every due scope for `session`, snapshotting each scope's current report count. */
export function claimDue(state: EfficiencyState, root: string, scopes: readonly Scope[], reviewAt: number, session: string, now: number, ttlMs = CLAIM_TTL_MS): { state: EfficiencyState; result: DueClaim } {
  const due = dueScopes(state, root, scopes, reviewAt, now, ttlMs)
  if (due.length === 0) return { state, result: { claimed: [], counts: {} } }
  let next = state
  const counts: Partial<Record<Scope, number>> = {}
  for (const scope of due) {
    const review = reviewFor(next, scope, root)
    counts[scope] = review.count
    next = withReview(next, scope, root, { ...review, claim: { session, at: now, count: review.count } })
  }
  return { state: next, result: { claimed: due, counts } }
}

export type ManualClaim = { claimed: Scope[]; newlyClaimed: Scope[]; blocked: { scope: Scope; claim: ReviewClaim }[]; notDue: Scope[] }

/** Claims every open scope in `scopes` for a manual `/efficiency` run unless another active session holds it.
 * A claim this session already holds keeps its original baseline, so reports logged mid-review still count toward the next batch.
 * With `reviewAt` (start_review after an automatic note), a scope this session does not already hold is claimed only while still due,
 * so a stale note cannot start a second review after another conversation finished one. */
export function claimManual(state: EfficiencyState, root: string, scopes: readonly Scope[], session: string, now: number, ttlMs = CLAIM_TTL_MS, reviewAt?: number): { state: EfficiencyState; result: ManualClaim } {
  let next = state
  const claimed: Scope[] = []
  const newlyClaimed: Scope[] = []
  const blocked: { scope: Scope; claim: ReviewClaim }[] = []
  const notDue: Scope[] = []
  for (const scope of scopes) {
    if (itemsFor(next, scope, root).length === 0) continue
    const review = reviewFor(next, scope, root)
    if (review.claim !== undefined && review.claim.session !== session && isClaimActive(review.claim, now, ttlMs)) {
      blocked.push({ scope, claim: review.claim })
      continue
    }
    const own = review.claim !== undefined && review.claim.session === session ? review.claim : undefined
    if (own === undefined && reviewAt !== undefined && review.count < reviewAt) {
      notDue.push(scope)
      continue
    }
    if (own === undefined) newlyClaimed.push(scope)
    const baseline = own === undefined ? review.count : own.count
    next = withReview(next, scope, root, { ...review, claim: { session, at: now, count: baseline } })
    claimed.push(scope)
  }
  return { state: next, result: { claimed, newlyClaimed, blocked, notDue } }
}

/** Releases a claim held by `session` without altering report counts (used to roll back failed delivery). */
export function releaseClaim(state: EfficiencyState, root: string, scopes: readonly Scope[], session: string): { state: EfficiencyState; result: Scope[] } {
  let next = state
  const released: Scope[] = []
  for (const scope of scopes) {
    const review = reviewFor(next, scope, root)
    if (review.claim?.session !== session) continue
    next = withReview(next, scope, root, { count: review.count })
    released.push(scope)
  }
  return { state: next, result: released }
}

export type FinishResult = { finished: { scope: Scope; remaining: number }[]; heldByOther: { scope: Scope; claim: ReviewClaim }[]; unclaimed: Scope[] }

/** Completes every scope claimed by `session`: releases the claim and subtracts the pre-review baseline
 * so items logged during the review still count toward the next batch. */
export function finishReview(state: EfficiencyState, root: string, scopes: readonly Scope[], session: string, now: number, ttlMs = CLAIM_TTL_MS): { state: EfficiencyState; result: FinishResult } {
  let next = state
  const finished: { scope: Scope; remaining: number }[] = []
  const heldByOther: { scope: Scope; claim: ReviewClaim }[] = []
  const unclaimed: Scope[] = []
  for (const scope of scopes) {
    const review = reviewFor(next, scope, root)
    if (review.claim?.session === session) {
      const remaining = Math.max(0, review.count - review.claim.count)
      next = withReview(next, scope, root, { count: remaining })
      finished.push({ scope, remaining })
    } else if (review.claim !== undefined && isClaimActive(review.claim, now, ttlMs)) {
      heldByOther.push({ scope, claim: review.claim })
    } else {
      unclaimed.push(scope)
    }
  }
  return { state: next, result: { finished, heldByOther, unclaimed } }
}

/** One outcome per scope, so a reviewer whose claim was taken over in one scope learns so even when another scope finished. */
export function finishSummary(result: FinishResult): string {
  const held = result.heldByOther.map(({ scope, claim }) => `${scope}: active claim held by ${claim.session}, another conversation, so that review is its to finish`)
  const others = [...held, ...result.unclaimed.map(scope => `${scope}: no claim held by this conversation, nothing changed`)]
  if (result.finished.length === 0) {
    return held.length === 0 ? "No active efficiency review claim for this conversation." : `No efficiency review claim held by this conversation; nothing changed. ${others.join("; ")}.`
  }
  const finished = result.finished.map(({ scope, remaining }) =>
    remaining === 0 ? `${scope} (counter reset)` : `${scope} (${remaining} logged during review count toward next batch)`).join("; ")
  return `Finished efficiency review: ${finished}.${others.length === 0 ? "" : ` Not finished: ${others.join("; ")}.`}`
}

export function formatItem(item: Item): string {
  const seen = item.count > 1 ? `, seen ${item.count} times` : ""
  const head = `- [${item.id}] (${item.impact}${seen}) ${item.title}${item.detail === undefined ? "" : ` — ${item.detail}`}`
  if (item.notes === undefined || item.notes.length === 0) return head
  return `${head}\n${item.notes.map(note => `  Note: ${note}`).join("\n")}`
}

export function formatList(state: EfficiencyState, root: string, scopes: readonly Scope[]): string {
  return scopes.map(scope => {
    const items = itemsFor(state, scope, root)
    const heading = scope === "global" ? "Global" : `Project (${root})`
    return items.length === 0 ? `${heading}: none open.` : `${heading}:\n${items.map(formatItem).join("\n")}`
  }).join("\n\n")
}

/** Scopes shown without being asked for: global items only in the global home project. */
export const shownScopes = (root: string, home: string): readonly Scope[] => root === home ? SCOPES : ["project"]

export const openCount = (state: EfficiencyState, root: string, scopes: readonly Scope[]) =>
  scopes.reduce((total, scope) => total + itemsFor(state, scope, root).length, 0)

// ---- Parsing model-written items ----

const LINE = /^\s*(?:[-*•]|\d+[.)])\s+`?\s*(project|global)\s*[,/]?\s*(low|medium|high)\s*`?\s*[:\-–—]\s*(.+?)\s*$/i

/** One item line in the shared format `- <project|global> <low|medium|high>: <title> — <detail>`, or undefined. */
export function parseLine(line: string): NewItem | undefined {
  const match = LINE.exec(line)
  if (match === null) return undefined
  const [title, ...rest] = match[3].split(/\s+(?:—|--)\s+/)
  const clean = title.replace(/^\*+|\*+$/g, "").trim()
  if (clean === "" || normalize(clean) === "") return undefined
  const detail = rest.join(" — ").trim()
  return { scope: match[1].toLowerCase() as Scope, impact: match[2].toLowerCase() as Impact, title: clean, ...(detail === "" ? {} : { detail }) }
}

/** Items from a silent check's reply. `NONE`, an empty reply or prose with no item lines yields nothing. */
export function parseReply(text: string): NewItem[] {
  return text.split("\n").flatMap(line => { const item = parseLine(line); return item === undefined ? [] : [item] }).slice(0, MAX_ITEMS_PER_CHECK)
}

/** Items from the last `Inefficiencies noticed:` block in a final answer: the item lines
 * directly under the heading, stopping at the first line that is neither blank nor an item. */
export function parseAnswer(text: string): NewItem[] {
  const lines = text.split("\n")
  const start = lines.findLastIndex(line => /^[\s#*_>]*inefficiencies noticed\s*:?[\s*_]*$/i.test(line))
  if (start < 0) return []
  const items: NewItem[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") { if (items.length > 0) break; continue }
    const item = parseLine(line)
    if (item === undefined) break
    items.push(item)
  }
  return items.slice(0, MAX_ITEMS_PER_CHECK)
}

/** Removes exact normalized `(scope, title)` duplicates against `seen` and within `items` itself. */
export function dedupeItems(items: readonly NewItem[], seen: Set<string> = new Set()): NewItem[] {
  const fresh: NewItem[] = []
  for (const item of items) {
    const key = dedupeKey(item.scope, item.title)
    if (seen.has(key)) continue
    seen.add(key)
    fresh.push(item)
  }
  return fresh
}

// ---- Text ----

export const toolDescription =
  "Log a process or resource inefficiency you notice (wasted time, compute, tokens or money, serial bottlenecks, or a clumsy tool or workflow), " +
  "then carry on; or manage the open list. Actions: log (scope, impact low/medium/high, title, optional detail; repeats bump), " +
  "bump (id, optional by), merge (id of a duplicate into the id kept, same list only; adds counts and notes), " +
  "note (id, note recording what a review learned), list (optional scope), " +
  "remove (id, once fixed, moved to TODO.md or dismissed), start_review (confirm the review claim, then list), finish_review (release claim). " +
  "Scope global is only OpenCode setup itself; everything about the project you work in is project."

export function checkPrompt(logged: readonly string[]): string {
  const already = logged.length === 0 ? "" : ` Already logged during this task, so do not repeat: ${logged.map(title => `"${title}"`).join("; ")}.`
  return `${label}: your task is finished and your report has already been delivered; this side request does not change it and only a parser reads the reply. ` +
    "Did you notice any process or resource inefficiency during this task, such as wasted time, compute, tokens or money, serial work that could have run in parallel, " +
    `or a clumsy tool, rule or workflow?${already} Do not use tools. Reply with only NONE, or one line per new item, at most ${MAX_ITEMS_PER_CHECK}, exactly as ` +
    "`- <project|global> <low|medium|high>: <short title> — <optional detail>`. Use global only for OpenCode setup itself (its rules, plugins, tools, skills or agents); " +
    "use project for everything about the project you worked in, including its scripts, data, docs and tests, even when they span several of its repositories."
}

const where = (scopes: readonly Scope[]) => scopes.includes("global") && scopes.includes("project")
  ? "for this project and globally"
  : scopes.includes("global") ? "globally" : "for this project"

const reviewSteps =
  '- Merge duplicates with action "merge" (id is the duplicate, into is the item to keep): it adds the counts — recurrence is the evidence — carries notes over and removes the duplicate in one step.\n' +
  "- Remove items that are not worth fixing.\n" +
  "- Fix obvious small, safe items within your authority in a task worktree (with independent review where the rules call for it), then remove them.\n" +
  "- Move worthwhile larger items into the relevant TODO.md or effort plan, then remove them here.\n" +
  '- For anything you leave open, add a short note (action "note") saying what you learned so the next reviewer does not redo the investigation.\n' +
  "- Bring the user only items that genuinely need their decision, in one concise summary at the end.\n" +
  '- When finished, call the efficiency tool with action "finish_review" to release your claim and reset the counter for items logged before this review.'

function reportSummary(claimed: readonly Scope[], counts: Partial<Record<Scope, number>>): string {
  return claimed.map(scope => {
    const count = counts[scope] === undefined ? 0 : counts[scope]
    const reports = `${count} new or re-reported ${count === 1 ? "item" : "items"}`
    return scope === "global" ? `${reports} globally` : `${reports} in this project`
  }).join(" and ")
}

export function autoReview(claimed: readonly Scope[], counts: Partial<Record<Scope, number>>, shown: readonly Scope[]): string {
  const startCall = claimed.length === shown.length
    ? 'action "start_review"'
    : `action "start_review" with scope "${claimed[0]}"`
  return `${label}: ${reportSummary(claimed, counts)} since the last review. This conversation has claimed the review ${where(claimed)}. ` +
    `Finish your current step first; at your next natural pause, call the efficiency tool with ${startCall}. It confirms this conversation still holds the claim ` +
    "(an idle claim lapses and another conversation may take it) and lists the open items; if it says another conversation holds the claim, stop and do not review. " +
    `Otherwise work through the open items:\n\n${reviewSteps}`
}

function blockedNote(blocked: readonly { scope: Scope; claim: ReviewClaim }[], now: number): string {
  const ttlMinutes = Math.round(CLAIM_TTL_MS / 60_000)
  return blocked.map(({ scope, claim }) => {
    const minutes = Math.max(0, Math.round((now - claim.at) / 60_000))
    const ago = minutes < 1 ? "just now" : `${minutes} min ago`
    return `Another conversation (${claim.session}) already holds the review claim ${scope === "global" ? "globally" : "for this project"} (claimed ${ago}; lapses after ${ttlMinutes} min if it stalls).`
  }).join(" ")
}

/** The `start_review` result: whether this conversation holds the claim it is about to act on, and the list it covers. */
export function startReview(state: EfficiencyState, root: string, scopes: readonly Scope[], claim: ManualClaim, now: number): string {
  const blocked = blockedNote(claim.blocked, now)
  if (claim.claimed.length === 0) {
    if (blocked === "" && claim.notDue.length > 0) return `No efficiency review is due ${where(claim.notDue)} any more (another conversation has already reviewed it), so there is nothing to review; carry on with your task.`
    if (blocked === "") return `Nothing is open ${where(scopes)}, so there is nothing to review; carry on with your task.`
    return `This conversation does not hold the efficiency review claim. ${blocked} Stop: do not review or call finish_review; carry on with your task.`
  }
  const partial = blocked === "" ? "" : ` ${blocked} Leave that list to that conversation.`
  return `This conversation holds the efficiency review claim ${where(claim.claimed)}.${partial} Work through these open items, then call finish_review:\n\n${formatList(state, root, claim.claimed)}`
}

export function review(
  state: EfficiencyState,
  root: string,
  note: string,
  scopes: readonly Scope[],
  claimed: readonly Scope[] = scopes,
  blocked: readonly { scope: Scope; claim: ReviewClaim }[] = [],
  now = Date.now(),
): string {
  const trimmed = note.trim()
  const suffix = trimmed === "" ? "" : `\n\nThe user added: ${trimmed}`
  if (openCount(state, root, scopes) === 0) {
    return `${label}: The user asked for a review of the inefficiencies agents have logged. Nothing is open ${where(scopes)}, so there is nothing to review; say so in one line.${suffix}`
  }
  const blockedText = blockedNote(blocked, now)
  if (claimed.length === 0) {
    return `${label}: The user asked for a review of the inefficiencies agents have logged, but ${blockedText} Say so in one line instead of running a duplicate review.${suffix}`
  }
  const partial = blockedText === "" ? "" : ` ${blockedText}`
  return `${label}: The user asked for a review of the inefficiencies agents have logged. This conversation has claimed the review ${where(claimed)}.${partial} ` +
    `Work through the open items below with the efficiency tool:\n\n${reviewSteps}\n\n${formatList(state, root, claimed)}${suffix}`
}

export const lateNote = (child: string, agent: string, lines: readonly string[]) =>
  `${label}: sub-agent ${child} (${agent}) logged these inefficiencies after its report:\n${lines.join("\n")}`

const surfaceLine = (note: Note) => `- [${note.id}] (${note.scope}, ${note.impact}) ${note.title}`

/** The report with the logged items inserted before its closing tag, as subagent-edits does. */
export function withLogged(content: string, lines: readonly string[]): string {
  const closingTag = content.startsWith('<background-result kind="subagent" ') ? "</background-result>" : "</subagent>"
  const match = /(\r?\n)(<\/background-result>|<\/subagent>)$/.exec(content)
  if (lines.length === 0 || content.includes(reportHeading) || match === null || match[2] !== closingTag) return content
  const lineEnding = match[1]
  return `${content.slice(0, match.index)}${lineEnding}${lineEnding}${reportHeading}${lineEnding}${lines.map(line => `  ${line}`).join(lineEnding)}${lineEnding}${closingTag}`
}

// ---- Run bookkeeping shared by every location instance in the service process ----

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type SessionID = SessionContext["sessionID"]
export type Note = { scope: Scope; id: string; title: string; impact: Impact; at: number }
/** Run-scoped bookkeeping shared across locations in one service process.
 * `logged` and `unsurfaced` are keyed by `<childID>/<promptID>`, binding notes to a specific run.
 * `rendered` records `<childID>/<promptID>` keys whose parent report was already rendered.
 * `clean` records whether a session's last idle had no outstanding background work (pruned on completion).
 * `inFlight` and `done` separate active claims from persisted completions so transient failures retry. */
export type EventTarget =
  | { kind: "answer"; id: string; text: string }
  | { kind: "check"; id: string; created: number; order: number; rKey: string | undefined }

export type Shared = {
  logged: Map<string, Note[]>
  unsurfaced: Map<string, Note[]>
  rendered: Set<string>
  clean: Map<string, boolean>
  eventClean: Map<string, boolean>
  eventTarget: Map<string, EventTarget>
  cursorUpdates: Map<string, Promise<unknown>>
  recorded: Map<string, Note[]>
  surfaced: Set<string>
  inFlight: Set<string>
  done: Set<string>
  snapshots: Map<string, string[]>
}
const sharedKey = Symbol.for("local.efficiency.v2")
export function sharedState(): Shared {
  const registry = globalThis as Record<symbol, Shared | undefined>
  let shared = registry[sharedKey]
  if (shared === undefined) {
    shared = { logged: new Map(), unsurfaced: new Map(), rendered: new Set(), clean: new Map(), eventClean: new Map(),
      eventTarget: new Map(), cursorUpdates: new Map(), recorded: new Map(), surfaced: new Set(), inFlight: new Set(),
      done: new Set(), snapshots: new Map() }
    registry[sharedKey] = shared
  }
  return shared
}

function putBounded<K, V>(map: Map<K, V>, key: K, value: V, cap = BOOKKEEPING_CAP) {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  if (map.size > cap) map.delete(map.keys().next().value as K)
}

function addBounded<T>(set: Set<T>, value: T, cap = BOOKKEEPING_CAP) {
  if (set.has(value)) set.delete(value)
  set.add(value)
  if (set.size > cap) set.delete(set.values().next().value as T)
}

const runKey = (sessionID: string, promptID: string) => `${sessionID}/${promptID}`

/** Runs `action` exclusively per key while in flight. Marks the key done only when `action`
 * returns true, so transient failures or disposal release the claim and allow retry. */
async function withClaim(shared: Shared, key: string, action: () => Promise<boolean>): Promise<boolean> {
  if (shared.done.has(key)) return true
  if (shared.inFlight.has(key)) return false
  shared.inFlight.add(key)
  try {
    const completed = await action()
    if (completed) addBounded(shared.done, key)
    return completed
  } finally {
    shared.inFlight.delete(key)
  }
}

function appendNotes(map: Map<string, Note[]>, key: string, notes: readonly Note[]) {
  const existing = map.get(key)
  if (existing === undefined) { putBounded(map, key, [...notes]); return }
  const next = [...existing]
  for (const note of notes) {
    const index = next.findIndex(item => item.id === note.id)
    if (index >= 0) next[index] = note
    else next.push(note)
  }
  putBounded(map, key, next)
}

function drain(shared: Shared, key: string): string[] {
  const notes = shared.unsurfaced.get(key)
  shared.unsurfaced.delete(key)
  addBounded(shared.rendered, key)
  return notes === undefined ? [] : notes.map(surfaceLine)
}

/** Where the run being checked starts: after the latest user prompt and after the last checked reply. */
export function runStart(history: History, checked: string | undefined): number {
  const prompt = history.findLastIndex(entry => entry.type === "user")
  const done = checked === undefined ? -1 : history.findIndex(entry => entry.id === checked)
  return Math.max(prompt, done)
}

export function toolCalls(history: History, from: number): number {
  return history.slice(from + 1).reduce((total, entry) => total + (entry.type === "assistant" ? entry.content.filter(part => part.type === "tool").length : 0), 0)
}

/** Whether a main conversation has done enough work in this project to judge an efficiency review. */
export function hasRealWork(history: History, minToolCalls: number): boolean {
  if (history.some(entry => entry.type === "compaction")) return true
  return toolCalls(history, -1) >= minToolCalls
}

/** Whether the latest input in the history is a keep-warm ping rather than genuine work. */
export function maintenanceRun(history: History): boolean {
  const input = history.findLast(entry => entry.type === "user" || entry.type === "synthetic")
  return input !== undefined && input.type === "synthetic" && input.text.includes(KEEP_WARM_LABEL)
}

/** Whether the latest input in the history is a /done session wrap-up. */
export function doneRun(history: History): boolean {
  const input = history.findLast(entry => entry.type === "user" || entry.type === "synthetic")
  return input !== undefined && input.type === "synthetic" && isWrapUp(input)
}

/** Whether the turn in progress began as an automation prompt, keep-warm ping or /done wrap-up. Other
 * synthetic inputs (sub-agent results, plugin notes) continue the turn that started before them. */
export function excludedRun(history: History): boolean {
  for (let index = history.length - 1; index >= 0; index--) {
    const entry = history[index]
    if (entry.type !== "user" && entry.type !== "synthetic") continue
    if (isAutomation(entry)) return true
    if (entry.type === "user") return false
    if (entry.text.includes(KEEP_WARM_LABEL) || isWrapUp(entry)) return true
  }
  return false
}

function answerText(history: History): { id: string; text: string } | undefined {
  const last = history.findLast(entry => entry.type === "assistant")
  if (last === undefined || last.type !== "assistant") return undefined
  return { id: last.id, text: last.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") }
}

const ToolInput = Schema.Struct({
  action: Schema.Literals(["log", "bump", "merge", "note", "list", "remove", "start_review", "finish_review"]),
  scope: Schema.optional(Schema.Literals(SCOPES).annotate({ description: "log: required. list/start_review/finish_review: omit for default shown scopes." })),
  impact: Schema.optional(Schema.Literals(IMPACTS).annotate({ description: "log: required." })),
  title: Schema.optional(Schema.String.annotate({ description: "log: one line." })),
  detail: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String.annotate({ description: "bump, note and remove; merge: the duplicate to remove." })),
  into: Schema.optional(Schema.String.annotate({ description: "merge: the item to keep." })),
  by: Schema.optional(Schema.Number.annotate({ description: "bump: positive integer to add (default 1)." })),
  note: Schema.optional(Schema.String.annotate({ description: "note: short summary of what a review learned." })),
})
type Input = Schema.Schema.Type<typeof ToolInput>

export function createEfficiencyPlugin(clock: () => number = Date.now): Plugin.Plugin {
  return {
    id: "local.efficiency",
    async setup(ctx) {
      const options = efficiencyOptions(ctx.options)
      const locationDir = canonicalPath(ctx.location.directory)
      const globalHome = projectRoot(options.globalHome)
      const shared = sharedState()
      const lifetime = new AbortController()
      const alive = () => !lifetime.signal.aborted
      const warned = new Set<string>()
      const idleClean = new Map<string, boolean>()
      const warn = (key: string, what: string) => {
        if (warned.has(key)) return
        addBounded(warned, key)
        console.warn(`Efficiency ${what} unavailable for ${key}; work continues.`)
      }
      const update = <T>(change: (state: EfficiencyState) => { state: EfficiencyState; result: T }) => updateState(options.stateFile, change)

      async function recordAll(root: string, items: readonly NewItem[]): Promise<Note[]> {
        if (items.length === 0) return []
        const logged = await update(state => {
          let next = state
          const results: Logged[] = []
          for (const item of items) { const outcome = logItem(next, root, item); next = outcome.state; results.push(outcome.result) }
          return { state: next, result: results }
        })
        const at = clock()
        return logged.map(entry => ({ scope: entry.scope, id: entry.item.id, title: entry.item.title, impact: entry.item.impact, at }))
      }

      async function recordChildNote(sessionID: string, note: Note) {
        const history = await ctx.session.context({ sessionID: sessionID as SessionID })
        if (!alive()) return
        const prompt = history.findLast(entry => entry.type === "user")
        if (prompt === undefined) return
        const key = runKey(sessionID, prompt.id)
        appendNotes(shared.logged, key, [note])
        appendNotes(shared.unsurfaced, key, [note])
      }

      async function execute(input: Input, sessionID: string): Promise<string> {
        const session = await ctx.session.get({ sessionID: sessionID as SessionID })
        const root = projectRoot(session.location.directory)
        const scopes = shownScopes(root, globalHome)
        if (input.action === "list") return formatList(await readState(options.stateFile), root, input.scope === undefined ? scopes : [input.scope])
        if (input.action === "log") {
          if (input.scope === undefined || input.impact === undefined || input.title === undefined || input.title.trim() === "")
            throw new Error("log needs scope, impact and a one-line title.")
          const [note] = await recordAll(root, [{ scope: input.scope, impact: input.impact, title: input.title, ...(input.detail === undefined ? {} : { detail: input.detail }) }])
          if (session.parentID !== undefined) await recordChildNote(sessionID, note)
          return `Logged as ${note.id} (${note.scope}). Carry on with your task.`
        }
        if (input.action === "start_review") {
          if (session.parentID !== undefined) throw new Error("start_review runs only in a main conversation; sub-agents never review the list.")
          if (input.scope !== undefined && !scopes.includes(input.scope)) throw new Error(`The ${input.scope} list is reviewed only from a conversation in the OpenCode setup repository.`)
          const targetScopes = input.scope === undefined ? scopes : [input.scope]
          const now = clock()
          const { state, claim } = await update(current => {
            const outcome = claimManual(current, root, targetScopes, sessionID, now, CLAIM_TTL_MS, options.reviewAt)
            return { state: outcome.state, result: { state: outcome.state, claim: outcome.result } }
          })
          return startReview(state, root, targetScopes, claim, now)
        }
        if (input.action === "finish_review") {
          const targetScopes = input.scope === undefined ? scopes : [input.scope]
          return finishSummary(await update(state => finishReview(state, root, targetScopes, sessionID, clock())))
        }
        if (input.id === undefined) throw new Error(`${input.action} needs an id.`)
        const id = input.id
        if (input.action === "bump") {
          const by = input.by === undefined ? 1 : input.by
          const bumped = await update(state => bumpItem(state, root, id, by, sessionID, clock()))
          if (session.parentID !== undefined) {
            await recordChildNote(sessionID, { scope: bumped.scope, id: bumped.item.id, title: bumped.item.title, impact: bumped.item.impact, at: clock() })
          }
          return `Bumped ${bumped.item.id}; seen ${bumped.item.count} times.`
        }
        if (input.action === "merge") {
          if (input.into === undefined) throw new Error("merge needs id (the duplicate) and into (the item to keep).")
          const into = input.into
          const merged = await update(state => mergeItems(state, root, id, into, sessionID, clock()))
          return `Merged ${merged.removed.id} into ${merged.item.id}; seen ${merged.item.count} times.`
        }
        if (input.action === "note") {
          if (input.note === undefined || input.note.trim() === "") throw new Error("note needs id and a non-empty note.")
          const noted = await update(state => noteItem(state, root, id, input.note!, sessionID, clock()))
          return `Added note to ${noted.item.id}: ${noted.item.title}`
        }
        const item = await update(state => removeItem(state, root, id, sessionID, clock()))
        return `Removed ${item.id}: ${item.title}`
      }

      /** If a review is due and unclaimed for this main chat's project (or global in globalHome),
       * claims it atomically and delivers a non-resuming note for the agent's next step. Every trigger
       * applies the same exclusions; a prompt-hook check runs before its prompt is in the history, so
       * the hook has already ruled out an automation prompt and the history's previous turn is not judged. */
      async function maybeClaimReview(sessionID: string, trigger: "prompt" | "step") {
        if (!alive()) return
        const reviewKey = `review/${sessionID}`
        if (shared.inFlight.has(reviewKey)) return
        shared.inFlight.add(reviewKey)
        try {
          if (!anyDue(await cachedState(options.stateFile), options.reviewAt, clock())) return
          const session = await ctx.session.get({ sessionID: sessionID as SessionID })
          if (!alive() || canonicalPath(session.location.directory) !== locationDir || session.parentID !== undefined) return
          const root = projectRoot(session.location.directory)
          const scopes = shownScopes(root, globalHome)
          const snapshot = await cachedState(options.stateFile)
          if (!alive() || dueScopes(snapshot, root, scopes, options.reviewAt, clock()).length === 0) return
          const history = await ctx.session.context({ sessionID: sessionID as SessionID })
          if (!alive() || (trigger === "step" && excludedRun(history)) || !hasRealWork(history, options.minToolCalls)) return
          const attempt = await update(state => claimDue(state, root, scopes, options.reviewAt, sessionID, clock()))
          if (attempt.claimed.length === 0) return
          if (!alive()) {
            await update(state => releaseClaim(state, root, attempt.claimed, sessionID)).catch(() => {})
            return
          }
          try {
            const text = autoReview(attempt.claimed, attempt.counts, scopes)
            await ctx.session.synthetic({
              sessionID: sessionID as SessionID,
              id: createMessageID(),
              text,
              description: autoReviewDescription,
              resume: false,
            })
          } catch (error) {
            await update(state => releaseClaim(state, root, attempt.claimed, sessionID)).catch(() => {})
            throw error
          }
        } catch { if (alive()) warn(sessionID, "review trigger") }
        finally { shared.inFlight.delete(reviewKey) }
      }

      /** Any tool call by a session that holds review claims keeps all of them alive, written at most once per `CLAIM_REFRESH_MS`.
       * The age is checked again under the lock, so parallel tool completions that all saw the old timestamp write once. */
      async function refreshActivity(sessionID: string) {
        try {
          if (!refreshDue(await cachedState(options.stateFile), sessionID, clock())) return
          if (!alive()) return
          await update(state => refreshIfDue(state, sessionID, clock()))
        } catch { if (alive()) warn(sessionID, "review claim refresh") }
      }

      await ctx.tool.transform(editor => {
        editor.add({
          name: toolName, description: toolDescription, input: ToolInput, options: { codemode: false },
          async execute(input, context) { return { content: await execute(input, context.sessionID) } },
        })
      })

      await ctx.command.transform(editor => {
        editor.add({
          name: "efficiency", description: "Review logged inefficiencies: merge, fix, move to TODO.md, note or dismiss; text after it is passed on as a note",
          execute: async input => {
            const session = await ctx.session.get({ sessionID: input.sessionID })
            if (session.parentID !== undefined) throw new Error("/efficiency runs only in a main conversation; sub-agents never review the list.")
            const root = projectRoot(session.location.directory)
            const scopes = shownScopes(root, globalHome)
            const now = clock()
            const { state, claim } = await update(current => {
              const outcome = claimManual(current, root, scopes, input.sessionID, now)
              return { state: outcome.state, result: { state: outcome.state, claim: outcome.result } }
            })
            try {
              const text = review(state, root, input.prompt.text, scopes, claim.claimed, claim.blocked, now)
              await ctx.session.synthetic({
                sessionID: input.sessionID,
                id: recordNotice("command", input.sessionID, createMessageID(), text),
                text,
                description: reviewDescription,
                metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
                delivery: input.delivery,
                resume: true,
              })
            } catch (error) {
              if (claim.newlyClaimed.length > 0) {
                await update(current => releaseClaim(current, root, claim.newlyClaimed, input.sessionID)).catch(() => {})
              }
              throw error
            }
          },
        })
      })

      // A user prompt to a main chat that has already done real work can claim a due review so the
      // note joins that prompt's first step; fresh chats, sub-agents and automation prompts skip it.
      await ctx.session.hook("prompt", async event => {
        if (!alive() || isAutomation(event.metadata)) return
        await maybeClaimReview(event.sessionID, "prompt")
      })

      await ctx.session.hook("experimental.idle", event => {
        if (!alive()) return
        const ok = event.background.length === 0
        putBounded(idleClean, event.sessionID, ok)
        putBounded(shared.clean, event.sessionID, ok)
      })

      // Parent side: a child's unseen items for that specific run are added to its report the first
      // time the parent renders it, and that snapshot is reused on every later request.
      const enrich = async (event: Pick<SessionContext, "sessionID" | "messages">) => {
        if (!alive()) return
        let parentHistory: History | undefined
        for (const message of event.messages) {
          const metadata = message.metadata
          if (message.role !== "user" || metadata?.source !== "subagent" || typeof metadata.childID !== "string") continue
          if (metadata.state !== undefined && metadata.state !== "completed") continue
          const child = metadata.childID
          const key = `report/${event.sessionID}/${message.id}`
          try {
            let lines = shared.snapshots.get(key)
            if (lines === undefined) {
              const stored = await ctx.storage.get(key) as string[] | undefined
              if (!alive()) return
              lines = shared.snapshots.get(key)
              if (lines === undefined) {
                if (stored !== undefined) {
                  lines = stored
                  putBounded(shared.snapshots, key, lines)
                } else {
                  if (parentHistory === undefined) parentHistory = await ctx.session.context({ sessionID: event.sessionID })
                  if (!alive()) return
                  const notice = parentHistory.find(entry => entry.id === message.id)
                  if (notice === undefined) continue
                  const childHistory = (await ctx.session.context({ sessionID: child as SessionID }))
                    .filter(entry => entry.time.created <= notice.time.created)
                  if (!alive()) return
                  const prompt = childHistory.findLast(entry => entry.type === "user")
                  if (prompt === undefined) continue
                  const rKey = runKey(child, prompt.id)
                  lines = shared.snapshots.get(key)
                  if (lines === undefined) {
                    lines = drain(shared, rKey)
                    putBounded(shared.snapshots, key, lines)
                    try { await ctx.storage.set(key, lines) }
                    catch { if (alive()) warn(child, "report snapshot") }
                  }
                }
              }
            }
            if (lines.length === 0) continue
            const recorded = lines
            event.messages = event.messages.map(item => item === message ? { ...message,
              content: message.content.map(part => part.type === "text" ? { ...part, text: withLogged(part.text, recorded) } : part) } : item)
          } catch { if (alive()) warn(child, "report note") }
        }
      }
      // Every primary model step is a step boundary, including a turn resumed by a sub-agent's background
      // result. The check runs beside the request rather than delaying it, so its note arrives at a later step.
      await ctx.session.hook("context", async event => {
        if (alive()) void maybeClaimReview(event.sessionID, "step")
        await enrich(event)
      })
      await ctx.session.hook("generate", enrich)

      // Foreground sub-agent reports get their child's logged items, any tool call keeps its session's
      // review claims alive, and a completed tool step checks for a due review so the note joins the next step.
      await ctx.tool.hook("execute.after", async event => {
        if (!alive()) return
        if (typeof event.sessionID === "string") await refreshActivity(event.sessionID)
        if (!alive() || event.status !== "completed") return
        if (event.tool === "subagent") {
          const result = event.result
          const metadata = result.metadata as { sessionID?: unknown; status?: unknown } | undefined
          if (metadata?.status === "completed" && typeof metadata.sessionID === "string" && result.content !== undefined) {
            const childID = metadata.sessionID
            const input = event.input as { prompt?: unknown } | undefined
            try {
              const history = await ctx.session.context({ sessionID: childID as SessionID })
              if (!alive()) return
              const prompt = typeof input?.prompt === "string"
                ? history.findLast(entry => entry.type === "user" && entry.text.endsWith(input.prompt as string))
                : history.findLast(entry => entry.type === "user")
              if (prompt !== undefined) {
                const lines = drain(shared, runKey(childID, prompt.id))
                if (lines.length > 0) {
                  const content = typeof result.content === "string" ? withLogged(result.content, lines)
                    : result.content.map((part, index) => part.type === "text" && index === result.content!.length - 1 ? { ...part, text: withLogged(part.text, lines) } : part)
                  event.result = { ...result, content }
                }
              }
            } catch { if (alive()) warn(childID, "foreground report note") }
          }
        }
        if (typeof event.sessionID === "string") await maybeClaimReview(event.sessionID, "step")
      })

      type CheckedCursor = { id: string; created: number; order: number }
      function parseCursor(value: unknown): CheckedCursor | undefined {
        if (typeof value === "string") return { id: value, created: -1, order: -1 }
        if (!isPlainObject(value)) return undefined
        if (typeof value.id === "string" && typeof value.created === "number") {
          const order = typeof value.order === "number" ? value.order : -1
          return { id: value.id, created: value.created, order }
        }
        return undefined
      }

      /** Serializes cursor read-compare-write per session so concurrent checks can never move it backwards. */
      function advanceCursor(sessionID: string, candidate: CheckedCursor): Promise<void> {
        const checkedKey = `checked/${sessionID}`
        const previous = shared.cursorUpdates.get(sessionID)
        const run = (async () => {
          if (previous !== undefined) await previous.catch(() => {})
          if (!alive()) return
          const current = parseCursor(await ctx.storage.get(checkedKey))
          if (!alive()) return
          const newer = current === undefined || candidate.created > current.created ||
            (candidate.created === current.created && candidate.order > current.order)
          if (newer) await ctx.storage.set(checkedKey, candidate)
        })()
        shared.cursorUpdates.set(sessionID, run)
        return run.finally(() => { if (shared.cursorUpdates.get(sessionID) === run) shared.cursorUpdates.delete(sessionID) })
      }

      async function surfaceLate(child: string, rKey: string, parent: string, agent: string, notes: readonly Note[]) {
        if (notes.length === 0 || !alive()) return
        if (!shared.rendered.has(rKey)) {
          appendNotes(shared.unsurfaced, rKey, notes)
          return
        }
        const extra = shared.unsurfaced.get(rKey)
        const all = extra === undefined ? notes : [...extra, ...notes]
        const text = lateNote(child, agent, all.map(surfaceLine))
        await ctx.session.synthetic({ sessionID: parent as SessionID, id: createMessageID(), text,
          description: "Sub-agent inefficiencies", resume: false })
        shared.unsurfaced.delete(rKey)
      }

      async function afterRun(eventID: string, sessionID: string) {
        if (!alive()) return
        const session = await ctx.session.get({ sessionID: sessionID as SessionID })
        if (!alive() || canonicalPath(session.location.directory) !== locationDir) return
        const finished = await withClaim(shared, `run/${eventID}`, async () => {
          if (!alive()) return false
          let isClean = shared.eventClean.get(eventID)
          if (isClean === undefined) {
            isClean = shared.clean.get(sessionID) === true
            shared.clean.delete(sessionID)
            putBounded(shared.eventClean, eventID, isClean)
          }
          if (session.parentID === undefined || session.agent === undefined) return true
          const agent: string = session.agent
          const root = projectRoot(session.location.directory)
          const savedTarget = shared.eventTarget.get(eventID)
          if (savedTarget?.kind === "answer" || (savedTarget === undefined && options.answerAgents.includes(agent))) {
            let answer: { id: string; text: string } | undefined
            if (savedTarget?.kind === "answer") {
              answer = { id: savedTarget.id, text: savedTarget.text }
            } else {
              answer = answerText(await ctx.session.context({ sessionID: sessionID as SessionID }))
              if (!alive()) return false
              if (answer === undefined) return true
              putBounded(shared.eventTarget, eventID, { kind: "answer", id: answer.id, text: answer.text })
            }
            const answerKey = `answer/${answer.id}`
            return await withClaim(shared, answerKey, async () => {
              if (!alive()) return false
              if (await ctx.storage.get(answerKey) !== undefined) {
                shared.recorded.delete(answerKey)
                return true
              }
              if (!alive()) return false
              if (!shared.recorded.has(answerKey)) {
                const notes = await recordAll(root, dedupeItems(parseAnswer(answer.text)))
                putBounded(shared.recorded, answerKey, notes)
              }
              if (!alive()) return false
              await ctx.storage.set(answerKey, true)
              shared.recorded.delete(answerKey)
              return true
            })
          }
          let checkTarget: Extract<EventTarget, { kind: "check" }>
          if (savedTarget?.kind === "check") {
            checkTarget = savedTarget
          } else {
            if (!options.checkAgents.includes(agent) || !isClean) return true
            if (providerCapabilities(session.model?.providerID).auxiliary.efficiencyMode === "answer-only") return true
            const history = await ctx.session.context({ sessionID: sessionID as SessionID })
            if (!alive()) return false
            if (maintenanceRun(history)) return true
            const cursor = parseCursor(await ctx.storage.get(`checked/${sessionID}`))
            if (!alive()) return false
            const start = runStart(history, cursor?.id)
            const prompt = history.findLast(entry => entry.type === "user")
            const rKey = prompt === undefined ? undefined : runKey(sessionID, prompt.id)
            if (toolCalls(history, start) < options.minToolCalls) {
              if (rKey !== undefined) shared.logged.delete(rKey)
              return true
            }
            const lastIndex = history.findLastIndex(entry => entry.type === "assistant")
            if (lastIndex < 0) {
              if (rKey !== undefined) shared.logged.delete(rKey)
              return true
            }
            const last = history[lastIndex]
            checkTarget = { kind: "check", id: last.id, created: last.time.created, order: lastIndex, rKey }
            putBounded(shared.eventTarget, eventID, checkTarget)
          }
          const checkKey = `check/${checkTarget.id}`
          const replyKey = `checked/${sessionID}/${checkTarget.id}`
          const candidate: CheckedCursor = { id: checkTarget.id, created: checkTarget.created, order: checkTarget.order }
          return await withClaim(shared, checkKey, async () => {
            if (!alive()) return false
            if (await ctx.storage.get(replyKey) !== undefined) {
              await advanceCursor(sessionID, candidate)
              shared.recorded.delete(checkKey)
              shared.surfaced.delete(checkKey)
              if (checkTarget.rKey !== undefined) shared.logged.delete(checkTarget.rKey)
              return true
            }
            let notes = shared.recorded.get(checkKey)
            if (notes === undefined) {
              const earlier = checkTarget.rKey === undefined ? undefined : shared.logged.get(checkTarget.rKey)
              const loggedTitles = earlier === undefined ? [] : [...new Set(earlier.map(note => note.title))]
              const seen = new Set(earlier === undefined ? [] : earlier.map(note => dedupeKey(note.scope, note.title)))
              const reply = await ctx.session.generate({ sessionID: sessionID as SessionID, prompt: checkPrompt(loggedTitles) }, { signal: lifetime.signal })
              if (!alive()) return false
              const fresh = dedupeItems(parseReply(reply.text), seen)
              notes = await recordAll(root, fresh)
              putBounded(shared.recorded, checkKey, notes)
            }
            if (!alive()) return false
            if (checkTarget.rKey !== undefined && !shared.surfaced.has(checkKey)) {
              await surfaceLate(sessionID, checkTarget.rKey, session.parentID!, agent, notes)
              addBounded(shared.surfaced, checkKey)
            }
            if (!alive()) return false
            await ctx.storage.set(replyKey, true)
            await advanceCursor(sessionID, candidate)
            shared.recorded.delete(checkKey)
            shared.surfaced.delete(checkKey)
            if (checkTarget.rKey !== undefined) shared.logged.delete(checkTarget.rKey)
            return true
          })
        })
        if (finished) {
          shared.eventClean.delete(eventID)
          shared.eventTarget.delete(eventID)
        }
      }

      void (async () => {
        for await (const event of ctx.event.subscribe({ signal: lifetime.signal, types: ["session.execution.succeeded"] })) {
          if (event.type !== "session.execution.succeeded" || !alive()) continue
          const eventLoc = (event as { location?: { directory?: string } }).location?.directory
          if (eventLoc !== undefined && canonicalPath(eventLoc) !== locationDir) continue
          const sessionID = event.data.sessionID
          if (!shared.eventClean.has(event.id) && idleClean.has(sessionID)) {
            const ok = idleClean.get(sessionID) === true
            idleClean.delete(sessionID)
            shared.clean.delete(sessionID)
            putBounded(shared.eventClean, event.id, ok)
          }
          void afterRun(event.id, sessionID).catch(() => { if (alive()) warn(sessionID, "end-of-run check") })
        }
      })().catch(() => { if (alive()) console.warn("Efficiency stopped observing finished sub-agents; logging continues.") })

      return async () => {
        lifetime.abort()
        idleClean.clear()
        warned.clear()
      }
    },
  }
}
