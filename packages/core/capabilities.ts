// The optional peer registry: what one plugin can offer the others without either importing the other. Every slot works
// with nothing registered, and each `register*`/`provide*` returns the function that withdraws exactly that registration.
//
// Plugins are loaded separately, once per location, and reloaded on their own, so the registry lives with the process and
// several instances of one plugin are normally registered at once.
import { posix, win32 } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionCompaction } from "@opencode/plugin/promise/session"

type Context = Plugin.Context
export type Dispose = () => void

/** Contributions of one plugin share an `id`: only its newest instance is asked. Lower `order` comes first, then `id`. */
export interface Ordered {
  readonly id: string
  readonly order: number
}

// ---- User attention ----

/** Whether the user is away from this conversation now. Throws if that cannot be read. */
export type IsAway = (sessionID: string) => Promise<boolean>
/** `text` passes through an outside service. */
export interface UserPage {
  readonly sessionID: string
  readonly level: "soon" | "issue"
  readonly text: string
}
export type SendPage = (request: UserPage) => Promise<void>

// ---- Completion guards ----

/** A tool call that would finish, hand off or stop work. */
export interface CompletionGuardInput {
  readonly ctx: Context
  readonly tool: string
  readonly input: unknown
  readonly sessionID: string
}
export interface CompletionGuard {
  /** The reason to refuse the call, or undefined to allow it. */
  check(input: CompletionGuardInput): Promise<string | undefined>
}

// ---- Processes and harness runtimes ----

/** Marks items that live inside a harness's process, where the process scan cannot tell them apart. */
export const HARNESS_MACHINE = "antigravity"

export type ScannedItem = {
  ref: string
  machine: { id: string }
  pid: number
  started: number
  owner: string
  kind: string
  executable: string
  cwd?: string
  rssMB?: number
  processes?: number
  stop: { method: string }
}
export type StopOutcome = "stopped" | "already gone" | "identity changed" | "unverified" | "failed" | "busy"
export type Decision = { state: "open" } | { state: "kept"; reason: string; by: string; at: number }

export interface ProcessDecisionsProvider {
  /** Decisions by item `ref`. */
  decisions(): Promise<ReadonlyMap<string, Decision>>
}

/** `executable` names the tool only, because every listing shows it. The command, which can hold secrets, goes in `origin`. */
export type HarnessItem = ScannedItem & { origin?: { callID: string; command: string } }

/** `covers` names the work for the record; `focus` is what the harness is told to keep in mind and do next. */
export interface HarnessCompactionRequest {
  readonly by: "agent" | "user"
  readonly covers: string
  readonly focus: string
}

/** The user's own `/compact`, with the request OpenCode would have summarized. */
export type HarnessCompactionNow = Pick<SessionCompaction, "messages" | "system" | "agent" | "tools"> & {
  /** Used when the chat is idle. */
  readonly focus: string
  /** Used instead when the chat is in the middle of a turn, which then compacts and goes on. */
  readonly midTurn: HarnessCompactionRequest
}

export interface HarnessCompactionResult {
  readonly tokensBefore: number
  readonly tokensAfter: number
}

export interface HarnessCompactionLive {
  readonly focus: string
  /** Minimum context tokens required before compacting; checked against the live meter when supplied. */
  readonly minTokens?: number
}

export type HarnessLiveCompactionResult =
  | ({ readonly status: "compacted" } & HarnessCompactionResult)
  | { readonly status: "skipped"; readonly reason: string }

export interface HarnessCompactionEvent {
  readonly sessionID: string
  readonly by: "agent" | "user" | "auto" | "idle"
  readonly covers: string
  readonly tokensBefore: number
  readonly tokensAfter: number
  /** The latest history entry before the step in which it happened. */
  readonly afterID?: string
  readonly at: number
}

type SessionModel = { model?: { providerID?: string } }

