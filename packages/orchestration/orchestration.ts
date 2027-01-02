import type { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import type { SessionContext, SessionIdleBackground } from "@opencode/plugin/promise/session"
import type { Info } from "@opencode/plugin/promise/tool"
import { harnessBackground, runResumePreflights } from "@opencode-kit/core/capabilities"
import { isAutomation, withKitMetadata } from "@opencode-kit/core/messages"
import { NO_RUN_REPORT, resumedReport, runReportText } from "@opencode-kit/core/orchestration-reports"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { createMessageID, type MessageID } from "@opencode-kit/core/runtime"
import { Schema } from "effect"
import { isMaintenanceRequest, isRestartNotice, type OrchestrationStore, type Participant } from "./orchestration-store.ts"

export { NO_RUN_REPORT, resumedReport, runReportText }
import { BACKGROUND_PREFIX, backgroundWork, compactWork, describeBackground, snapshot, type BackgroundWork } from "./orchestration-work.ts"
import { createLeadReporting, leadReportNote } from "./lead-reporting.ts"
import { recordNotice } from "@opencode-kit/core/notice-origin"

type SessionID = SessionContext["sessionID"]
type Metadata = Parameters<Plugin.Context["session"]["synthetic"]>[0]["metadata"]
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
export const orchestrationTool = "orchestration"
export const REPORT_PREFIX = "orchestration/report/"
export const EXECUTION_PREFIX = "orchestration/execution/"
export const REGISTRATION_PREFIX = "orchestration/registration/"
export const AUTO_REPORT_PREFIX = "orchestration/automatic-report/"
const AUTO_RECEIPT_PREFIX = "orchestration/automatic-receipt/"
export const lifecycleNote = "Orchestration lifecycle: a run report alone does not complete an assignment. Explicit drop completes and releases an idle child branch. Root completion sweeps idle descendants; running sessions or background work block completion and are named. Complete releases by default; use retain:true only for follow-up. " +
  "Retained warmth expires after three hours without genuine root task activity; maintenance does not renew it. Orchestration release only stops retention."
export const controlDescription = "Inspect or control your own task and descendant branches. scope is explicit: session targets one participant; branch includes its descendants. " +
  "Status execution covers only model work: an idle participant can still own running background shells or workers, listed in background, with its active descendants' in branchBackground. Work is in progress while either is non-empty. " +
  "Status is compact: finished idle descendants show only sessionID, task and retained; a shell command over 160 characters is a preview with commandLength; in branch scope, branchBackground shells omit the command their owner's entry shows. verbose:true adds full commands, warmth, cache, refresh and report details. " +
  "Pause lets the current step finish, then stops before another model step; native UI may call this cancelled, but the session, task and warmth remain. " +
  "Cancel immediately interrupts the current run; it does not delete or release the participant. Resume requires genuine input and sends a later run report. " +
  "Steer stores instructions for the next task step without waking an idle or paused session. " +
  "Whole-harness (Antigravity) children run each task as one step and accept only genuine delegated input, so steer and resume refuse them and change nothing: wait for the report, then send a native subagent follow-up by sessionID (refused from 200k tokens) or start a fresh task. Pause there takes effect only after the whole task. " +
  "Root or branch completion sweeps idle descendants and refuses running sessions or background work; an interim report alone is not task completion. " +
  "You cannot pause or cancel yourself; select a child branch. Release stops warming, not execution or outstanding work; subagent_keep is the keep/drop interface. " + lifecycleNote

export type ControlInput = {
  action: "status" | "pause" | "resume" | "steer" | "cancel" | "complete" | "release"
  scope: "session" | "branch"
  sessionID?: string
  text?: string
  retain?: boolean
  verbose?: boolean
}
type Execution = "running" | "idle" | "interrupted" | "failed"
type ExecutionFact = { version: 1; state: Execution; at: number; seq: number; owner?: string }
type Registration = { version: 1; childID: string; parentID: string; rootID: string; recall: boolean }
type Report = { version: 1; sessionID: string; inputID: string; text: string; recipients: { sessionID: string; messageID: string }[];
  result: { state: string; text: string } | null; automatic?: boolean; executionAt?: number }
export function delegationDescription(text: string): string {
  const description = text
  return description.includes(lifecycleNote) ? description : `${description}\n\n${lifecycleNote}`
}

function nativeResult(result: Awaited<ReturnType<Info["execute"]>>) {
  const content = result.content
  return { ...result, content: content === undefined ? lifecycleNote : typeof content === "string" ? `${content}\n\n${lifecycleNote}`
    : [...content, { type: "text" as const, text: lifecycleNote }] }
}
export type OrchestrationControls = {
  completeHandoff(sessionID: string): Promise<string>
  run(caller: string, input: ControlInput): Promise<string>
  drop(caller: string, sessionIDs: readonly string[]): Promise<void>
  pauseBoundary(sessionID: string, messages: SessionContext["messages"]): Promise<boolean>
  reportBoundary(sessionID: string, messages: SessionContext["messages"]): Promise<boolean>
  /** Whether input admitted while a gated step settles may run at once: not for a paused or completed task, whose held input stays parked. */
  resumable(sessionID: string): Promise<boolean>
  /** Whether this session has running/uncertain execution, active/running descendants, uncollected background work, or pending reports. */
  hasActiveBranchWork(sessionID: string): Promise<boolean>
  dispose(): void
}

// Plugin instances at different locations share the durable store. Serialize
// branch controls and report delivery across those instances too.
type Shared = { writes: Map<string, Promise<void>>; owner: string }
const sharedKey = Symbol.for("local.orchestration-controls")
const registry = globalThis as Record<symbol, Shared | undefined>
if (registry[sharedKey] === undefined) registry[sharedKey] = { writes: new Map(), owner: randomUUID() }
const shared = registry[sharedKey]

function executionFact(value: unknown): ExecutionFact | undefined {
  if (value === undefined) return undefined
  const fact = value as ExecutionFact
  if (fact === null || typeof fact !== "object" || fact.version !== 1 || !["running", "idle", "interrupted", "failed"].includes(fact.state) ||
    !Number.isFinite(fact.at) || !Number.isSafeInteger(fact.seq) || (fact.owner !== undefined && typeof fact.owner !== "string"))
    throw new Error("Invalid orchestration execution record")
  return fact
}

function registration(value: unknown): Registration | undefined {
  if (value === undefined) return undefined
  const item = value as Registration
  if (item === null || typeof item !== "object" || item.version !== 1 || typeof item.childID !== "string" || typeof item.parentID !== "string" ||
    typeof item.rootID !== "string" || typeof item.recall !== "boolean") throw new Error("Invalid orchestration registration record")
  return item
}

async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = shared.writes.get(key)
  const task = (async () => { if (previous !== undefined) await previous.catch(() => {}); return await work() })()
  const done = task.then(() => {}, () => {})
  shared.writes.set(key, done)
  try { return await task } finally { if (shared.writes.get(key) === done) shared.writes.delete(key) }
}