export interface HarnessRuntime {
  /** Whether this chat belongs to this harness (has a live/closing runtime or uses its provider). */
  owns?(sessionID: string, session?: SessionModel): boolean
  /** Background work inside the harness's processes, of all its chats, until those processes are confirmed gone. */
  background(): HarnessItem[]
  /** Stops exactly this item: "already gone" if it ended before the harness could act, whatever runs in its place. */
  stop(item: ScannedItem): Promise<StopOutcome>
  /** Gives this chat no new work, as far as the harness can refuse it, until the returned function is called. Undefined for
   * a chat without a harness process. */
  hold(sessionID: string): (() => void) | undefined
  /** What a handoff of this chat would cut off, one line each. */
  handoffBlockers(sessionID: string): string[]
  /** Ends this chat's turn and process. Rejects unless both are confirmed over, and, leaving the process running, if there
   * is something to cut off after all. True if the chat had any. */
  settle(sessionID: string): Promise<boolean>
  /** Compacts with this chat's next step. False if no turn of this chat is open here. */
  requestCompaction?(sessionID: string, request: HarnessCompactionRequest): boolean
  /** Undefined when it did not compact now. Either way the runtime answers OpenCode's own compaction request with the outcome. */
  compactNow?(sessionID: string, input: HarnessCompactionNow): Promise<HarnessCompactionResult | undefined>
  /** Compacts a live, idle harness session without spawning a retired process or routing through OpenCode's compaction request.
   * Returns undefined when this runtime does not hold a live session for `sessionID`. */
  compactLive?(sessionID: string, input: HarnessCompactionLive): Promise<HarnessLiveCompactionResult | undefined>
}

export interface HarnessCompactionObserver {
  onCompacted(event: HarnessCompactionEvent): void | Promise<void>
  onFailed(sessionID: string): void | Promise<void>
}

// ---- Compaction ----

/** `child` marks a sub-agent. `used` counts compactions that used the allowance; `remaining` is what is left of it. */
export type CompactionState = { enabled: boolean; used: number; remaining: number; latest?: string; child?: boolean }

export interface CheckpointAdviceInput {
  readonly ctx: Context
  readonly sessionID: string
  readonly tokens: number
  readonly state: CompactionState
  /** Undefined when the model's details could not be read. */
  readonly model: Awaited<ReturnType<Context["model"]["list"]>>["data"][number] | undefined
  /** Whether the chat's harness writes the summary itself. */
  readonly harness: boolean
}
export interface CheckpointAdvice {
  /** Rises with urgency; a higher stage than the last one announced is worth a note at once. */
  readonly stage: number
  /** Far enough past the compaction point that a sub-agent is compacted for it. */
  readonly critical: boolean
  readonly text: string
  /** The note's one-line Desktop label. */
  readonly description: string
}

/** Answers for the location it is registered for. Calls carry the caller's `ctx`, which reads the chat. */
export interface CompactionProvider {
  state(ctx: Context, sessionID: string): Promise<CompactionState | undefined>
  checkpointAdvice(input: CheckpointAdviceInput): CheckpointAdvice | undefined | Promise<CheckpointAdvice | undefined>
  /** True when a compaction is on its way. */
  compactOverdue(ctx: Context, sessionID: string, messageID: string): Promise<boolean>
  inherit(ctx: Context, previousSessionID: string, sessionID: string): Promise<void>
}

// ---- Wrap-up, warming, routing, reports and edits ----

export interface WrapUpInput {
  readonly ctx: Context
  readonly sessionID: string
}
export interface WrapUpContributor extends Ordered {
  contribute(input: WrapUpInput): Promise<string | undefined>
}

export interface WarmGate {
  allowed(sessionID: string): Promise<boolean>
  failed?(sessionID: string): Promise<void>
}

export type RouteModel = { providerID: string; id: string }

export interface ResumePreflightTarget {
  readonly id: string
  readonly parentID?: string
  readonly agent?: string
  readonly model?: RouteModel
}
/** Rejects when the session must not be resumed. */
export type ResumePreflight = (target: ResumePreflightTarget) => Promise<void>

/** The model for an auxiliary `session.generate` call, or undefined for a session this route does not know. */
export type GenerateRoute = (ctx: Context, sessionID: string) => Promise<RouteModel | undefined>

export interface ReportInput {
  readonly ctx: Context
  /** The sub-agent that reported. */
  readonly sessionID: string
  readonly parentID: string
  readonly agent: string
  /** The prompt that started the run, when the caller has it. */
  readonly prompt?: string
  /** The parent's message carrying the report, when it arrived as one. */
  readonly messageID?: string
  readonly content: string
}
export interface ReportEnricher extends Ordered {
  /** The report's new content, built on what earlier enrichers made of it. */
  enrich(input: ReportInput): Promise<string>
}

type HistoryEntry = Awaited<ReturnType<Context["session"]["context"]>>[number]
export type ToolPart = Extract<Extract<HistoryEntry, { type: "assistant" }>["content"][number], { type: "tool" }>
export interface EditExtractor {
  /** Extractors sharing an `id` are one plugin's instances: only the newest is asked. Without one, each is asked. */
  readonly id?: string
  /** Paths a tool call changed, as given in its input; none for a call it does not recognize. */
  extract(part: ToolPart): readonly string[]
}

/** Whether this session has running execution, active/running descendants, uncollected background work, or pending reports. */
export type ActiveBranchWork = (sessionID: string) => Promise<boolean>
/** Whether this session is a completed/handed-off predecessor that should not be compacted while idle. */
export type HandedOffSession = (sessionID: string) => Promise<boolean>

// ---- Registry ----

// Each registration gets its own entry, so registering one value twice still gives two independent registrations.
type Entry<T> = { readonly value: T }
type Slot<T> = Set<Entry<T>>
type Scoped<T> = { readonly directory: string; readonly provider: T }

const createRegistry = () => ({
  isAway: new Set() as Slot<Scoped<IsAway>>,
  sendPage: new Set() as Slot<Scoped<SendPage>>,
  completionGuards: new Set() as Slot<CompletionGuard>,
  harnessRuntimes: new Set() as Slot<HarnessRuntime>,
  harnessCompactionObservers: new Set() as Slot<HarnessCompactionObserver>,
  processDecisions: new Set() as Slot<ProcessDecisionsProvider>,
  compaction: new Set() as Slot<Scoped<CompactionProvider>>,
  wrapUpContributors: new Set() as Slot<WrapUpContributor>,
  warmGates: new Set() as Slot<WarmGate>,
  resumePreflights: new Set() as Slot<ResumePreflight>,
  generateRoutes: new Set() as Slot<GenerateRoute>,
  reportEnrichers: new Set() as Slot<ReportEnricher>,
  editExtractors: new Set() as Slot<EditExtractor>,
  openRouterProviders: new Set() as Slot<Scoped<readonly string[]>>,
  activeBranchWork: new Set() as Slot<Scoped<ActiveBranchWork>>,
  handedOffSessions: new Set() as Slot<Scoped<HandedOffSession>>,
})

type Registry = ReturnType<typeof createRegistry>

const KEY = Symbol.for("opencode-kit.capabilities.v1")
const host = globalThis as unknown as Record<symbol, Partial<Registry> | undefined>

// Older copies of this module already loaded in the same process may have created the
// shared registry without newer slots; initialize any missing slot lazily in place.
function getRegistry(): Registry {
  const existing = host[KEY]
  if (existing === undefined) {
    const created = createRegistry()
    host[KEY] = created
    return created
  }
  if (existing.isAway === undefined) existing.isAway = new Set()
  if (existing.sendPage === undefined) existing.sendPage = new Set()
  if (existing.completionGuards === undefined) existing.completionGuards = new Set()
  if (existing.harnessRuntimes === undefined) existing.harnessRuntimes = new Set()
  if (existing.harnessCompactionObservers === undefined) existing.harnessCompactionObservers = new Set()
  if (existing.processDecisions === undefined) existing.processDecisions = new Set()
  if (existing.compaction === undefined) existing.compaction = new Set()
  if (existing.wrapUpContributors === undefined) existing.wrapUpContributors = new Set()
  if (existing.warmGates === undefined) existing.warmGates = new Set()
  if (existing.resumePreflights === undefined) existing.resumePreflights = new Set()
  if (existing.generateRoutes === undefined) existing.generateRoutes = new Set()
  if (existing.reportEnrichers === undefined) existing.reportEnrichers = new Set()
  if (existing.editExtractors === undefined) existing.editExtractors = new Set()
  if (existing.openRouterProviders === undefined) existing.openRouterProviders = new Set()
  if (existing.activeBranchWork === undefined) existing.activeBranchWork = new Set()
  if (existing.handedOffSessions === undefined) existing.handedOffSessions = new Set()
  return existing as Registry
}

getRegistry()

function register<T>(slot: Slot<T>, value: T): Dispose {
  const entry: Entry<T> = { value }
  slot.add(entry)
  return () => { slot.delete(entry) }
}

/** In registration order. A copy, so a plugin unloading during an awaited call does not disturb the round. */
const all = <T>(slot: Slot<T>): T[] => [...slot].map(entry => entry.value)