function readReport(value: unknown): Report | undefined {
  if (value === undefined) return undefined
  const report = value as Report
  if (report === null || typeof report !== "object" || report.version !== 1 || typeof report.sessionID !== "string" ||
    typeof report.inputID !== "string" || typeof report.text !== "string" || !Array.isArray(report.recipients) ||
    (report.result !== null && (typeof report.result !== "object" || typeof report.result?.state !== "string" || typeof report.result?.text !== "string")) ||
    report.recipients.some(item => typeof item.sessionID !== "string" || typeof item.messageID !== "string")) throw new Error("Invalid orchestration report record")
  return report
}

/** Only direction from an ancestor is marked as such; a session can also address itself. */
function directed(action: "steer" | "resume", caller: string, target: string): Metadata {
  const metadata = { source: "orchestration", action, from: caller }
  return target === caller ? metadata : withKitMetadata(metadata, { kind: "parent", origin: "parent" })
}

export async function setupOrchestration(ctx: Plugin.Context, store: OrchestrationStore,
  isMaintenance: (sessionID: string) => boolean, executionOwner: string = shared.owner,
  runtimeState?: { isRunning?: (sessionID: string) => boolean; isObserved?: (sessionID: string) => boolean }): Promise<OrchestrationControls> {
  const lifetime = new AbortController()
  const reportKey = (id: string) => `${REPORT_PREFIX}${id}`
  const executionKey = (id: string) => `${EXECUTION_PREFIX}${id}`
  const registrationKey = (id: string) => `${REGISTRATION_PREFIX}${id}`
  const getSession = (id: string) => ctx.session.get({ sessionID: id as SessionID })
  // The session's selected model decides which provider serves its next step,
  // including a first run that has produced no cache record yet.
  const capabilitiesOf = async (id: string) => providerCapabilities((await getSession(id)).model?.providerID).orchestration
  const recovering = new Map<string, Registration>()
  const warned = new Set<string>()
  const leadReporting = createLeadReporting(ctx, store, serialized)
  await leadReporting.install(leadReporting.report)
  if (leadReporting.enabled) await ctx.session.hook("generate", async event => {
    // Transient cache maintenance must see the same history view as real work.
    await leadReporting.boundary(event.sessionID, event.messages)
  })

  async function executionState(id: string): Promise<Execution | undefined> {
    const fact = executionFact(await ctx.storage.get(executionKey(id)))
    if (fact === undefined) return undefined
    // A previous process may have stopped before saving its terminal event.
    // Its running fact proves neither current activity nor idleness. The normal
    // unknown-state pause note can safely establish a new confirmed boundary.
    if (fact.state === "running" && fact.owner !== executionOwner) return undefined
    const session = await getSession(id)
    // A new native execution that began while this plugin was unavailable makes
    // an older terminal record insufficient evidence of idleness. Never infer
    // idle from history alone: a provider can still be generating its next reply.
    if (session.time.busy !== undefined && session.time.busy > fact.at) return undefined
    return fact.state
  }

  async function recordExecution(id: string, fact: ExecutionFact) {
    return await serialized(executionKey(id), async () => {
      const previous = executionFact(await ctx.storage.get(executionKey(id)))
      if (previous !== undefined && previous.seq >= fact.seq) return false
      await ctx.storage.set(executionKey(id), fact)
      return true
    })
  }

  // Missing native sessions and transient lookup failures both propagate. Neither
  // is permission to remove a participant or to guess an ownership relationship.
  async function authorized(caller: string, target: string) {
    const seen = new Set<string>()
    let id: string | undefined = target
    while (id !== undefined && !seen.has(id)) {
      if (id === caller) return
      seen.add(id)
      id = (await getSession(id)).parentID
    }
    throw new Error(`Session ${target} is outside this session's descendant tree. Nothing was changed.`)
  }

  async function ensure(id: string, seen = new Set<string>()): Promise<Participant> {
    const existing = await store.get(id)
    if (existing !== undefined) return existing
    if (seen.has(id)) throw new Error("Cyclic native session ancestry")
    seen.add(id)
    const session = await getSession(id)
    const agent = session.agent === undefined ? null : session.agent
    const title = session.title === undefined ? "" : session.title
    if (session.parentID === undefined) return await store.registerRoot({ sessionID: id, agent, title })
    const parent = await ensure(session.parentID, seen)
    return await store.registerChild({ sessionID: id, parentID: parent.sessionID, rootID: parent.rootID, agent, title })
  }

  async function recoverRegistration(childID: string) {
    try {
      let pending = recovering.get(childID)
      if (pending === undefined) pending = registration(await ctx.storage.get(registrationKey(childID)))
      if (pending === undefined) return
      await authorized(pending.parentID, childID)
      const child = await getSession(childID)
      if (child.parentID !== pending.parentID) throw new Error("Native progress supplied a non-child session")
      await ensure(pending.parentID)
      await store.registerChild({ sessionID: child.id, parentID: pending.parentID, rootID: pending.rootID,
        agent: child.agent === undefined ? null : child.agent, title: child.title === undefined ? "" : child.title })
      if (pending.recall) {
        // Confirmed native attachment, not the attempt, resumes a paused task.
        await store.resume(childID)
        // A direct-parent recall does not replace a higher ancestor's receipt.
      }
      await ctx.storage.remove(registrationKey(childID))
      recovering.delete(childID)
      warned.delete(childID)
    } catch {
      if (!warned.has(childID)) {
        warned.add(childID)
        console.warn(`Orchestration registration unavailable for ${childID}; native execution/reporting continues and registration will retry.`)
      }
    }
  }

  async function selection(caller: string, input: ControlInput) {
    const targetID = input.sessionID === undefined ? caller : input.sessionID
    await authorized(caller, targetID)
    const target = await store.get(targetID)
    if (target === undefined) throw new Error(`Session ${targetID} has no registered orchestration task.`)
    const targets = [target, ...(input.scope === "branch" ? await store.descendants(targetID) : [])]
    for (const item of targets) await authorized(caller, item.sessionID)
    return targets
  }

  async function activate(sessionID: string) {
    const seen = new Set<string>()
    let current: string | null = sessionID
    while (current !== null && !seen.has(current)) {
      seen.add(current)
      const item = await store.get(current)
      if (item === undefined) throw new Error(`Missing registered ancestor ${current}`)
      await store.reopenTask(current)
      await store.retain(current)
      current = item.parentID
    }
  }

  async function report(sessionID: string, outcome: Execution, key = reportKey(sessionID)) {
    await serialized(key, async () => {
      let pending = readReport(await ctx.storage.get(key))
      if (pending === undefined) return
      const receipt = `${AUTO_RECEIPT_PREFIX}${sessionID}/${pending.inputID}`
      if (pending.automatic && await ctx.storage.get(receipt) !== undefined) { await ctx.storage.remove(key); return }
      if (pending.result === null) {
        const history = await ctx.session.context({ sessionID: sessionID as SessionID })
        if (!history.some(message => message.id === pending!.inputID)) return
        const text = resumedReport(history, pending.inputID, pending.automatic === true)
        if (!pending.automatic && text === undefined && (isMaintenance(sessionID) || isMaintenanceRequest(history.filter(message => message.type === "user" || message.type === "synthetic")
          .map(message => ({ role: "user", content: message.text, metadata: message.metadata }))))) return
        if (outcome === "idle" && text === undefined) return
        const participant = await store.get(sessionID)
        const state = participant?.control === "paused" ? "paused" : outcome === "idle" ? "returned" : outcome
        pending = { ...pending, result: { state, text: text === undefined || text === "" ? NO_RUN_REPORT : text } }
        // Freeze the task response before any retry or later maintenance turn.
        await ctx.storage.set(key, pending)
      }
      const result = pending.result!
      const nativeParent = (await getSession(sessionID)).parentID
      for (const recipient of pending.recipients) {
        // V2.3 owns every idle report to the direct parent, including resumes.
        if (!pending.automatic && recipient.sessionID === nativeParent) continue
        const recipientState = await store.get(recipient.sessionID)
        await ctx.session.synthetic({ sessionID: recipient.sessionID as SessionID, id: recipient.messageID as MessageID,
          description: `${pending.automatic ? "Subagent" : "Resumed subagent"} ${result.state}`,
          metadata: { source: "orchestration", childID: sessionID, state: result.state, inputID: pending.inputID },
          text: runReportText(sessionID, pending.automatic === true, result.state, result.text),
          resume: recipientState === undefined || (recipientState.control === "running" && recipientState.task === "active"), delivery: "steer" })
      }
      // Automatic reports retain their input receipt: replaying hooks/events or
      // reloading a location must never enroll the same wake-up a second time.
      if (pending.automatic) await ctx.storage.set(receipt, true)
      await ctx.storage.remove(key)
    })
  }

  async function recoverReports(sessionID?: string, outcome?: Execution, terminalAt?: number) {
    await leadReporting.recover()
    // Retry both inherited pre-2.3 automatic receipts and ancestor-only resume
    // receipts. Transient maintenance produces no terminal event to retry on.
    for (const prefix of [sessionID === undefined ? AUTO_REPORT_PREFIX : `${AUTO_REPORT_PREFIX}${sessionID}/`,
      sessionID === undefined ? REPORT_PREFIX : reportKey(sessionID)]) {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix,
          ...(after === undefined ? {} : { after }) })
        for (const entry of page.entries) {
          const pending = readReport(entry.value)
          if (pending === undefined) continue
          if (terminalAt !== undefined && pending.executionAt !== undefined && pending.executionAt > terminalAt) continue
          const state = outcome === undefined ? await executionState(pending.sessionID) : outcome
          // Frozen results are safe to retry even if the child is running again.
          const returned = outcome === undefined && state === undefined && pending.result === null && resumedReport(
            await ctx.session.context({ sessionID: pending.sessionID as SessionID }), pending.inputID, true) !== undefined
          if (pending.result !== null || returned || (state !== undefined && state !== "running"))
            await report(pending.sessionID, returned || state === undefined ? "idle" : state, entry.key)
        }
        after = page.next
      } while (after !== undefined)
    }
  }

  async function completedIn(rootID: string | undefined) {
    return new Set((await store.list({ task: "completed", rootID })).map(item => item.sessionID))
  }

  async function background(sessionID: string, history: History, completed: ReadonlySet<string>) {
    const saved = await ctx.storage.get(`${BACKGROUND_PREFIX}${sessionID}`) as SessionIdleBackground[] | undefined
    return backgroundWork(sessionID, history, saved === undefined ? [] : saved, completed)
  }

  /** Whether a session is actively executing or has unconfirmed post-restart busy state.
   * Unlike `executionState`, a normal idle chat with no execution record and no open `time.busy` returns false. */
  async function isRunningOrUncertain(id: string): Promise<boolean> {
    if (runtimeState?.isRunning?.(id) === true) return true
    const fact = executionFact(await ctx.storage.get(executionKey(id)))
    if (fact?.state === "running" && fact.owner === executionOwner) return true
    const session = await getSession(id)
    const time = session.time as { busy?: number; idle?: number }
    if (fact?.state === "running" && (time.idle === undefined || time.idle < fact.at)) return true
    const busyWithoutIdle = time.busy !== undefined && (time.idle === undefined || time.busy > time.idle)
    if (busyWithoutIdle && (fact === undefined || fact.at < time.busy! || runtimeState?.isObserved?.(id) !== true)) return true
    return false
  }

  async function hasActiveBranchWork(sessionID: string): Promise<boolean> {
    if (await isRunningOrUncertain(sessionID)) return true
    const participant = await store.get(sessionID)
    const descendants = participant === undefined ? [] : await store.descendants(sessionID)
    if (descendants.some(child => child.task === "active")) return true
    for (const pending of recovering.values()) {
      if (pending.parentID === sessionID || pending.rootID === sessionID) return true
    }
    const targetIDs = [sessionID, ...descendants.map(child => child.sessionID)]
    const targetSet = new Set(targetIDs)
    if (harnessBackground().some(item => targetSet.has(item.owner))) return true
    const completed = participant === undefined ? new Set<string>() : await completedIn(participant.rootID)
    // Check root's own reports and history first.
    if (await ctx.storage.get(reportKey(sessionID)) !== undefined) return true
    if (await leadReporting.pending(sessionID)) return true
    if ((await ctx.storage.scan({ prefix: `${AUTO_REPORT_PREFIX}${sessionID}/` })).entries.length > 0) return true
    const rootHistory = await ctx.session.context({ sessionID: sessionID as SessionID })
    if ((await background(sessionID, rootHistory, completed)).length > 0) return true
    if (descendants.length === 0) return false
    // Completed descendants already passed completion blockers; skip full history loads unless
    // storage still holds a saved background snapshot for them.
    const descendantActive = await Promise.all(descendants.map(async child => {
      const id = child.sessionID
      if (await isRunningOrUncertain(id)) return true
      if (await ctx.storage.get(reportKey(id)) !== undefined) return true
      if (await leadReporting.pending(id)) return true
      if ((await ctx.storage.scan({ prefix: `${AUTO_REPORT_PREFIX}${id}/` })).entries.length > 0) return true
      const saved = await ctx.storage.get(`${BACKGROUND_PREFIX}${id}`) as SessionIdleBackground[] | undefined
      if (saved === undefined || saved.length === 0) return false
      const history = await ctx.session.context({ sessionID: id as SessionID })
      return backgroundWork(id, history, saved, completed).length > 0
    }))
    return descendantActive.some(Boolean)
  }

  async function completionBlockers(caller: string, targets: readonly Participant[]): Promise<string[]> {
    const blockers: string[] = []
    const completed = await completedIn(targets[0]?.rootID)
    for (const item of targets) {
      const history = await ctx.session.context({ sessionID: item.sessionID as SessionID })
      blockers.push(...(await background(item.sessionID, history, completed)).map(describeBackground))
      if (await leadReporting.pending(item.sessionID)) blockers.push(`${item.sessionID}: explicit parent report is still awaiting delivery`)
      if (item.sessionID === caller) continue // This control tool is the caller's current task step.
      const reports = await ctx.storage.scan({ prefix: `${AUTO_REPORT_PREFIX}${item.sessionID}/` })
      if (reports.entries.length > 0 || await ctx.storage.get(reportKey(item.sessionID)) !== undefined)
        blockers.push(`${item.sessionID}: run report is still awaiting delivery`)
      const execution = await executionState(item.sessionID)
      const maintenance = isMaintenance(item.sessionID) && isMaintenanceRequest(history.filter(message => message.type === "user" || message.type === "synthetic")
        .map(message => ({ role: "user", content: message.text, metadata: message.metadata })))
      if (execution === "running" && !maintenance) blockers.push(`${item.sessionID}: run is active (still executing when checked, with no final result from this run at that point; a result for it seen only in your own reasoning is not real)`)
      if (execution === undefined && item.control !== "paused") blockers.push(`${item.sessionID}: no confirmed idle boundary; wait for its report or pause acknowledgement`)
    }
    return blockers
  }

  async function finish(caller: string, targets: readonly Participant[], retain: ReadonlySet<string>) {
    if (targets.length === 0) return
    const blockers = await completionBlockers(caller, targets)
    if (blockers.length > 0) throw new Error(`Cannot complete: ${blockers.join("; ")}. Nothing was completed or released.`)
    // Preflight the entire selection before mutation; finish deepest children first.
    for (const item of [...targets].reverse()) {
      await store.completeTask(item.sessionID)
      if (retain.has(item.sessionID)) await store.retain(item.sessionID)
      else await store.release(item.sessionID, { descendants: false, reason: "Assignment completed" })
    }
  }

  async function drop(caller: string, sessionIDs: readonly string[]) {
    const owner = await store.get(caller)
    if (owner === undefined) throw new Error("No registered orchestration task for this session. Nothing was changed.")
    await serialized(`branch/${owner.rootID}`, async () => {
      const targets = new Map<string, Participant>()
      for (const id of sessionIDs) {
        const item = await store.get(id)
        if (item === undefined || item.parentID !== caller || (await getSession(id)).parentID !== caller)
          throw new Error(`Session ${id} is not a registered direct child. Nothing was changed.`)
        for (const target of [item, ...await store.descendants(id)]) { await authorized(caller, target.sessionID); targets.set(target.sessionID, target) }
      }
      await finish(caller, [...targets.values()], new Set())
    })
  }

  async function run(caller: string, input: ControlInput): Promise<string> {
    if (input.retain !== undefined && input.action !== "complete") throw new Error("retain is only supported with complete. Nothing was changed.")
    const owner = await store.get(caller)
    if (owner === undefined) {
      if (input.action === "status") return "No registered orchestration task for this session. Inspection did not enroll or retain it."
      throw new Error("No registered orchestration task for this session. Native delegation registers its participants; nothing was changed.")
    }
    return await serialized(`branch/${owner.rootID}`, async () => {
      const targets = await selection(caller, input)
      if (input.action === "status") {
        const completed = await completedIn(owner.rootID)
        // Background work outlives the run that started it: an idle participant can still own a running shell.
        const owned = new Map<string, Promise<{ work: BackgroundWork[] } | { error: string }>>()
        const ownedBy = (sessionID: string) => {
          if (!owned.has(sessionID)) owned.set(sessionID, ctx.session.context({ sessionID: sessionID as SessionID })
            .then(async history => ({ work: await background(sessionID, history, completed) }), (error: unknown) => ({ error: `${sessionID}: ${error instanceof Error ? error.message : String(error)}` })))
          return owned.get(sessionID)!
        }
        const participants = await Promise.all(targets.map(async item => {
          const execution = item.sessionID === caller ? "running" : await executionState(item.sessionID)
          const active = (await store.descendants(item.sessionID)).filter(child => child.task === "active")
          const own = await ownedBy(item.sessionID)
          const below = await Promise.all(active.map(child => ownedBy(child.sessionID)))
          const backgroundErrors = [own, ...below].flatMap(result => "error" in result ? [result.error] : [])
          const pendingResumeReport = await ctx.storage.get(reportKey(item.sessionID)) !== undefined
          const pendingParentReport = await leadReporting.pending(item.sessionID)
          const identity = { sessionID: item.sessionID, parentID: item.parentID, role: item.role, task: item.task, control: item.control, retained: item.retained,
            execution: execution === undefined ? "unknown" : execution }
          const outstandingDescendants = active.map(child => child.sessionID)
          const branchWork = below.flatMap(result => "work" in result ? result.work : [])
          if (input.verbose !== true) {
            const settled = item !== targets[0] && item.task === "completed" && (execution === "idle" || execution === "interrupted") &&
              item.unavailable === null && !pendingResumeReport && !pendingParentReport && backgroundErrors.length === 0 &&
              outstandingDescendants.length === 0 && "work" in own && own.work.length === 0
            if (settled) return { sessionID: item.sessionID, task: item.task, retained: item.retained }
            return { ...identity,
              ...(item.unavailable === null ? {} : { unavailable: item.unavailable }),
              ...(pendingResumeReport ? { pendingResumeReport } : {}), ...(pendingParentReport ? { pendingParentReport } : {}),
              outstandingDescendants,
              background: "work" in own ? own.work.map(work => compactWork(work, false)) : null,
              // Active descendants are always listed themselves in branch scope.
              branchBackground: branchWork.map(work => compactWork(work, input.scope === "branch")),
              ...(backgroundErrors.length === 0 ? {} : { backgroundErrors }) }
          }
          const warmth = await store.warmth(item.sessionID)
          const { excludeFromMaintenanceWarmth } = await capabilitiesOf(item.sessionID)
          return {
            ...identity,
            warmth: excludeFromMaintenanceWarmth ? { ...warmth, eligible: false, reason: "Whole-harness tasks are retained without maintenance inference." } : warmth,
            refreshOutstanding: item.refresh.outstanding !== null, cache: item.cache, unavailable: item.unavailable,
            refresh: { attempts: item.refresh.attempts, successes: item.refresh.successes, failures: item.refresh.failures, skips: item.refresh.skips,
              consecutiveFailures: item.refresh.consecutiveFailures, retryAt: item.refresh.retryAt,
              lastAttempt: item.refresh.lastAttempt, lastSuccess: item.refresh.lastSuccess, lastFailure: item.refresh.lastFailure,
              lastSkip: item.refresh.lastSkip, lastError: item.refresh.lastError, lastSkipReason: item.refresh.lastSkipReason, lastUsage: item.refresh.lastUsage },
            pendingResumeReport,
            leadReports: await leadReporting.enrolled(item.sessionID) ? "explicit" : "native",
            pendingParentReport,
            outstandingDescendants,
            background: "work" in own ? own.work : null,
            branchBackground: branchWork,
            backgroundErrors,
          }
        }))
        return input.verbose === true ? JSON.stringify(participants, null, 2) : `[\n${participants.map(item => JSON.stringify(item)).join(",\n")}\n]`
      }
      if ((input.action === "resume" || input.action === "steer") && (input.text === undefined || input.text.trim() === ""))
        throw new Error(`${input.action} needs genuine task input in text. Nothing was changed.`)
      if (input.action === "resume") {
        for (const item of targets) {
          const session = await getSession(item.sessionID)
          await runResumePreflights({ id: item.sessionID, parentID: session.parentID,
            agent: session.agent === undefined ? (item.agent === null ? undefined : item.agent) : session.agent, model: session.model })
        }
      }
      if (input.action === "resume" || input.action === "steer") {
        // An Antigravity task is one bridge request that reads only genuine user
        // turns: a steer cannot reach it mid-run and its synthetic note would wake
        // a model call the harness rejects, failing the finished run and its report.
        const harness: string[] = []
        for (const item of targets) {
          const { supportsSteer, supportsResume } = await capabilitiesOf(item.sessionID)
          if (!(input.action === "steer" ? supportsSteer : supportsResume)) harness.push(item.sessionID)
        }
        if (harness.length > 0) throw new Error(`${input.action} cannot reach whole-harness (Antigravity) ${harness.join(", ")}: it runs each task as one step and accepts only genuine delegated input. Nothing was changed. ` +
          "Wait for its report, then send a native subagent follow-up by sessionID from its direct parent (follow-ups are refused from 200k tokens), or start a fresh task with a summary.")
      }
      if (input.action === "cancel" && targets.some(item => item.sessionID === caller))
        throw new Error("Select a descendant to cancel. A tool cannot synchronously interrupt its own execution. Nothing was changed.")
      if (input.action === "pause" && targets.some(item => item.sessionID === caller))
        throw new Error("You cannot pause yourself: the gate would also block your own resume input. Select a child branch instead. No task control state was changed.")
      if (input.action === "complete") {
        const explicit = new Set(targets.map(item => item.sessionID))
        if (targets[0].parentID === null && input.scope === "session") targets.push(...await store.descendants(targets[0].sessionID))
        for (const item of targets) await authorized(caller, item.sessionID)
        const selected = new Set(targets.map(item => item.sessionID))
        const unfinished = new Set<string>()
        for (const item of targets) for (const child of await store.descendants(item.sessionID)) if (child.task === "active" && !selected.has(child.sessionID)) unfinished.add(child.sessionID)
        if (unfinished.size > 0) throw new Error(`Cannot complete: unfinished descendants ${[...unfinished].join(", ")}. Use scope:branch to sweep their idle assignments.`)
        const retained = targets.filter(item => explicit.has(item.sessionID) ? input.retain === true : item.task === "completed" && item.retained)
        await finish(caller, targets, new Set(retained.map(item => item.sessionID)))
      } else if (input.action === "release") {
        for (const item of targets) await store.release(item.sessionID, { descendants: false, reason: "Explicit orchestration release" })
      } else if (input.action === "pause") {
        for (const item of targets) {
          await store.requestPause(item.sessionID)
          const execution = await executionState(item.sessionID)
          if (execution !== undefined && execution !== "running") await store.markPaused(item.sessionID)
          // After reload native Session.Info may lack an idle/outcome field.
          // One admitted control note reaches the gate without a model call,
          // even when there is no currently running execution to reach it.
          if (execution === undefined) await ctx.session.synthetic({ sessionID: item.sessionID as SessionID, id: createMessageID(),
            description: "Orchestration pause boundary", text: "A safe-boundary task pause was requested. Do not start another task step.",
            metadata: withKitMetadata({ source: "orchestration", action: "pause", from: caller }, { kind: "pause-boundary" }), resume: true, delivery: "steer" })
        }
      } else if (input.action === "cancel") {
        for (const item of targets) await ctx.session.interrupt({ sessionID: item.sessionID as SessionID, resume: false })
      } else if (input.action === "steer") {
        for (const item of targets) {
          const text = `Task direction from ancestor ${caller}:\n${input.text!}`
          const id = createMessageID()
          if (item.sessionID !== caller) recordNotice("parent", item.sessionID, id, text)
          await ctx.session.synthetic({ sessionID: item.sessionID as SessionID, id,
            text, description: "Orchestration direction",
            metadata: directed("steer", caller, item.sessionID), delivery: "steer", resume: false })
        }
      } else if (input.action === "resume") {
        // Native owns the direct-parent report. Only an initiating higher
        // ancestor needs an additional durable receipt.
        for (const item of targets) {
          const execution = await executionState(item.sessionID)
          if (item.control !== "paused" && (execution === undefined || execution === "running"))
            throw new Error(`Session ${item.sessionID} has no confirmed idle/pause boundary. Use steer while it runs, or wait for pause acknowledgement. Nothing was changed.`)
        }
        for (const item of targets) {
          const key = reportKey(item.sessionID)
          await serialized(key, async () => {
            if (readReport(await ctx.storage.get(key)) !== undefined) throw new Error(`Session ${item.sessionID} already has a pending resumed-run report. Use steer, or native subagent recall.`)
            const recipients = new Set(caller === item.parentID ? [] : [caller])
            recipients.delete(item.sessionID)
            const pending: Report = { version: 1, sessionID: item.sessionID, inputID: createMessageID(), text: input.text!, result: null,
              recipients: [...recipients].map(sessionID => ({ sessionID, messageID: createMessageID() })) }
            if (recipients.size > 0) await ctx.storage.set(key, pending)
            await store.resume(item.sessionID)
            await activate(item.sessionID)
            const text = `Resume task from ancestor ${caller}:\n${pending.text}`
            if (item.sessionID !== caller) recordNotice("parent", item.sessionID, pending.inputID, text)
            await ctx.session.synthetic({ sessionID: item.sessionID as SessionID, id: pending.inputID as MessageID,
              text, description: "Orchestration resume",
              metadata: directed("resume", caller, item.sessionID), delivery: "steer", resume: true })
          })
        }
      }
      const result = targets.map(item => item.sessionID).join(", ")
      return input.action === "pause" ? `Pause requested: ${result}. The current step may still be finishing; status distinguishes pause-requested from paused. Native cancellation labels do not release these tasks.`
        : input.action === "cancel" ? `Current runs interrupted where active: ${result}. Sessions, task membership and retention are preserved.`
        : `${input.action}: ${result}.`
    })
  }

  const controls: OrchestrationControls = {
    run,
    drop,
    async completeHandoff(sessionID) {
      if ((await getSession(sessionID)).parentID !== undefined) throw new Error("Only top-level sessions may hand off.")
      await ensure(sessionID)
      return run(sessionID, { action: "complete", scope: "branch" })
    },
    reportBoundary: leadReporting.boundary,
    async pauseBoundary(sessionID, messages) {
      const item = await store.get(sessionID)
      if (item === undefined || isMaintenanceRequest(messages)) return false
      const pending = messages.slice(messages.findLastIndex(message => message.role === "assistant") + 1).filter(message => message.role === "user" && !isRestartNotice(message))
      // A finished sub-agent's leftover automation must not restart it. A completed main conversation still runs its
      // automations: they are scheduled work, such as a reminder, and holding one would lose it.
      const held = (message: (typeof pending)[number]) => message.metadata?.source === "subagent" || message.metadata?.source === "claude-recovery" ||
        (item.parentID !== null && isAutomation(message))
      if (item.task === "completed" && pending.length > 0 && pending.every(held)) return true
      if (item.control === "running") return false
      await store.markPaused(sessionID)
      return true
    },
    async resumable(sessionID) {
      const item = await store.get(sessionID)
      return item === undefined || (item.task !== "completed" && item.control === "running")
    },
    hasActiveBranchWork,
    dispose: () => lifetime.abort(),
  }

  await ctx.tool.transform(editor => {
    editor.add({ name: orchestrationTool, description: controlDescription, options: { codemode: false },
      input: Schema.Struct({
        action: Schema.Literals(["status", "pause", "resume", "steer", "cancel", "complete", "release"]),
        scope: Schema.Literals(["session", "branch"]).annotate({ description: "Select one session or its entire descendant branch. Root completion always sweeps idle descendants." }),
        sessionID: Schema.optional(Schema.String.annotate({ description: "Your session or a descendant; omit to target your own task." })),
        text: Schema.optional(Schema.String.annotate({ description: "Required genuine task input for resume or steer." })),
        retain: Schema.optional(Schema.Boolean.annotate({ description: "Complete only: explicitly retain warmth for follow-up instead of releasing (still bounded by root inactivity)." })),
        verbose: Schema.optional(Schema.Boolean.annotate({ description: "Status only: full details for every participant. Omit for routine checks." })),
      }),
      async execute(input, context) { return { content: await run(context.sessionID, input) } },
    })
    editor.update("subagent", tool => {
      tool.description = delegationDescription(tool.description)
      if (leadReporting.enabled) tool.description += `\n\n${leadReportNote}`
      const execute = tool.execute
      tool.execute = async (input, context) => {
        const parent = await ensure(context.sessionID)
        await activate(parent.sessionID)
        const effective = { ...input }
        if (typeof input.sessionID === "string") {
          const native = await getSession(input.sessionID)
          if (native.parentID !== context.sessionID) throw new Error("Native subagent recall must target your direct child; use orchestration for a descendant branch.")
          await ensure(input.sessionID)
        }
        const observed = new Set<string>()
        const result = await execute(effective, { ...context, async progress(update) {
          if (typeof update.sessionID === "string") {
            const childID = update.sessionID
            if (!observed.has(childID)) {
              const history = await ctx.session.context({ sessionID: childID as SessionID })
              // A native recall may attach to an unfinished automatic run. Its
              // watcher takes over that result, but not an older frozen report.
              let after: string | undefined
              do {
                const page = await ctx.storage.scan({ prefix: `${AUTO_REPORT_PREFIX}${childID}/`, ...(after === undefined ? {} : { after }) })
                for (const entry of page.entries) await serialized(entry.key, async () => {
                  const pending = readReport(await ctx.storage.get(entry.key))
                  if (pending === undefined || pending.result !== null || resumedReport(history, pending.inputID, true) !== undefined) return
                  await ctx.storage.set(`${AUTO_RECEIPT_PREFIX}${childID}/${pending.inputID}`, true)
                  await ctx.storage.remove(entry.key)
                })
                after = page.next
              } while (after !== undefined)
            }
            observed.add(childID)
            const pending: Registration = { version: 1, childID, parentID: parent.sessionID, rootID: parent.rootID, recall: input.sessionID === childID }
            recovering.set(childID, pending)
            try { await ctx.storage.set(registrationKey(childID), pending) }
            catch { /* The in-memory record also retries after native execution and on child lifecycle events. */ }
            await recoverRegistration(childID)
            if (input.sessionID === undefined) await leadReporting.enroll(childID)
          }
          await context.progress(update)
        } })
        for (const id of observed) await recoverRegistration(id)
        return nativeResult(result)
      }
    })
  })

  // The request hook receives the already-lowered JSON schema, regardless of
  // whether native registration used Effect, Standard Schema or JSON Schema.
  await ctx.session.hook("context", async event => {
    const tool = event.tools.subagent
    if (tool === undefined) return
    tool.description = delegationDescription(tool.description)
    if (leadReporting.enabled && !tool.description.includes(leadReportNote)) tool.description += `\n\n${leadReportNote}`
  })

  // A compaction hides earlier launches and results. Save what is still
  // outstanding first, so completion neither misses work nor waits for work
  // whose result was compacted. A failure here must not end the agent's turn.
  await ctx.session.hook("compaction", async event => {
    try {
      const history = await ctx.session.context({ sessionID: event.sessionID })
      await ctx.storage.set(`${BACKGROUND_PREFIX}${event.sessionID}`, snapshot(await background(event.sessionID, history, new Set())))
    } catch { console.warn(`Background work could not be saved before compacting ${event.sessionID}.`) }
  })

  await ctx.session.hook("experimental.idle", async event => {
    await ctx.storage.set(`${BACKGROUND_PREFIX}${event.sessionID}`, event.background)
    const item = await store.get(event.sessionID)
    if (item?.control === "pause-requested") await store.markPaused(event.sessionID)
  })

  void (async () => {
    for await (const event of ctx.event.subscribe({ signal: lifetime.signal,
      types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] })) {
      const sessionID = event.data.sessionID
      let execution: Execution = event.type === "session.execution.started" ? "running" : event.type === "session.execution.succeeded" ? "idle"
        : event.type === "session.execution.failed" ? "failed" : "interrupted"
      try {
        if (execution !== "running") {
          try {
            const quiet = await leadReporting.settled(sessionID, event.type === "session.execution.interrupted")
            if (quiet) execution = "idle"
          } catch { console.warn(`Lead report bookkeeping unavailable for ${sessionID}; native execution evidence is preserved`) }
        }
        // Observe before participant filtering: native execution can begin before
        // registration finishes. Durable sequence numbers also reject late copies.
        const fresh = await recordExecution(sessionID, { version: 1, state: execution, at: event.created, seq: event.durable.seq, owner: executionOwner })
        if (!fresh) continue
        await recoverRegistration(sessionID)
        const item = await store.get(sessionID)
        if (item === undefined) continue
        if (execution === "running") continue
        if (item?.control === "pause-requested") await store.markPaused(sessionID)
        await report(sessionID, execution)
        await recoverReports(sessionID, execution, event.created)
      } catch { console.warn(`Orchestration state/report update unavailable for ${sessionID}; participant retained.`) }
    }
  })().catch(() => { if (!lifetime.signal.aborted) console.warn("Orchestration execution observation stopped; participant records retained.") })

  // A child whose native call completed during a bookkeeping outage can be idle
  // on reload, with no later lifecycle event to trigger repair.
  try {
    let after: string | undefined
    do {
      const page = await ctx.storage.scan({ prefix: REGISTRATION_PREFIX, ...(after === undefined ? {} : { after }) })
      for (const entry of page.entries) {
        try {
          const pending = registration(entry.value)
          if (pending !== undefined) { recovering.set(pending.childID, pending); await recoverRegistration(pending.childID) }
        } catch { console.warn(`Invalid pending orchestration registration ${entry.key}; record retained.`) }
      }
      after = page.next
    } while (after !== undefined)
  } catch { console.warn("Orchestration registration recovery temporarily unavailable; saved records retained.") }

  try { await recoverReports() }
  catch { console.warn("Orchestration automatic report recovery temporarily unavailable; saved reports retained.") }
  // Retry a failed delivery even for a released child that will receive no more
  // maintenance events. Only queued records are scanned, never receipt history.
  let retrying = false
  const retry = setInterval(() => {
    if (retrying) return
    retrying = true
    void recoverReports().catch(() => {
      if (!lifetime.signal.aborted) console.warn("Orchestration automatic report retry unavailable; saved reports retained.")
    }).finally(() => { retrying = false })
  }, 5000)
  retry.unref()
  lifetime.signal.addEventListener("abort", () => clearInterval(retry), { once: true })

  return controls
}