/** Registration key of a directory. Windows paths ignore case, so differently cased spellings share one key. */
export const directoryKey = (directory: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? win32.resolve(directory).toLowerCase() : posix.resolve(directory)

const scoped = <T>(slot: Slot<Scoped<T>>, directory: string): T | undefined => {
  const key = directoryKey(directory)
  return all(slot).findLast(entry => entry.directory === key)?.provider
}

function ordered<T extends Ordered>(slot: Slot<T>): T[] {
  const newest = new Map(all(slot).map(value => [value.id, value]))
  return [...newest.values()].sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))
}

// ---- User attention ----

export class UserPageUnavailableError extends Error {
  readonly code = "user-page-unavailable"
  constructor() {
    super("Paging failed because the page plugin isn't loaded.")
    this.name = "UserPageUnavailableError"
  }
}

export const provideIsAway = (directory: string, provider: IsAway): Dispose =>
  register(getRegistry().isAway, { directory: directoryKey(directory), provider })
export const provideSendPage = (directory: string, provider: SendPage): Dispose =>
  register(getRegistry().sendPage, { directory: directoryKey(directory), provider })

/** The newest registrations for this directory. */
export const isAwayProvider = (directory: string): IsAway | undefined => scoped(getRegistry().isAway, directory)
export const sendPageProvider = (directory: string): SendPage | undefined => scoped(getRegistry().sendPage, directory)

/** Undefined when nothing registered for this directory can tell. Rejects if the state cannot be read. */
export async function isUserAway(directory: string, sessionID: string): Promise<boolean | undefined> {
  return await isAwayProvider(directory)?.(sessionID)
}

/** Rejects with `UserPageUnavailableError` when nothing registered for this directory can page. */
export async function sendUserPage(directory: string, request: UserPage): Promise<void> {
  const send = sendPageProvider(directory)
  if (send === undefined) throw new UserPageUnavailableError()
  await send(request)
}

// ---- Completion guards ----

export const registerCompletionGuard = (guard: CompletionGuard): Dispose => register(getRegistry().completionGuards, guard)

/** Every distinct reason to refuse the call, in registration order; empty allows it. Rejects if any guard does. */
export async function runCompletionGuards(input: CompletionGuardInput): Promise<string[]> {
  const reasons = await Promise.all(all(getRegistry().completionGuards).map(guard => guard.check(input)))
  return [...new Set(reasons.filter(reason => reason !== undefined))]
}

// ---- Process decisions ----

export const registerProcessDecisions = (provider: ProcessDecisionsProvider): Dispose => register(getRegistry().processDecisions, provider)

/** Everyone's decisions by item `ref`; the newest registration wins a conflict. A provider that fails is left out, so its
 * items read as undecided. */
export async function collectProcessDecisions(): Promise<Map<string, Decision>> {
  const found = await Promise.all(all(getRegistry().processDecisions).map(async provider => {
    try { return [...await provider.decisions()] }
    catch {
      console.warn("Process decisions unavailable from one provider; its items are shown as undecided.")
      return []
    }
  }))
  return new Map(found.flat())
}

// ---- Harness runtimes ----

export const registerHarnessRuntime = (runtime: HarnessRuntime): Dispose => register(getRegistry().harnessRuntimes, runtime)
export const registerHarnessCompactionObserver = (observer: HarnessCompactionObserver): Dispose =>
  register(getRegistry().harnessCompactionObservers, observer)

export const harnessRuntimes = (): HarnessRuntime[] => all(getRegistry().harnessRuntimes)
export const hasHarnessRuntime = (): boolean => getRegistry().harnessRuntimes.size > 0
export const hasHarnessForSession = (sessionID: string, session?: SessionModel): boolean =>
  harnessRuntimes().some(runtime => runtime.owns?.(sessionID, session) === true)
export const harnessBackground = (): HarnessItem[] => harnessRuntimes().flatMap(runtime => runtime.background())

export async function stopHarnessItem(item: ScannedItem): Promise<StopOutcome> {
  const runtime = harnessRuntimes().find(entry => entry.background().some(found => found.ref === item.ref))
  return runtime === undefined ? "already gone" : runtime.stop(item)
}

/** Gives this chat no new work until the returned function is called. Undefined when no runtime has a process for it. */
export function holdHarnessForSession(sessionID: string): (() => void) | undefined {
  const holds: (() => void)[] = []
  const release = () => { for (const end of holds.splice(0)) end() }
  try {
    for (const runtime of harnessRuntimes()) {
      const end = runtime.hold(sessionID)
      if (end !== undefined) holds.push(end)
    }
  } catch (error) {
    release()
    throw error
  }
  return holds.length === 0 ? undefined : release
}

export const harnessHandoffBlockers = (sessionID: string): string[] =>
  harnessRuntimes().flatMap(runtime => runtime.handoffBlockers(sessionID))

/** True if any runtime had a turn or process for this chat. Rejects if one cannot confirm it is over. */
export async function settleHarnessForSession(sessionID: string): Promise<boolean> {
  let known = false
  for (const runtime of harnessRuntimes()) if (await runtime.settle(sessionID)) known = true
  return known
}

/** Compacts with this chat's next step. False if no runtime has an open turn for it. */
export const requestHarnessCompaction = (sessionID: string, request: HarnessCompactionRequest): boolean =>
  harnessRuntimes().some(runtime => runtime.requestCompaction?.(sessionID, request) === true)

/** Compacts now, in the first runtime that can. Undefined when none did. */
export async function compactHarnessSession(sessionID: string, input: HarnessCompactionNow): Promise<HarnessCompactionResult | undefined> {
  for (const runtime of harnessRuntimes()) {
    const result = await runtime.compactNow?.(sessionID, input)
    if (result !== undefined) return result
  }
  return undefined
}

/** Compacts a live, idle harness session in the runtime that holds it. Returns `skipped` when no live runtime holds the session. */
export async function compactHarnessLive(sessionID: string, input: HarnessCompactionLive): Promise<HarnessLiveCompactionResult> {
  for (const runtime of harnessRuntimes()) {
    const result = await runtime.compactLive?.(sessionID, input)
    if (result !== undefined) return result
  }
  return { status: "skipped", reason: "no-live-runtime" }
}

/** Observers of different folders write to the same storage, so the first that succeeds is enough. */
async function notifyObserver(sessionID: string, tell: (observer: HarnessCompactionObserver) => void | Promise<void>): Promise<void> {
  for (const observer of all(getRegistry().harnessCompactionObservers).reverse()) {
    try { return await tell(observer) }
    catch (cause) { console.warn(`A compaction of ${sessionID} could not be recorded: ${String(cause)}`) }
  }
}
export const notifyHarnessCompaction = (event: HarnessCompactionEvent): Promise<void> =>
  notifyObserver(event.sessionID, observer => observer.onCompacted(event))
export const notifyHarnessCompactionFailed = (sessionID: string): Promise<void> =>
  notifyObserver(sessionID, observer => observer.onFailed(sessionID))

// ---- Compaction ----

export const registerCompactionProvider = (directory: string, provider: CompactionProvider): Dispose =>
  register(getRegistry().compaction, { directory: directoryKey(directory), provider })

/** The newest registration for this directory. */
export const compactionProvider = (directory: string): CompactionProvider | undefined => scoped(getRegistry().compaction, directory)

// These ask the provider of the caller's own location. Only a missing provider degrades. A provider's own error reaches the caller.
export async function compactionState(ctx: Context, sessionID: string): Promise<CompactionState | undefined> {
  return await compactionProvider(ctx.location.directory)?.state(ctx, sessionID)
}
export async function checkpointAdvice(input: CheckpointAdviceInput): Promise<CheckpointAdvice | undefined> {
  return await compactionProvider(input.ctx.location.directory)?.checkpointAdvice(input)
}
export async function compactOverdue(ctx: Context, sessionID: string, messageID: string): Promise<boolean> {
  const provider = compactionProvider(ctx.location.directory)
  return provider === undefined ? false : await provider.compactOverdue(ctx, sessionID, messageID)
}
export async function inheritCompaction(ctx: Context, previousSessionID: string, sessionID: string): Promise<void> {
  await compactionProvider(ctx.location.directory)?.inherit(ctx, previousSessionID, sessionID)
}

// ---- Wrap-up ----

export const registerWrapUpContributor = (contributor: WrapUpContributor): Dispose => register(getRegistry().wrapUpContributors, contributor)

/** A contributor that has nothing to say or fails is left out rather than blocking the wrap-up. */
export async function collectWrapUpContributions(input: WrapUpInput): Promise<string[]> {
  const texts = await Promise.all(ordered(getRegistry().wrapUpContributors).map(async contributor => {
    try { return await contributor.contribute(input) }
    catch {
      console.warn(`Wrap-up note ${contributor.id} unavailable in ${input.sessionID}; the wrap-up continues without it.`)
      return undefined
    }
  }))
  return texts.filter(text => text !== undefined)
}

// ---- Warm gates ----

export const registerWarmGate = (gate: WarmGate): Dispose => register(getRegistry().warmGates, gate)

/** Whether every gate allows it. A gate that fails denies. */
export async function warmAllowed(sessionID: string): Promise<boolean> {
  for (const gate of all(getRegistry().warmGates)) {
    try { if (!await gate.allowed(sessionID)) return false } catch { return false }
  }
  return true
}
export async function notifyWarmFailed(sessionID: string): Promise<void> {
  for (const gate of all(getRegistry().warmGates)) await gate.failed?.(sessionID)
}

// ---- Account routing ----

export const registerResumePreflight = (check: ResumePreflight): Dispose => register(getRegistry().resumePreflights, check)

/** Runs before any state changes; rejects with the first refusal. */
export async function runResumePreflights(target: ResumePreflightTarget): Promise<void> {
  for (const check of all(getRegistry().resumePreflights)) await check(target)
}

export const registerGenerateRoute = (route: GenerateRoute): Dispose => register(getRegistry().generateRoutes, route)

/** The first registered route that knows the session. A route's error is not skipped. */
export async function resolveGenerateRoute(ctx: Context, sessionID: string): Promise<RouteModel | undefined> {
  for (const route of all(getRegistry().generateRoutes)) {
    const model = await route(ctx, sessionID)
    if (model !== undefined) return model
  }
  return undefined
}

// ---- Reports and edits ----

export const registerReportEnricher = (enricher: ReportEnricher): Dispose => register(getRegistry().reportEnrichers, enricher)

/** The report's content after every enricher. One that fails leaves the content as it was. */
export async function enrichReport(input: ReportInput): Promise<string> {
  let content = input.content
  for (const enricher of ordered(getRegistry().reportEnrichers)) {
    try { content = await enricher.enrich({ ...input, content }) }
    catch { console.warn(`Report detail ${enricher.id} unavailable for ${input.sessionID}; the report continues without it.`) }
  }
  return content
}

export const registerEditExtractor = (extractor: EditExtractor): Dispose => register(getRegistry().editExtractors, extractor)

/** Unique paths, in the order first found. `except` leaves out the extractor with that `id`, for a caller that asks its own. */
export function extractEditedPaths(part: ToolPart, except?: string): string[] {
  const extractors = all(getRegistry().editExtractors)
  const newest = new Map(extractors.map(extractor => [extractor.id, extractor]))
  return [...new Set(extractors
    .filter(extractor => extractor.id === undefined || (extractor.id !== except && newest.get(extractor.id) === extractor))
    .flatMap(extractor => extractor.extract(part)))]
}

// ---- OpenRouter providers ----

/** Registers the active OpenRouter provider IDs for this directory; returns an idempotent disposer. */
export function registerOpenRouterProviders(directory: string, providers: readonly string[]): Dispose {
  const normalized = [...new Set(providers.map(provider => provider.trim()).filter(provider => provider.length > 0))]
  return register(getRegistry().openRouterProviders, { directory: directoryKey(directory), provider: normalized })
}

/** The newest active OpenRouter provider IDs for this directory, or undefined when nothing is registered there. */
export function registeredOpenRouterProviders(directory: string): readonly string[] | undefined {
  const found = scoped(getRegistry().openRouterProviders, directory)
  return found === undefined ? undefined : [...found]
}

// ---- Idle compaction guards ----

export const registerActiveBranchWork = (directory: string, provider: ActiveBranchWork): Dispose =>
  register(getRegistry().activeBranchWork, { directory: directoryKey(directory), provider })

/** Whether the session has active branch work. Fails closed (true) when the registered provider throws; false when none is registered. */
export async function hasActiveBranchWork(directory: string, sessionID: string): Promise<boolean> {
  const check = scoped(getRegistry().activeBranchWork, directory)
  if (check === undefined) return false
  try { return await check(sessionID) } catch { return true }
}

export const registerHandedOffSession = (directory: string, provider: HandedOffSession): Dispose =>
  register(getRegistry().handedOffSessions, { directory: directoryKey(directory), provider })

/** Whether the session is a completed/handed-off predecessor. Fails closed (true) when the registered provider throws; false when none is registered. */
export async function isHandedOffSession(directory: string, sessionID: string): Promise<boolean> {
  const check = scoped(getRegistry().handedOffSessions, directory)
  if (check === undefined) return false
  try { return await check(sessionID) } catch { return true }
}
