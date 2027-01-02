// Gemini, through Google's official `agy acp`, as the lead of an ordinary OpenCode chat. See README.md.
import { StreamEvent, type TextRequest } from "@opencode/ai/effect"
import { Model, Plugin, Provider } from "@opencode/plugin"
import { SessionMessage } from "@opencode/schema/session-message"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import {
  notifyHarnessCompaction as notifyHarnessCompacted,
  notifyHarnessCompactionFailed,
  registerHarnessRuntime as registerHarness,
  resolveGenerateRoute,
  type HarnessCompactionLive,
  type HarnessCompactionNow,
  type HarnessCompactionRequest,
  type HarnessCompactionResult,
  type HarnessLiveCompactionResult,
  type StopOutcome,
} from "@opencode-kit/core/capabilities"
import { attachNoticeStorage, forgetNoticeSession } from "@opencode-kit/core/messages"
import { ANTIGRAVITY_WINDOW, GEMINI_LEAD_MODEL, GEMINI_LEAD_PROVIDER } from "@opencode-kit/core/provider-capabilities"
import type { AccountState } from "./account-watch.ts"
import { CompactionError, LeadChat, type OpenMode, type Step } from "./chat.ts"
import { draining, drainingFor, loaded, unconfirmedExits, type DrainingInstance } from "./draining.ts"
import { readableElsewhere } from "./foreign-history.ts"
import { newIdentity, type ChatIdentity } from "./identity.ts"
import { Inboxes } from "./inbox.ts"
import { asSentToProvider, InputReader, latestStop, QUIET_TEXT, stoppedSince, storedMessages, type Fresh, type History, type Verifier } from "./inputs.ts"
import {
  acpFailure,
  compactionFailure,
  daemonItems,
  formatGeneratePrompt,
  instructionsOf,
  leadTools,
  notSeen,
  ZERO_USAGE,
  type DueCalls,
  type GeminiLeadOptions,
  type ProcessLifetimePolicy,
  type SessionID,
  type SessionInfo,
} from "./plugin-format.ts"
import { sameDirectory } from "./platform-paths.ts"
import { createInteractionHandlers, createSessionVerifier, type OpenForm } from "./plugin-interactions.ts"
import { KIND_HEADER, registerSteps, SESSION_HEADER as HEADER, unsent } from "./provider-package.ts"
import { StepWriter } from "./step-writer.ts"
import { buildCatchUp, splitCatchUp } from "./sync/catch-up.ts"
import { buildCheckpoints } from "./sync/checkpoints.ts"
import { boundary, decide } from "./sync/decide.ts"
import { SessionRecords, type Checkpoint, type SessionRecord } from "./sync/record.ts"
import type { LeadTool } from "./tool-server.ts"

export { instructionsOf, type GeminiLeadOptions, type ProcessLifetimePolicy }

const RECEIPT_MS = 120_000
const SAVE_RETRY_BASE_MS = 500
const SAVE_RETRY_MAX_MS = 60_000
const MAX_TIMER_MS = 2_147_483_647
/** Loading a folder's plugins takes seconds, more if one has to be installed. */
const SUCCESSOR_MS = 30_000
/** OpenCode waits for the plugins to load before it repeats the step. */
const RELOADED_RETRY_MS = 250
const WATCH_RETRY_MS = 100
const MAX_FORK_HOPS = 16
/** How long Stop and unloading wait at most for questions to be withdrawn. Both go on as soon as they are, so only an
 * OpenCode that does not answer makes them wait this long; a shorter limit would let a slow question appear after Stop. */
const WITHDRAW_LIMIT_MS = 5000
/** How long ending a chat's agy waits for the step that called the tool doing so: OpenCode can run a tool before that step is saved. */
const STEP_END_MS = 5000

interface OpenChatOptions {
  readonly sessionID: SessionID
  readonly directory: string
  readonly identity: ChatIdentity
  readonly mode: OpenMode
  readonly tools: readonly LeadTool[]
  readonly systemPrompt: string
  readonly stop: AbortSignal
  readonly due: DueCalls
}

const MODEL_VISIBLE_INPUT_TYPES = new Set(["user", "synthetic", "skill", "shell", "compaction"])

/** Whether OpenCode's stored history has diverged or holds model-visible input after the last settled Gemini reply. */
function hasUnseenLiveHistory(history: History, record: SessionRecord, own: ReadonlySet<string>): boolean {
  if (stoppedSince(latestStop(history), record.lastStop)) return true
  const historyIds = new Set(history.map(entry => entry.id))
  for (const id of record.handled) {
    if (!id.startsWith("added:") && !historyIds.has(id)) return true
  }
  const lastAssistantIndex = history.findLastIndex(entry => entry.type === "assistant")
  if (lastAssistantIndex === -1) return true
  const lastAssistant = history[lastAssistantIndex]
  if (lastAssistant.type !== "assistant") return true
  if (lastAssistant.model?.providerID !== undefined && lastAssistant.model.providerID !== GEMINI_LEAD_PROVIDER) return true
  if (lastAssistant.finish === undefined || lastAssistant.finish === "tool-calls") return true
  if (lastAssistant.content.some(part => part.type === "tool" && (part.state.status === "streaming" || part.state.status === "running"))) return true
  for (const entry of history.slice(lastAssistantIndex + 1)) {
    if (MODEL_VISIBLE_INPUT_TYPES.has(entry.type) && !own.has(entry.id)) return true
  }
  const handled = new Set(record.handled)
  for (const entry of history.slice(0, lastAssistantIndex)) {
    if (MODEL_VISIBLE_INPUT_TYPES.has(entry.type) && !handled.has(entry.id) && !own.has(entry.id)) return true
  }
  return false
}

export function createGeminiLeadPlugin({
  launch,
  receiptMs = RECEIPT_MS,
  idleMs,
  maxProcesses,
  contextLimit,
  maxStepBytes,
  maxToolResultBytes,
  stagingTimeoutMs,
  steerReadMs,
  successorMs = SUCCESSOR_MS,
  generateModel,
  createAccountMonitor,
}: GeminiLeadOptions): Plugin.Plugin {
  if (typeof idleMs !== "number" || !(idleMs > 0) || Number.isNaN(idleMs)) throw new Error("Gemini lead idleMs must be a positive number or Infinity")
  if (typeof maxProcesses !== "number" || (maxProcesses !== Infinity && !Number.isInteger(maxProcesses)) || maxProcesses < 1) throw new Error("Gemini lead maxProcesses must be a positive integer or Infinity")
  return Plugin.define({ id: "local.gemini-lead", async setup(ctx) {
    if (Object.keys(ctx.options).length > 0) throw new Error("The Gemini lead plugin takes no options")
    const instance = randomUUID()
    const lifetime = new AbortController()
    const records = new SessionRecords(ctx.storage)
    const detachNotices = attachNoticeStorage(ctx.storage)
    const monitor = createAccountMonitor === undefined ? undefined : createAccountMonitor()
    let activeAccount: AccountState | undefined
    /** `saving` keeps the writes of one record in order. */
    interface Lead {
      chat: LeadChat
      reader: InputReader
      own: Set<string>
      /** Antigravity account email active when this live process opened, if known. */
      account?: string
      record?: SessionRecord
      persistedRecord?: SessionRecord
      saving: Promise<void>
      idleSince?: number
      saveFailures: number
      saveRetryAt?: number
      timer?: NodeJS.Timeout
      receiptsStopped: boolean
      retiring: boolean
      /** True while an oversized steer was deferred and left out of checkpoints so live follow-up steps do not treat own tool turns as catch-up. */
      hasDeferred: boolean
    }
    const leads = new Map<string, Lead>()
    const instructions = new Map<string, string>()
    const inboxes = new Inboxes()
    const pendingCompactions = new Map<string, HarnessCompactionRequest>()
    /** The latest history entry before each chat's current step. */
    const stepAfterIDs = new Map<string, string>()
    /** What became of the user's last `/compact`, for the answer to OpenCode's own request. */
    const compactionOutcomes = new Map<string, string>()
    /** The user's `/compact`s under way. A stopped one can outlast OpenCode's wait for it. */
    const manualCompactions = new Map<string, Promise<unknown>>()
    /** Compactions being recorded. A step ends only after them, so that whoever hears of its end finds them. */
    const recordings = new Map<string, Promise<unknown>>()
    const recorded = (sessionID: string, work: Promise<void>) => {
      const all = Promise.all([recordings.get(sessionID), work]).finally(() => { if (recordings.get(sessionID) === all) recordings.delete(sessionID) })
      recordings.set(sessionID, all)
    }
    const deletedSessions = new Set<string>()
    /** Steps currently executing (from entry through post-step save), so idle retirement never races a step. */
    const activeSteps = new Map<string, number>()
    /** Open permission questions (`approve`) per chat. */
    const pendingApprovals = new Map<string, number>()
    /** Forms that wait for the user, with what to call once they are answered or dismissed. */
    const openForms = new Map<string, OpenForm>()
    /** In-flight process closes per session so a reopen waits for the retiring agy to exit first. */
    const retiringBySession = new Map<string, Promise<void>>()
    /** This instance's part of `unconfirmedExits`. */
    const ownUnconfirmedExits = new Set<Promise<void>>()
    /** Steps still finding or starting their agy, which `leads` does not show yet. Unloading waits for them. */
    const openings = new Set<Promise<unknown>>()
    /** In-flight process closes (idle retirement, move, delete). Unloading waits for them. */
    const closings = new Set<Promise<unknown>>()
    const withdrawals = new Set<Promise<unknown>>()
    const sessionWithdrawals = new Map<string, Set<Promise<unknown>>>()
    const inFlightRetires = new Map<Promise<void>, { readonly sessionID: string; readonly lead: Lead }>()
    /** Chats being closed, by the session they served, until their process is gone. */
    const closingChats = new Map<LeadChat, string>()
    /** `session.generate` calls until their answer is read to the end. */
    let generating = 0
    /** `unloading` is set by an unload that leaves chats in the middle of a turn. "abandoned" once no other instance took over. */
    let unloading: "draining" | "abandoned" | undefined
    let finished: Promise<void> | undefined
    let openingSlots = 0
    let capPass: Promise<void> | undefined
    const during = <T>(set: Set<Promise<unknown>>, work: Promise<T>): Promise<T> => {
      set.add(work)
      const done = () => { set.delete(work) }
      work.then(done, done)
      return work
    }
    const trackWithdrawal = <T>(sessionID: string, work: Promise<T>): Promise<T> => {
      let pending = sessionWithdrawals.get(sessionID)
      if (pending === undefined) sessionWithdrawals.set(sessionID, pending = new Set())
      pending.add(work)
      const done = () => {
        pending.delete(work)
        if (pending.size === 0 && sessionWithdrawals.get(sessionID) === pending) sessionWithdrawals.delete(sessionID)
      }
      work.then(done, done)
      return during(withdrawals, work)
    }
    const settleWithdrawals = async (sessionID: string): Promise<void> => {
      const pending = sessionWithdrawals.get(sessionID)
      if (pending === undefined || pending.size === 0) return
      await Promise.race([Promise.allSettled([...pending]), delay(WITHDRAW_LIMIT_MS, undefined, { ref: false })])
    }

    const clearTimer = (lead: Lead) => {
      if (lead.timer === undefined) return
      clearTimeout(lead.timer)
      lead.timer = undefined
    }

    const markUnconfirmedExit = (sessionID: string, exited: Promise<void>) => {
      let pending = unconfirmedExits.get(sessionID)
      if (pending === undefined) unconfirmedExits.set(sessionID, pending = new Set())
      pending.add(exited)
      ownUnconfirmedExits.add(exited)
      const clear = () => {
        ownUnconfirmedExits.delete(exited)
        const current = unconfirmedExits.get(sessionID)
        if (current === undefined) return
        current.delete(exited)
        if (current.size === 0) unconfirmedExits.delete(sessionID)
      }
      void exited.then(clear, clear)
    }

    const assertPreviousExited = (sessionID: string) => {
      if (unconfirmedExits.has(sessionID)) {
        throw new Error("Previous Antigravity process for this chat has not exited yet; refusing to reopen the session")
      }
    }

    const trackClosing = (sessionID: string, chat: LeadChat, work: Promise<unknown>): Promise<void> => {
      const recordIfUnconfirmed = () => {
        if (chat.stopping && !chat.processExited) markUnconfirmedExit(sessionID, chat.exited)
      }
      closingChats.set(chat, sessionID)
      void chat.exited.then(() => { closingChats.delete(chat) })
      const settled = work.then(recordIfUnconfirmed, recordIfUnconfirmed)
      const prev = retiringBySession.get(sessionID)
      const chained = prev === undefined ? settled : prev.then(() => settled)
      retiringBySession.set(sessionID, chained)
      closings.add(chained)
      const done = () => {
        closings.delete(chained)
        if (retiringBySession.get(sessionID) === chained) retiringBySession.delete(sessionID)
        finishDraining()
      }
      chained.then(done, done)
      return chained
    }

    const save = (lead: Lead, sessionID: string, state: SessionRecord): Promise<void> => {
      if (deletedSessions.has(sessionID)) return Promise.resolve()
      const { identity } = lead.chat
      const next: SessionRecord = {
        ...state,
        ...(identity === undefined ? {} : { identity }),
        ...(lead.account === undefined ? {} : { account: lead.account }),
      }
      lead.record = next
      const write = lead.saving.then(async () => {
        if (deletedSessions.has(sessionID)) return
        await records.set(sessionID, next)
        lead.saveFailures = 0
        lead.saveRetryAt = undefined
        if (lead.record === next) lead.persistedRecord = next
      })
      lead.saving = write.catch(() => {}) // The caller hears of it; the next write goes ahead.
      return write
    }

    const hasRunningReceipt = (lead: Lead) => lead.chat.receiptedCalls.length > 0 && !lead.receiptsStopped

    const isAccountStale = (lead: Lead): boolean =>
      activeAccount?.kind === "signed-out"
      || (activeAccount?.kind === "signed-in" && lead.account !== undefined && lead.account !== activeAccount.account)

    const isIdle = (sessionID: string, lead: Lead, ignoreSelfRetiring = false): boolean => {
      if (lifetime.signal.aborted) return false
      if (!ignoreSelfRetiring && lead.retiring) return false
      if (!lead.chat.alive) return false
      if ((activeSteps.get(sessionID) ?? 0) > 0) return false
      if ((pendingApprovals.get(sessionID) ?? 0) > 0) return false
      if (inboxes.hasWaiting(sessionID)) return false
      if (lead.chat.busy) return false
      if (hasRunningReceipt(lead)) return false
      return true
    }

    /** Whether an unload would cut something off here. Without a successor, only a running step counts: no other will come. */
    const inFlight = (sessionID: string): boolean => {
      if ((activeSteps.get(sessionID) ?? 0) > 0) return true
      const lead = leads.get(sessionID)
      if (unloading === "abandoned" || lead === undefined || !lead.chat.alive) return false
      return (pendingApprovals.get(sessionID) ?? 0) > 0 || lead.chat.midTurn || hasRunningReceipt(lead)
    }

    /** Ends this chat's agy here as soon as its turn is over, so that the next step opens the saved session in the successor. */
    const drain = (sessionID: string) => {
      const lead = leads.get(sessionID)
      if (lead !== undefined && !inFlight(sessionID)) {
        clearTimer(lead)
        leads.delete(sessionID)
        inboxes.forget(sessionID)
        const ending = async () => {
          await lead.saving
          if (lead.record !== undefined && lead.persistedRecord !== lead.record) {
            await save(lead, sessionID, lead.record).catch(error => console.warn(`Gemini lead: could not save ${sessionID} after a reload (${String(error)})`))
          }
          await lead.chat.close()
        }
        void trackClosing(sessionID, lead.chat, ending().catch(error => console.warn(`Gemini lead: error while closing ${sessionID} after a reload (${String(error)})`)))
      }
      finishDraining()
    }

    const retireBlocked = (lead: Lead, now: number): boolean => lead.saveRetryAt !== undefined && now < lead.saveRetryAt

    const canRetireNow = (sessionID: string, lead: Lead, ignoreSelfRetiring = false, now = Date.now()): boolean =>
      isIdle(sessionID, lead, ignoreSelfRetiring) && !retireBlocked(lead, now)

    const capCounts = () => {
      let retiringInLeads = 0
      let retiringClosing = 0
      for (const { sessionID, lead } of inFlightRetires.values()) {
        if (leads.get(sessionID) === lead) retiringInLeads++
        else retiringClosing++
      }
      return {
        active: leads.size + retiringClosing + openingSlots,
        projected: leads.size - retiringInLeads + openingSlots,
      }
    }

    async function retire(sessionID: string, expected: Lead): Promise<void> {
      if (leads.get(sessionID) !== expected || !canRetireNow(sessionID, expected)) return
      expected.retiring = true
      clearTimer(expected)
      let settled = false
      let work!: Promise<void>
      work = (async () => {
        try {
          await expected.saving
          if (leads.get(sessionID) !== expected || !isIdle(sessionID, expected, true)) return
          if (expected.record !== undefined && expected.persistedRecord !== expected.record) {
            try {
              await save(expected, sessionID, expected.record)
            } catch (error) {
              expected.saveFailures++
              const backoff = Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_BASE_MS * 2 ** (expected.saveFailures - 1))
              expected.saveRetryAt = Date.now() + backoff
              console.warn(`Gemini lead: skipped retiring ${sessionID} because its session record could not be saved (${String(error)})`)
              return
            }
            if (leads.get(sessionID) !== expected || !isIdle(sessionID, expected, true)) return
          }
          leads.delete(sessionID)
          inboxes.forget(sessionID)
          const closing = expected.chat.close().catch(error => {
            console.warn(`Gemini lead: error while retiring ${sessionID} (${String(error)})`)
          })
          await trackClosing(sessionID, expected.chat, closing)
        } finally {
          settled = true
          expected.retiring = false
          inFlightRetires.delete(work)
          if (leads.get(sessionID) === expected) scheduleIdle(sessionID, false)
        }
      })()
      if (!settled) inFlightRetires.set(work, { sessionID, lead: expected })
      await work
    }

    async function enforceCap(): Promise<void> {
      if (maxProcesses === Infinity) return
      while (capPass !== undefined) {
        await capPass
        if (lifetime.signal.aborted || capCounts().active <= maxProcesses) return
      }
      capPass = (async () => {
        const skipped = new Set<string>()
        for (;;) {
          if (lifetime.signal.aborted) return
          const { active, projected } = capCounts()
          if (active <= maxProcesses) return
          if (projected <= maxProcesses) {
            if (inFlightRetires.size === 0) return
            await Promise.race(inFlightRetires.keys())
            continue
          }
          const now = Date.now()
          let victimID: string | undefined
          let victim: Lead | undefined
          let oldest = Infinity
          for (const [id, lead] of leads) {
            if (skipped.has(id) || !canRetireNow(id, lead, false, now) || lead.idleSince === undefined) continue
            if (lead.idleSince < oldest) {
              oldest = lead.idleSince
              victimID = id
              victim = lead
            }
          }
          if (victimID === undefined || victim === undefined) {
            if (inFlightRetires.size > 0) {
              await Promise.race(inFlightRetires.keys())
              continue
            }
            return
          }
          skipped.add(victimID)
          await retire(victimID, victim)
        }
      })()
      try {
        await capPass
      } finally {
        capPass = undefined
      }
    }

    function scheduleIdle(sessionID: string, checkCap = true): void {
      if (unloading !== undefined) return drain(sessionID)
      const lead = leads.get(sessionID)
      if (lead === undefined) return
      if (lifetime.signal.aborted) {
        clearTimer(lead)
        return
      }
      // Drop dead idle processes immediately and track shutdown through confirmed exit; the saved record stays in storage.
      if (!lead.chat.alive && !lead.retiring && (activeSteps.get(sessionID) ?? 0) === 0) {
        clearTimer(lead)
        leads.delete(sessionID)
        inboxes.forget(sessionID)
        const closing = lead.chat.close().catch(error => {
          console.warn(`Gemini lead: error while closing failed chat ${sessionID} (${String(error)})`)
        })
        void trackClosing(sessionID, lead.chat, closing)
        return
      }
      if (!isIdle(sessionID, lead)) {
        clearTimer(lead)
        if (lead.chat.busy || (pendingApprovals.get(sessionID) ?? 0) > 0 || hasRunningReceipt(lead)) lead.idleSince = undefined
        return
      }
      const now = Date.now()
      if (lead.idleSince === undefined) lead.idleSince = now
      clearTimer(lead)
      const blockedUntil = retireBlocked(lead, now) ? lead.saveRetryAt : undefined
      if (isAccountStale(lead)) {
        if (blockedUntil === undefined) {
          void retire(sessionID, lead)
          return
        }
        const wait = Math.min(Math.max(0, blockedUntil - now), MAX_TIMER_MS)
        lead.timer = setTimeout(() => {
          lead.timer = undefined
          if (leads.get(sessionID) !== lead) return
          scheduleIdle(sessionID, false)
        }, wait)
        lead.timer.unref()
        return
      }
      const overCap = leads.size + openingSlots > maxProcesses
      let targetAt: number | undefined
      if (blockedUntil !== undefined) {
        if (overCap) targetAt = blockedUntil
        else if (Number.isFinite(idleMs)) targetAt = Math.max(lead.idleSince + idleMs, blockedUntil)
      } else if (Number.isFinite(idleMs)) {
        targetAt = lead.idleSince + idleMs
      }
      if (targetAt !== undefined) {
        const remaining = Math.max(0, targetAt - now)
        const wait = Math.min(remaining, MAX_TIMER_MS)
        lead.timer = setTimeout(() => {
          lead.timer = undefined
          if (leads.get(sessionID) !== lead) return
          const current = Date.now()
          if (retireBlocked(lead, current)) {
            scheduleIdle(sessionID, false)
            return
          }
          const dueByIdle = Number.isFinite(idleMs) && lead.idleSince !== undefined && current >= lead.idleSince + idleMs
          // Being over the cap is for the cap pass to settle, which picks the chat and counts retirements under way.
          if (dueByIdle) void retire(sessionID, lead)
          else scheduleIdle(sessionID)
        }, wait)
        lead.timer.unref()
      }
      if (checkCap && overCap && blockedUntil === undefined) void enforceCap()
    }

    const unsubscribeAccount = monitor?.subscribe(state => {
      if (lifetime.signal.aborted || state.kind === "unknown") return
      const previous = activeAccount
      activeAccount = state
      if (state.kind === "signed-out") {
        console.warn("Gemini lead: Antigravity signed out; retiring idle Antigravity processes")
      } else {
        const from = previous?.kind === "signed-in" ? ` from ${previous.account}` : ""
        console.warn(`Gemini lead: Antigravity account switched${from} to ${state.account}; retiring idle Antigravity processes`)
      }
      const now = Date.now()
      for (const [sessionID, lead] of [...leads]) {
        if (!isAccountStale(lead)) continue
        if (canRetireNow(sessionID, lead, false, now)) void retire(sessionID, lead)
        else if (isIdle(sessionID, lead)) scheduleIdle(sessionID, false)
      }
    })

    const verifier = (sessionID: SessionID): Verifier => createSessionVerifier(ctx, sessionID)

    const { approve, elicit } = createInteractionHandlers({
      ctx,
      pendingApprovals,
      openForms,
      offersWebsearch: sessionID => leads.get(sessionID)?.chat.offers("websearch") === true,
      onAskStart: sessionID => {
        const current = leads.get(sessionID)
        if (current !== undefined) {
          clearTimer(current)
          current.idleSince = undefined
        }
      },
      onAskEnd: sessionID => { scheduleIdle(sessionID) },
      trackWithdrawal,
    })

    interface OpenAndInstallOptions extends OpenChatOptions {
      readonly installLead: (chat: LeadChat) => Lead
    }

    /** agy starts here. A Stop or an unload ends it wherever it has got to. */
    async function openChat({
      sessionID,
      directory,
      identity,
      mode,
      tools,
      systemPrompt,
      stop,
      due,
    }: OpenChatOptions): Promise<LeadChat> {
      const signal = AbortSignal.any([stop, lifetime.signal])
      signal.throwIfAborted()
      return LeadChat.open({
        sessionID, directory, launch: launch(directory, identity.profile), identity, mode, tools, systemPrompt, receiptMs, ...due, signal, waiting: inboxes.waiting(sessionID),
        contextLimit: contextLimit ?? ANTIGRAVITY_WINDOW,
        ...(maxStepBytes === undefined ? {} : { maxStepBytes }),
        ...(maxToolResultBytes === undefined ? {} : { maxToolResultBytes }),
        ...(stagingTimeoutMs === undefined ? {} : { stagingTimeoutMs }),
        ...(steerReadMs === undefined ? {} : { steerReadMs }),
        // `default` makes agy ask before its own tools run.
        settings: { model: GEMINI_LEAD_MODEL, thought_level: "high", mode: "default" },
        approve: (request, given) => approve(sessionID, directory, request, given),
        elicit: (request, given) => elicit(sessionID, request, given),
        released: chat => released(sessionID, chat),
        stateChanged: chat => { if (leads.get(sessionID)?.chat === chat) scheduleIdle(sessionID) },
        onUnconfirmedExit: exited => markUnconfirmedExit(sessionID, exited),
        onCompacted: event => recorded(sessionID, notifyHarnessCompacted({ sessionID, ...event, ...(stepAfterIDs.has(sessionID) ? { afterID: stepAfterIDs.get(sessionID) } : {}) })),
        onCompactionFailed: reason => {
          console.warn(`Gemini lead: a compaction requested during a turn of ${sessionID} was not seen to happen: ${reason}`)
          recorded(sessionID, notifyHarnessCompactionFailed(sessionID))
        },
      })
    }

    /** Reserves a process slot, retires oldest idle chats if over `maxProcesses`, opens agy, and installs the Lead atomically. */
    async function openAndInstall({ installLead, ...chatOptions }: OpenAndInstallOptions): Promise<Lead> {
      openingSlots++
      try {
        await enforceCap()
        assertPreviousExited(chatOptions.sessionID)
        const chat = await openChat(chatOptions)
        return installLead(chat)
      } finally {
        openingSlots--
      }
    }

    /** agy settled its turn with a receipt, so its session can be resumed as it is. An unload keeps the older, safer record. */
    function released(sessionID: string, chat: LeadChat) {
      const lead = leads.get(sessionID)
      if (lead?.chat !== chat || lead.record === undefined || lifetime.signal.aborted) return
      const status = lead.record.status === "interrupted" ? "interrupted" : "idle"
      save(lead, sessionID, { ...lead.record, status, receipted: chat.receiptedCalls })
        .catch(error => console.warn(`Gemini lead: could not save the receipt of ${sessionID}: ${String(error)}`))
    }

    /** Follows OpenCode's fork lineage to the nearest ancestor with a saved Gemini record. */
    async function findForkSource(session: SessionInfo): Promise<{ readonly sessionID: string; readonly record: SessionRecord } | undefined> {
      const visited = new Set<string>([session.id])
      let current = session.fork?.sessionID
      for (let hop = 0; hop < MAX_FORK_HOPS && current !== undefined; hop++) {
        if (visited.has(current)) return undefined
        visited.add(current)
        const live = leads.get(current)
        const saved = live?.record !== undefined ? live.record : await records.get(current)
        if (saved !== undefined) return { sessionID: current, record: saved }
        const ancestor: SessionInfo | undefined = await ctx.session.get({ sessionID: current }).catch(() => undefined)
        current = ancestor?.fork?.sessionID
      }
      return undefined
    }

    async function close(sessionID: string, forgetRecord = false) {
      const known = leads.get(sessionID)
      if (known !== undefined) clearTimer(known)
      leads.delete(sessionID)
      if (forgetRecord) deletedSessions.add(sessionID)
      if (known !== undefined) {
        const closing = known.chat.close()
        await trackClosing(sessionID, known.chat, closing)
      } else {
        await retiringBySession.get(sessionID)
      }
      if (!forgetRecord) return
      instructions.delete(sessionID)
      inboxes.forget(sessionID)
      for (const map of [pendingCompactions, stepAfterIDs, compactionOutcomes]) map.delete(sessionID)
      await known?.saving
      await Promise.all([records.remove(sessionID), forgetNoticeSession(sessionID)])
    }

    /** Ends a chat's agy from outside its steps: the turn with receipts, then the process with everything in it. A later
     * step resumes the saved session and brings the results. The chat can change during each wait, so `wanted` is asked
     * again after it; "withheld" means it said no and the process runs on. */
    async function endRuntime(sessionID: string, wanted: (chat: LeadChat) => boolean): Promise<StopOutcome | "withheld"> {
      const deadline = Date.now() + STEP_END_MS
      while ((activeSteps.get(sessionID) ?? 0) > 0 && Date.now() < deadline) await delay(10, undefined, { ref: false })
      const lead = leads.get(sessionID)
      if (lead === undefined) {
        await retiringBySession.get(sessionID)
        return unconfirmedExits.has(sessionID) ? "failed" : "already gone"
      }
      if (!wanted(lead.chat)) return "withheld"
      if ((activeSteps.get(sessionID) ?? 0) > 0 || !lead.chat.canYield) return "busy"
      clearTimer(lead)
      let ending = true
      // New steps wait for this from here on.
      await trackClosing(sessionID, lead.chat, (async () => {
        try {
          await lead.chat.yieldTurn()
          await lead.saving
          if (lead.record !== undefined && lead.persistedRecord !== lead.record) {
            await save(lead, sessionID, lead.record).catch(error => console.warn(`Gemini lead: could not save ${sessionID} before stopping its agy (${String(error)})`))
          }
          // agy can start something of its own until its turn is over.
          ending = wanted(lead.chat)
        } finally {
          clearTimer(lead)
          if (ending) {
            if (leads.get(sessionID) === lead) leads.delete(sessionID)
            await lead.chat.close()
          }
        }
      })())
      if (!ending) {
        scheduleIdle(sessionID)
        return "withheld"
      }
      return lead.chat.exitedCleanly ? "stopped" : "failed"
    }

    const handoffBlockers = (sessionID: string): string[] => {
      const chat = leads.get(sessionID)?.chat
      if (chat === undefined || !chat.alive) return []
      const own = chat.running.map(call => `Antigravity's ${call.name}`)
      if (own.length === 0 && (pendingApprovals.get(sessionID) ?? 0) > 0) own.push("a tool of Antigravity's that waits for approval")
      return [...own, ...(chat.openCalls > 1 ? ["another OpenCode tool this chat is running"] : [])]
    }

    const requestCompaction = (sessionID: string, request: HarnessCompactionRequest): boolean => {
      if (leads.get(sessionID)?.chat.active !== true) return false
      pendingCompactions.set(sessionID, request)
      return true
    }

    /** The user's own `/compact` between turns, on the chat's saved session if its agy is not running. */
    async function compactIdle(sessionID: SessionID, input: HarnessCompactionNow): Promise<HarnessCompactionResult> {
      activeSteps.set(sessionID, (activeSteps.get(sessionID) ?? 0) + 1)
      try {
        const history = await ctx.session.context({ sessionID })
        const { data: agent } = await ctx.agent.get({ agentID: input.agent })
        const tools = Object.entries(input.tools).map(([name, { description, input: inputSchema }]) => ({ name, description, inputSchema })) as unknown as TextRequest["tools"]
        const request: StepRequest = { tools, ...storedMessages(asSentToProvider(input.messages, new Set(Object.keys(input.tools))), history) }
        const prepared = await during(openings, prepare(sessionID, request, history, latestStop(history), instructionsOf(input.system, agent.system), lifetime.signal, true))
        if (prepared.kind !== "chat" || prepared.chat.fellBack !== undefined || prepared.lead.record === undefined) throw notSeen()
        clearTimer(prepared.lead)
        const { messageId, ...sizes } = await prepared.chat.compactNow(input.focus)
        if (messageId !== undefined) {
          // The compaction belongs to the last reply from here on: a rewind that keeps the reply keeps it, an earlier one does not.
          const { record } = prepared.lead
          const checkpoints = buildCheckpoints({ messages: request.messages.slice(0, prepared.start), previous: record.checkpoints })
          await save(prepared.lead, sessionID, { ...record, checkpoints: checkpoints.map(({ hash, ...rest }, index) => index === checkpoints.length - 1 ? { hash, messageId } : { hash, ...rest }), lastSettledMessageId: messageId })
            .catch(() => console.warn(`Gemini lead: could not save the compaction of ${sessionID}`))
        }
        return sizes
      } finally {
        stepEnded(sessionID)
      }
    }

    async function compactNow(id: string, input: HarnessCompactionNow): Promise<HarnessCompactionResult | undefined> {
      const sessionID = id as SessionID
      const other = drainingFor(sessionID)
      if (other !== undefined && other !== self) return undefined
      if (!leads.has(sessionID) && (unloading !== undefined || !sameDirectory((await ctx.session.get({ sessionID })).location.directory, ctx.location.directory))) return undefined
      if (requestCompaction(sessionID, input.midTurn)) {
        compactionOutcomes.set(sessionID, "Started. Antigravity is in the middle of a turn and compacts this chat as the turn goes on; there is nothing to repeat")
        return undefined
      }
      const work = compactIdle(sessionID, input)
      const settled = work.then(() => {}, () => {})
      manualCompactions.set(sessionID, settled)
      try {
        const sizes = await work
        const tokens = (count: number) => count.toLocaleString("en-US")
        compactionOutcomes.set(sessionID, `Done. Antigravity compacted this chat from ${tokens(sizes.tokensBefore)} to ${tokens(sizes.tokensAfter)} tokens, and OpenCode keeps the full history; there is nothing to repeat`)
        return sizes
      } catch (error) {
        console.warn(`Gemini lead: the user's /compact of ${sessionID} did not compact: ${compactionFailure(error)}`)
        compactionOutcomes.set(sessionID, error instanceof Error ? error.message : String(error))
        return undefined
      } finally {
        if (manualCompactions.get(sessionID) === settled) manualCompactions.delete(sessionID)
      }
    }

    /** Compacts an already-live, idle Antigravity session without spawning a retired process or touching OpenCode's compaction request. */
    async function compactLive(id: string, input: HarnessCompactionLive): Promise<HarnessLiveCompactionResult | undefined> {
      const sessionID = id as SessionID
      if (manualCompactions.has(sessionID)) return { status: "skipped", reason: "compaction-in-progress" }
      if ((activeSteps.get(sessionID) ?? 0) > 0) return { status: "skipped", reason: "busy" }
      const lead = leads.get(sessionID)
      if (lead === undefined) return undefined
      if (unloading !== undefined || lifetime.signal.aborted) return { status: "skipped", reason: "unloading" }
      if (deletedSessions.has(sessionID)) return { status: "skipped", reason: "deleted" }
      if (retiringBySession.has(sessionID) || unconfirmedExits.has(sessionID)) return { status: "skipped", reason: "retiring" }
      if (pendingCompactions.has(sessionID)) return { status: "skipped", reason: "compaction-pending" }
      if (!isIdle(sessionID, lead) || lead.hasDeferred || lead.chat.held
        || lead.chat.receiptedCalls.length > 0 || lead.chat.unheardCalls.length > 0) {
        return { status: "skipped", reason: "busy" }
      }
      if (isAccountStale(lead)) return { status: "skipped", reason: "account-switched" }
      const initialTokens = lead.chat.contextTokens
      if (initialTokens === undefined || initialTokens <= 0) return { status: "skipped", reason: "no-usage" }
      if (input.minTokens !== undefined && initialTokens < input.minTokens) return { status: "skipped", reason: "below-threshold" }

      let finishWork!: () => void
      const settled = new Promise<void>(resolve => { finishWork = resolve })
      manualCompactions.set(sessionID, settled)
      activeSteps.set(sessionID, (activeSteps.get(sessionID) ?? 0) + 1)
      clearTimer(lead)
      try {
        await lead.saving
        if (monitor !== undefined) {
          let state: AccountState
          try { state = await monitor.current() }
          catch (error) {
            console.warn(`Gemini lead: idle compaction of ${sessionID} skipped because account check failed (${String(error)})`)
            return { status: "skipped", reason: "account-check-failed" }
          }
          if (lifetime.signal.aborted) return { status: "skipped", reason: "unloading" }
          activeAccount = state
        }
        const record = lead.record ?? await records.get(sessionID)
        if (record === undefined || record.checkpoints.length === 0) return { status: "skipped", reason: "no-record" }
        if (record.status !== "idle" || record.acpSessionID !== lead.chat.sessionId) return { status: "skipped", reason: "not-idle" }
        if ((record.receipted?.length ?? 0) > 0 || (record.unheard?.length ?? 0) > 0) return { status: "skipped", reason: "busy" }

        const currentAccount = activeAccount?.kind === "signed-in" ? activeAccount.account : undefined
        if (isAccountStale(lead)
          || (currentAccount !== undefined && record.account !== undefined && record.account !== currentAccount)
          || (lead.account !== undefined && record.account !== undefined && lead.account !== record.account)) {
          return { status: "skipped", reason: "account-switched" }
        }

        let session: SessionInfo
        try { session = await ctx.session.get({ sessionID }) }
        catch (error) {
          console.warn(`Gemini lead: idle compaction of ${sessionID} skipped because session could not be read (${String(error)})`)
          return { status: "skipped", reason: "session-unavailable" }
        }
        if (!sameDirectory(lead.chat.directory, session.location.directory)) return { status: "skipped", reason: "directory-changed" }
        if (session.model?.providerID !== undefined && session.model.providerID !== GEMINI_LEAD_PROVIDER) return { status: "skipped", reason: "provider-changed" }

        let history: History
        try { history = await ctx.session.context({ sessionID }) }
        catch (error) {
          console.warn(`Gemini lead: idle compaction of ${sessionID} skipped because history could not be read (${String(error)})`)
          return { status: "skipped", reason: "history-unavailable" }
        }
        if (hasUnseenLiveHistory(history, record, lead.own)) return { status: "skipped", reason: "unseen-history" }

        if (leads.get(sessionID) !== lead || unloading !== undefined || lifetime.signal.aborted || deletedSessions.has(sessionID)) {
          return { status: "skipped", reason: "unloading" }
        }
        if (lead.retiring || !lead.chat.alive || lead.chat.busy || lead.chat.held || lead.hasDeferred
          || (pendingApprovals.get(sessionID) ?? 0) > 0 || inboxes.hasWaiting(sessionID) || pendingCompactions.has(sessionID)
          || lead.chat.receiptedCalls.length > 0 || lead.chat.unheardCalls.length > 0 || (activeSteps.get(sessionID) ?? 0) !== 1) {
          return { status: "skipped", reason: "busy" }
        }
        if (isAccountStale(lead)) return { status: "skipped", reason: "account-switched" }
        const liveTokens = lead.chat.contextTokens
        if (liveTokens === undefined || liveTokens <= 0) return { status: "skipped", reason: "no-usage" }
        if (input.minTokens !== undefined && liveTokens < input.minTokens) return { status: "skipped", reason: "below-threshold" }

        const { messageId, ...sizes } = await lead.chat.compactNow(input.focus)
        if (messageId !== undefined) {
          // The compaction belongs to the last reply from here on: a rewind that keeps the reply keeps it, an earlier one does not.
          const currentRecord = lead.record ?? record
          await save(lead, sessionID, {
            ...currentRecord,
            checkpoints: currentRecord.checkpoints.map(({ hash, ...rest }, index) =>
              index === currentRecord.checkpoints.length - 1 ? { hash, messageId } : { hash, ...rest },
            ),
            lastSettledMessageId: messageId,
          }).catch(() => console.warn(`Gemini lead: could not save the idle compaction of ${sessionID}`))
        }
        return { status: "compacted", ...sizes }
      } catch (error) {
        console.warn(`Gemini lead: idle compaction of ${sessionID} did not compact: ${compactionFailure(error)}`)
        const busy = error instanceof CompactionError && error.logged === "the chat was still working"
        return { status: "skipped", reason: busy ? "busy" : "compaction-failed" }
      } finally {
        if (manualCompactions.get(sessionID) === settled) manualCompactions.delete(sessionID)
        stepEnded(sessionID)
        finishWork()
      }
    }

    const unregisterHarness = registerHarness({
      requestCompaction,
      compactNow,
      compactLive,
      owns: (sessionID, session) => leads.has(sessionID)
        || retiringBySession.has(sessionID)
        || unconfirmedExits.has(sessionID)
        || session?.model?.providerID === GEMINI_LEAD_PROVIDER,
      background: () => [...new Map([...[...leads].map(([sessionID, { chat }]) => [chat, sessionID] as const), ...closingChats])]
        .flatMap(([chat, sessionID]) => chat.processExited ? [] : daemonItems(sessionID, chat)),
      async stop(item) {
        const outcome = await endRuntime(item.owner, chat => daemonItems(item.owner, chat).some(({ ref }) => ref === item.ref))
        return outcome === "withheld" ? "already gone" : outcome
      },
      hold(sessionID) {
        const chat = leads.get(sessionID)?.chat
        if (chat === undefined) return undefined
        chat.held = true
        return () => { chat.held = false }
      },
      handoffBlockers,
      async settle(sessionID) {
        const known = leads.has(sessionID) || retiringBySession.has(sessionID) || unconfirmedExits.has(sessionID)
        const outcome = await endRuntime(sessionID, () => handoffBlockers(sessionID).length === 0)
        if (outcome === "withheld") {
          throw new Error(`Meanwhile this chat's agent started something that would be cut off: ${handoffBlockers(sessionID).join("; ")}. Wait for it or stop it, then hand off again.`)
        }
        if (outcome === "busy" || outcome === "failed") throw new Error("This chat's Antigravity process is not confirmed to have stopped. Tell the user.")
        return known
      },
    })
    /** Not before every agy is gone: a handoff meanwhile must still find the one it waits for. */
    const unregisterHarnessAfterExit = () => {
      if (ownUnconfirmedExits.size === 0) unregisterHarness()
      else void Promise.allSettled([...ownUnconfirmedExits]).then(unregisterHarness)
    }

    /** A model request as `storedMessages` leaves it. */
    type StepRequest = Pick<TextRequest, "messages" | "tools"> & { readonly added: readonly string[] }
    type Prepared =
      | {
          readonly kind: "quiet"
          readonly saved: SessionRecord | undefined
          /** The chat's live agy, which this step leaves alone. */
          readonly lead: Lead | undefined
          /** The request holds turns agy has not seen, so the saved checkpoints stay where they are and the next real input brings them. */
          readonly unseen: boolean
          readonly reader: InputReader
          readonly rawFresh: Awaited<ReturnType<InputReader["read"]>>
        }
      | {
          readonly kind: "chat"
          readonly lead: Lead
          readonly chat: LeadChat
          readonly start: number
          readonly catchUp: boolean
          readonly baseCheckpoints: readonly Checkpoint[]
          readonly lastSettledMessageId: string | undefined
          readonly recovered: boolean
          readonly trust?: Verifier
          readonly preRead?: Awaited<ReturnType<InputReader["read"]>>
          readonly switchedAccount?: { readonly from: string; readonly to: string }
        }

    /** Reconciles the live process and durable `SessionRecord` with OpenCode's current request history. */
    async function prepare(
      sessionID: SessionID,
      request: StepRequest,
      history: History,
      stop: string | undefined,
      systemPrompt: string,
      signal: AbortSignal,
      /** For the user's own `/compact`: opens the chat although there is no new input, and only if agy has seen all of it. */
      compacting = false,
    ): Promise<Prepared> {
      // Wait for any in-flight retirement of this session so a new agy never opens the same ACP session concurrently.
      while (retiringBySession.has(sessionID)) {
        await retiringBySession.get(sessionID)
        signal.throwIfAborted()
      }
      if (lifetime.signal.aborted) throw new Error("The Gemini lead plugin was unloaded")
      assertPreviousExited(sessionID)

      const session = await ctx.session.get({ sessionID })
      const directory = session.location.directory

      if (monitor !== undefined) {
        const state = await monitor.current()
        signal.throwIfAborted()
        if (lifetime.signal.aborted) throw new Error("The Gemini lead plugin was unloaded")
        activeAccount = state
      }
      const currentAccount = activeAccount?.kind === "signed-in" ? activeAccount.account : undefined

      const existing = leads.get(sessionID)
      let liveChat = existing?.chat
      const saved = existing?.record !== undefined ? existing.record : await records.get(sessionID)
      const own = existing === undefined ? new Set<string>() : existing.own
      // The chat's own, also when it forks its ACP session to recover or rewind. A chat forked in OpenCode has no record yet
      // and gets a new one, because its source can run beside it.
      const identity = saved?.identity === undefined ? newIdentity() : saved.identity

      const retireLive = async () => {
        if (existing !== undefined) clearTimer(existing)
        if (liveChat !== undefined) {
          const closing = liveChat
          liveChat = undefined
          leads.delete(sessionID)
          await trackClosing(sessionID, closing, closing.close().catch(error => {
            console.warn(`Gemini lead: error while closing ${sessionID} (${String(error)})`)
          }))
          assertPreviousExited(sessionID)
        } else if (existing !== undefined) {
          leads.delete(sessionID)
        }
      }

      // A dead process, a moved working directory, or a stale Antigravity account cannot keep serving the chat.
      // Nor can a new session whose first prompt was stopped before it was sent: the saved record describes the session before it, and this one knows nothing.
      const existingStale = existing !== undefined && isAccountStale(existing)
      if (liveChat !== undefined && (!liveChat.alive || !sameDirectory(liveChat.directory, directory)
        || (saved !== undefined && saved.acpSessionID !== liveChat.sessionId)
        || (existingStale && !liveChat.busy))) await retireLive()

      const previousAccount = saved?.account !== undefined
        ? saved.account
        : (existingStale ? existing.account : undefined)
      const accountSwitched = liveChat === undefined
        && saved !== undefined
        && previousAccount !== undefined
        && currentAccount !== undefined
        && previousAccount !== currentAccount
      if (accountSwitched && compacting) throw notSeen()

      let decision = decide(request.messages, saved, { hasLiveChat: liveChat !== undefined })
      // If a graceful SIGTERM restart aborted an in-flight step (saving `interrupted`) and OpenCode resumed
      // the session with a `restart` notice, fork back to the last guaranteed-settled `messageId` too.
      if (liveChat === undefined && saved !== undefined && saved.status === "interrupted" && decision.kind === "continue") {
        const tailIds = new Set(request.messages.slice(decision.start).flatMap(message => message.id === undefined ? [] : [message.id]))
        const hasRestartNotice = history.some(entry => entry.type === "synthetic" && tailIds.has(entry.id)
          && entry.metadata?.source === undefined && entry.metadata?.notice === "restart")
        if (hasRestartNotice) decision = { kind: "changed", start: 0 }
      }
      // Instruction updates, the only stored messages without an ID, may still be due: the next step brings them.
      if (compacting && (decision.kind !== "continue" || request.messages.slice(decision.start).some(message => message.role !== "user" || message.id !== undefined)
        || (liveChat === undefined ? [...(saved?.receipted ?? []), ...(saved?.unheard ?? [])] : [...liveChat.receiptedCalls, ...liveChat.unheardCalls]).length > 0)) throw notSeen()
      const install = (chat: LeadChat, reader: InputReader, record?: SessionRecord, persisted = false): Lead => {
        if (lifetime.signal.aborted) {
          // Unloading has already listed the chats it closes.
          void during(openings, chat.close())
          throw new Error("The Gemini lead plugin was unloaded")
        }
        const entry: Lead = {
          chat,
          reader,
          own,
          ...(currentAccount === undefined ? {} : { account: currentAccount }),
          record,
          persistedRecord: persisted ? record : undefined,
          saving: Promise.resolve(),
          saveFailures: 0,
          receiptsStopped: false,
          retiring: false,
          hasDeferred: false,
        }
        leads.set(sessionID, entry)
        return entry
      }
      // Never suppress messages at or after the reconciled sync boundary (`start`), even if they were seen before a rewind or restart.
      const readerFrom = (handled: readonly string[], start: number) => {
        const tailIds = new Set(request.messages.slice(start).flatMap(message => message.id === undefined ? [] : [message.id]))
        return new InputReader(handled.filter(id => !tailIds.has(id)))
      }
      const trust = verifier(sessionID)
      const receiptedIds = new Set((saved?.receipted ?? []).map(item => item.id))
      // A turn that a restart cut off goes on without new input, unless the chat was stopped since that turn began.
      const stopped = saved !== undefined && stoppedSince(stop, saved.lastStop)
      const settled = saved !== undefined && (stopped || (saved.status !== "running" && saved.status !== "parked"))
      const quietCheck = async (options: {
        readonly startIndex: number
        readonly reader: InputReader
        readonly recovered: boolean
        readonly includeUnheard?: boolean
      }) => {
        const outstanding = options.includeUnheard === true
          ? new Set([...receiptedIds, ...(saved?.unheard ?? []).map(item => item.id)])
          : receiptedIds
        const rawFresh = await options.reader.read(request.messages, history, trust, own, {
          startIndex: options.startIndex,
          outstanding,
          recovered: options.recovered,
          restartStarts: !stopped,
          added: request.added,
        })
        const hasReceiptResult = [...receiptedIds].some(id => rawFresh.results.has(id))
        return { quiet: !rawFresh.starts && !hasReceiptResult, rawFresh }
      }
      // Switching Antigravity accounts invalidates the old account's ACP session: never attempt `session/resume` or
      // `session/fork` on it. Preserve quiet-wake behavior, then open a fresh session with OpenCode history replay.
      if (accountSwitched) {
        const { catchUpEnd } = splitCatchUp(request.messages, 0, history)
        const checkReader = readerFrom(saved.handled, catchUpEnd)
        const checked = await quietCheck({ startIndex: catchUpEnd, reader: checkReader, recovered: true })
        const hasReceiptInMessages = receiptedIds.size > 0 && request.messages.some(message =>
          message.role === "tool" && message.content.some(part => part.type === "tool-result" && receiptedIds.has(part.id)))
        if (!hasReceiptInMessages && checked.quiet && (settled || checked.rawFresh.inputs.length > 0)) {
          return { kind: "quiet", saved, lead: undefined, unseen: true, reader: checkReader, rawFresh: checked.rawFresh }
        }
        const entry = await openAndInstall({
          sessionID,
          directory,
          identity,
          mode: { kind: "new" },
          tools: leadTools(request.tools),
          systemPrompt,
          stop: signal,
          due: {},
          installLead: chat => install(chat, new InputReader()),
        })
        return {
          kind: "chat",
          lead: entry,
          chat: entry.chat,
          start: 0,
          catchUp: true,
          baseCheckpoints: [],
          lastSettledMessageId: undefined,
          recovered: true,
          trust,
          switchedAccount: { from: previousAccount, to: currentAccount },
        }
      }
      const deferredLiveContinue = liveChat !== undefined
        && existing!.hasDeferred
        && decision.kind === "catch-up"
        && (() => {
          const entries = new Map(history.map(item => [item.id, item]))
          return request.messages.slice(decision.start).every(message => {
            if (message.role !== "assistant") return true
            const entry = message.id === undefined ? undefined : entries.get(message.id)
            return entry?.type === "assistant" && entry.model?.providerID === GEMINI_LEAD_PROVIDER
          })
        })()
      // Unseen history (such as a cut-off turn or another model's turns followed only by stopped or hidden input) is no reason to wake agy without real input.
      if (decision.kind === "catch-up" && saved !== undefined && !deferredLiveContinue) {
        const lead = liveChat === undefined ? undefined : existing
        const { catchUpEnd } = splitCatchUp(request.messages, decision.start, history)
        const reader = lead === undefined ? readerFrom(saved.handled, catchUpEnd) : lead.reader
        const checked = await quietCheck({ startIndex: catchUpEnd, reader, recovered: liveChat === undefined })
        if (checked.quiet && (settled || checked.rawFresh.inputs.length > 0)) return { kind: "quiet", saved, lead, unseen: true, reader, rawFresh: checked.rawFresh }
      }

      // 1. Live process matches saved prefix (ordinary continue, or switch-back with catch-up).
      if (liveChat !== undefined && (decision.kind === "continue" || decision.kind === "catch-up")) {
        const entry = existing!
        return {
          kind: "chat",
          lead: entry,
          chat: liveChat,
          start: decision.start,
          catchUp: decision.kind === "catch-up" && !deferredLiveContinue,
          baseCheckpoints: saved === undefined ? [] : saved.checkpoints,
          lastSettledMessageId: saved?.lastSettledMessageId,
          recovered: false,
          trust,
        }
      }

      // 2. Saved session across restart, move, or retired process: resume directly if agy accepts it.
      if (liveChat === undefined && saved !== undefined && (decision.kind === "continue" || decision.kind === "catch-up")) {
        let preRead: Awaited<ReturnType<InputReader["read"]>> | undefined
        let reader: InputReader | undefined
        // Avoid spawning agy when a retired chat wakes only for a quiet/hidden report.
        if (decision.kind === "continue") {
          reader = readerFrom(saved.handled, decision.start)
          const checked = await quietCheck({ startIndex: decision.start, reader, recovered: true, includeUnheard: true })
          preRead = checked.rawFresh
          if (checked.quiet && !compacting) {
            return { kind: "quiet", saved, lead: undefined, unseen: checked.rawFresh.inputs.length > 0, reader, rawFresh: checked.rawFresh }
          }
        }
        const entry = await openAndInstall({
          sessionID,
          directory,
          identity,
          mode: { kind: "resume", sessionId: saved.acpSessionID, fallbackToNew: true },
          tools: leadTools(request.tools),
          systemPrompt,
          stop: signal,
          due: { receipted: saved.receipted, unheard: saved.unheard },
          installLead: chat => chat.fellBack === undefined
            ? install(chat, reader ?? readerFrom(saved.handled, decision.start), saved, true)
            : install(chat, new InputReader()),
        })
        const { chat } = entry
        if (chat.fellBack === undefined) {
          return {
            kind: "chat",
            lead: entry,
            chat,
            start: decision.start,
            catchUp: decision.kind === "catch-up",
            baseCheckpoints: saved.checkpoints,
            lastSettledMessageId: saved.lastSettledMessageId,
            recovered: true,
            trust,
            preRead,
          }
        }
        console.warn(`Gemini lead: resume for ${sessionID} fell back to a fresh ACP session (${acpFailure(chat.fellBack)})`)
        return { kind: "chat", lead: entry, chat, start: 0, catchUp: true, baseCheckpoints: [], lastSettledMessageId: undefined, recovered: true, trust }
      }

      // 3. Rewind, mid-turn restart (`running`/`parked`), or divergence: fork at the deepest safe `messageId`.
      if (decision.kind === "changed") {
        const safe = boundary(request.messages, saved)
        if (saved !== undefined) {
          const checkStart = safe === undefined ? 0 : safe.start
          const { catchUpEnd } = splitCatchUp(request.messages, checkStart, history)
          const checkReader = readerFrom(saved.handled, catchUpEnd)
          const checked = await quietCheck({ startIndex: catchUpEnd, reader: checkReader, recovered: liveChat === undefined })
          if (checked.quiet && (settled || checked.rawFresh.inputs.length > 0)) {
            return { kind: "quiet", saved, lead: liveChat === undefined ? undefined : existing, unseen: true, reader: checkReader, rawFresh: checked.rawFresh }
          }
        }
        const wasRecovered = liveChat === undefined
        await retireLive()
        if (saved !== undefined && safe !== undefined) {
          const entry = await openAndInstall({
            sessionID,
            directory,
            identity,
            mode: { kind: "fork", sessionId: saved.acpSessionID, messageId: safe.messageId, fallbackToNew: true },
            tools: leadTools(request.tools),
            systemPrompt,
            stop: signal,
            due: { unheard: saved.unheard },
            installLead: chat => {
              if (chat.fellBack !== undefined) return install(chat, new InputReader())
              const forkedRecord: SessionRecord = {
                ...saved,
                acpSessionID: chat.sessionId,
                directory,
                checkpoints: safe.checkpoints,
                status: "idle",
                lastSettledMessageId: safe.messageId,
              }
              return install(chat, readerFrom(saved.handled, safe.start), forkedRecord, false)
            },
          })
          const { chat } = entry
          if (chat.fellBack === undefined) {
            return {
              kind: "chat",
              lead: entry,
              chat,
              start: safe.start,
              catchUp: true,
              baseCheckpoints: safe.checkpoints,
              lastSettledMessageId: safe.messageId,
              recovered: wasRecovered,
              trust,
            }
          }
          console.warn(`Gemini lead: fork for ${sessionID} fell back to a fresh ACP session (${acpFailure(chat.fellBack)})`)
          return { kind: "chat", lead: entry, chat, start: 0, catchUp: true, baseCheckpoints: [], lastSettledMessageId: undefined, recovered: wasRecovered, trust }
        }
        const entry = await openAndInstall({
          sessionID,
          directory,
          identity,
          mode: { kind: "new" },
          tools: leadTools(request.tools),
          systemPrompt,
          stop: signal,
          due: {},
          installLead: chat => install(chat, new InputReader()),
        })
        return { kind: "chat", lead: entry, chat: entry.chat, start: 0, catchUp: true, baseCheckpoints: [], lastSettledMessageId: undefined, recovered: wasRecovered, trust }
      }

      // 4. Fresh chat, takeover, OpenCode compaction reset, full rewind, or OpenCode fork.
      const forkSource = saved === undefined && session.fork !== undefined ? await findForkSource(session) : undefined
      const wasRecovered = saved !== undefined && liveChat === undefined
      {
        const { catchUpEnd } = splitCatchUp(request.messages, 0, history)
        const checkReader = new InputReader()
        const checked = await quietCheck({ startIndex: catchUpEnd, reader: checkReader, recovered: wasRecovered })
        // Unless the chat was stopped, there is something to take over, even if no message asks for it.
        if (checked.quiet && (stopped || checked.rawFresh.inputs.length > 0)) {
          return { kind: "quiet", saved, lead: liveChat === undefined ? undefined : existing, unseen: true, reader: checkReader, rawFresh: checked.rawFresh }
        }
      }
      await retireLive()
      let forkSwitchedAccount: { readonly from: string; readonly to: string } | undefined
      if (forkSource !== undefined) {
        const source = forkSource.record
        if (source.account !== undefined && currentAccount !== undefined && source.account !== currentAccount) {
          forkSwitchedAccount = { from: source.account, to: currentAccount }
        } else {
          const safe = boundary(request.messages, source)
          if (safe !== undefined) {
            const entry = await openAndInstall({
              sessionID,
              directory,
              identity,
              mode: { kind: "fork", sessionId: source.acpSessionID, messageId: safe.messageId, fallbackToNew: true },
              tools: leadTools(request.tools),
              systemPrompt,
              stop: signal,
              due: { unheard: source.unheard },
              installLead: chat => {
                if (chat.fellBack !== undefined) return install(chat, new InputReader())
                const forkedRecord: SessionRecord = {
                  version: 1,
                  acpSessionID: chat.sessionId,
                  directory,
                  instructionsSent: source.instructionsSent,
                  checkpoints: safe.checkpoints,
                  handled: source.handled,
                  status: "idle",
                  lastSettledMessageId: safe.messageId,
                  ...(source.unheard === undefined ? {} : { unheard: source.unheard }),
                }
                return install(chat, readerFrom(source.handled, safe.start), forkedRecord, false)
              },
            })
            const { chat } = entry
            if (chat.fellBack === undefined) {
              return {
                kind: "chat",
                lead: entry,
                chat,
                start: safe.start,
                catchUp: true,
                baseCheckpoints: safe.checkpoints,
                lastSettledMessageId: safe.messageId,
                recovered: false,
                trust,
              }
            }
            console.warn(`Gemini lead: fork for ${sessionID} fell back to a fresh ACP session (${acpFailure(chat.fellBack)})`)
            return { kind: "chat", lead: entry, chat, start: 0, catchUp: true, baseCheckpoints: [], lastSettledMessageId: undefined, recovered: false, trust }
          }
        }
      }
      const entry = await openAndInstall({
        sessionID,
        directory,
        identity,
        mode: { kind: "new" },
        tools: leadTools(request.tools),
        systemPrompt,
        stop: signal,
        due: {},
        installLead: chat => install(chat, new InputReader()),
      })
      return {
        kind: "chat",
        lead: entry,
        chat: entry.chat,
        start: 0,
        catchUp: true,
        baseCheckpoints: [],
        lastSettledMessageId: undefined,
        recovered: wasRecovered,
        trust,
        ...(forkSwitchedAccount === undefined ? {} : { switchedAccount: forkSwitchedAccount }),
      }
    }

    function stepEnded(sessionID: string): void {
      const remaining = (activeSteps.get(sessionID) ?? 1) - 1
      if (remaining <= 0) activeSteps.delete(sessionID)
      else activeSteps.set(sessionID, remaining)
      scheduleIdle(sessionID)
    }

    const pickGenerateModel = generateModel !== undefined ? generateModel : (sessionID: string) => resolveGenerateRoute(ctx, sessionID)
    /** Never starts an agy turn for `session.generate` (e.g. `/goal` reviewer); routes it to the configured native model. */
    async function* generate(sessionID: SessionID, incoming: TextRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
      const target = await pickGenerateModel(sessionID)
      if (target === undefined) throw new Error("The Gemini lead answers chat turns only; no generate route is configured for this session")
      if (target.providerID === GEMINI_LEAD_PROVIDER) throw new Error("Generate route cannot target gemini-lead")
      const combined = AbortSignal.any([signal, lifetime.signal])
      combined.throwIfAborted()
      const result = await ctx.generate.text({
        model: Model.Ref.parse(`${target.providerID}/${target.id}`),
        prompt: formatGeneratePrompt(incoming.messages),
      }, { signal: combined })
      combined.throwIfAborted()
      yield StreamEvent.textStart({ id: "text" })
      yield StreamEvent.textDelta({ id: "text", text: result.text })
      yield StreamEvent.textEnd({ id: "text", text: result.text })
      yield StreamEvent.finish({ reason: "stop", raw: "stop", usage: ZERO_USAGE })
    }
    async function* serve(incoming: TextRequest, signal: AbortSignal): AsyncGenerator<StreamEvent> {
      const sessionID = incoming.http?.headers?.[HEADER] as SessionID | undefined
      if (sessionID === undefined) throw new Error("This request does not belong to a chat")
      if (incoming.http?.headers?.[KIND_HEADER] === "generate") {
        generating++
        try {
          yield* generate(sessionID, incoming, signal)
        } finally {
          generating--
          finishDraining()
        }
        return
      }
      if (incoming.http?.headers?.[KIND_HEADER] === "compaction") {
        const outcome = compactionOutcomes.get(sessionID)
        compactionOutcomes.delete(sessionID)
        // The one refusal OpenCode shows with its reason and without ending the agent's turn: it does not recognize an error
        // thrown here, because it bundles its own copy of the error classes.
        const why = "OpenCode's own compaction does not run in Gemini lead chats"
        const detail = outcome === undefined ? `${why}. Antigravity compacts them, but could not be asked to.`
          : /^(Done|Started)\. /.test(outcome) ? `${outcome}. (${why}, so it is listed as blocked.)` : `${why}. ${outcome}.`
        yield StreamEvent.finish({ reason: "content-filter", raw: "refused", detail, usage: ZERO_USAGE })
        return
      }
      unsent.delete(sessionID)
      const manual = manualCompactions.get(sessionID)
      if (manual !== undefined) {
        await manual
        signal.throwIfAborted()
      }
      for (const other of draining) {
        if (other === self) continue
        await other.closing(sessionID)
        signal.throwIfAborted()
        if (!other.serves(sessionID)) continue
        yield* other.step(sessionID, incoming, signal, instructions.get(sessionID))
        return
      }
      activeSteps.set(sessionID, (activeSteps.get(sessionID) ?? 0) + 1)
      const existingBeforeStep = leads.get(sessionID)
      if (existingBeforeStep !== undefined) {
        clearTimer(existingBeforeStep)
        existingBeforeStep.receiptsStopped = false
      }
      try {
        const stepInstructions = instructions.get(sessionID)
        if (stepInstructions === undefined) {
          throw new Error("OpenCode did not provide standing instructions for this chat; refusing to start Gemini lead")
        }
        const history = await ctx.session.context({ sessionID })
        const request: StepRequest = { tools: incoming.tools, ...storedMessages(incoming.messages, history) }
        const heldIds = [...history, ...request.messages].flatMap(item => item.id === undefined ? [] : [item.id])
        inboxes.holds(sessionID, heldIds)
        const stop = latestStop(history)
        const lastStop = stop === undefined ? {} : { lastStop: stop }
        const prepared = await during(openings, prepare(sessionID, request, history, stop, stepInstructions, signal))

        if (prepared.kind === "quiet") {
          signal.throwIfAborted()
          if (lifetime.signal.aborted) throw new Error("The Gemini lead plugin was unloaded")
          const { saved, lead, unseen, reader, rawFresh } = prepared
          const writer = new StepWriter(new Set())
          rawFresh.accept("quiet")
          yield* writer.note(QUIET_TEXT)
          yield* writer.finish("stop", "quiet", undefined)
          if (!lifetime.signal.aborted && !deletedSessions.has(sessionID)) {
            if (saved !== undefined) {
              const checkpoints = buildCheckpoints({
                messages: request.messages,
                previous: saved.checkpoints,
                emitted: writer.emitted,
                messageId: saved.lastSettledMessageId,
                local: true,
              })
              const handled = reader.handledIds(history)
              const next: SessionRecord = unseen ? { ...saved, handled } : { ...saved, checkpoints, handled, status: "idle" }
              await (lead === undefined ? records.set(sessionID, next) : save(lead, sessionID, next)).catch(error => console.warn(`Gemini lead: could not save quiet checkpoint for ${sessionID}: ${String(error)}`))
            }
          }
          return
        }

        // The step's own reply can be in the history already.
        const before = history.findLast(entry => entry.type !== "assistant" || entry.finish !== undefined)
        if (before === undefined) stepAfterIDs.delete(sessionID)
        else stepAfterIDs.set(sessionID, before.id)
        const compact = pendingCompactions.get(sessionID)
        pendingCompactions.delete(sessionID)
        const { lead: entry, chat, start, catchUp: allowCatchUp, baseCheckpoints, lastSettledMessageId, recovered, switchedAccount } = prepared
        if (switchedAccount !== undefined) {
          console.warn(`Gemini lead: Antigravity switched from ${switchedAccount.from} to ${switchedAccount.to} for ${sessionID}; opened a fresh Antigravity session with history replay`)
        }
        const trust = prepared.trust ?? verifier(sessionID)

        const { catchUpEnd, hasCatchUp } = allowCatchUp ? splitCatchUp(request.messages, start, history) : { catchUpEnd: start, hasCatchUp: false }
        let prefix: Step["prefix"]
        let coveredIds: string[] = []
        if (hasCatchUp) {
          const catchUp = await buildCatchUp(request.messages, start, catchUpEnd, history, trust, entry.own, recovered)
          if (catchUp.text !== "") prefix = catchUp
          coveredIds = catchUp.coveredIds
        }

        const rawFresh = prepared.preRead ?? await entry.reader.read(request.messages, history, trust, entry.own, { startIndex: catchUpEnd, outstanding: chat.outstanding, recovered, added: request.added })
        const fresh: Fresh = {
          inputs: rawFresh.inputs,
          starts: rawFresh.starts,
          results: rawFresh.results,
          accept(outcome, deferred) {
            if (outcome === "sent") entry.reader.markHandled(coveredIds)
            rawFresh.accept(outcome, deferred)
          },
        }
        const beforeRecord = entry.record
        const beforeInstructionsSent = beforeRecord?.instructionsSent === true
        const beforeStatus = beforeRecord?.status
        let beforeSendRan = false
        const beforeSend = async () => {
          beforeSendRan = true
          entry.idleSince = undefined
          await save(entry, sessionID, {
            version: 1,
            acpSessionID: chat.sessionId,
            directory: chat.directory,
            ...lastStop,
            instructionsSent: true,
            checkpoints: baseCheckpoints,
            handled: entry.reader.handledIds(history),
            status: "running",
            ...(lastSettledMessageId === undefined ? {} : { lastSettledMessageId }),
            ...(chat.receiptedCalls.length === 0 ? {} : { receipted: chat.receiptedCalls }),
            ...(chat.unheardCalls.length === 0 ? {} : { unheard: chat.unheardCalls }),
          })
        }

        try {
          yield* chat.step({
            fresh,
            tools: leadTools(request.tools),
            prefix,
            beforeSend,
            ...(compact === undefined ? {} : { compact }),
          }, signal)
        } finally {
          const step = chat.lastStep
          await recordings.get(sessionID)
          // OpenCode takes the step's last snapshot after this, which should show what agy did until it stopped.
          if (signal.aborted && !lifetime.signal.aborted) {
            await chat.stopSettled()
            await settleWithdrawals(sessionID)
          }
          // Incomplete staged delivery polluted agy's trajectory: retire this process and leave the durable record
          // `status: "running"` at the last settled checkpoint so recovery forks or starts fresh.
          if (step?.incompleteStaging === true && !lifetime.signal.aborted) {
            clearTimer(entry)
            if (leads.get(sessionID) === entry) {
              leads.delete(sessionID)
              inboxes.forget(sessionID)
            }
            const closing = chat.close().catch(error => {
              console.warn(`Gemini lead: error while retiring incomplete-staging chat ${sessionID} (${String(error)})`)
            })
            void trackClosing(sessionID, chat, closing)
          } else if (step !== undefined && !lifetime.signal.aborted) {
            const handled = entry.reader.handledIds(history)
            const { receipted, unheard } = step
            if (step.outcome === "quiet") {
              entry.hasDeferred = false
              // Stopped input that agy has not seen is still due, so the checkpoints stay before it.
              const stoppedDue = fresh.inputs.length > 0
              const checkpoints = stoppedDue ? baseCheckpoints : buildCheckpoints({
                messages: request.messages,
                previous: baseCheckpoints,
                emitted: step.emitted,
                messageId: lastSettledMessageId,
                local: true,
              })
              await save(entry, sessionID, {
                version: 1,
                acpSessionID: chat.sessionId,
                directory: chat.directory,
                ...lastStop,
                instructionsSent: entry.record?.instructionsSent === true,
                checkpoints,
                handled,
                status: stoppedDue && beforeStatus === "interrupted" ? "interrupted" : "idle",
                ...(lastSettledMessageId === undefined ? {} : { lastSettledMessageId }),
                ...(receipted.length === 0 ? {} : { receipted }),
                ...(unheard.length === 0 ? {} : { unheard }),
              }).catch(error => console.warn(`Gemini lead: could not save quiet checkpoint for ${sessionID}: ${String(error)}`))
            } else if (step.outcome === "idle") {
              entry.hasDeferred = false
              const turnMessageId = step.messageId !== undefined && step.messageId !== lastSettledMessageId ? step.messageId : undefined
              const settledId = turnMessageId ?? lastSettledMessageId
              const checkpoints = buildCheckpoints({
                messages: request.messages,
                previous: baseCheckpoints,
                emitted: step.emitted,
                ...(turnMessageId === undefined ? {} : { messageId: turnMessageId }),
              })
              await save(entry, sessionID, {
                version: 1,
                acpSessionID: chat.sessionId,
                directory: chat.directory,
                ...lastStop,
                instructionsSent: true,
                checkpoints,
                handled,
                status: "idle",
                ...(settledId === undefined ? {} : { lastSettledMessageId: settledId }),
                ...(receipted.length === 0 ? {} : { receipted }),
                ...(unheard.length === 0 ? {} : { unheard }),
              }).catch(error => console.warn(`Gemini lead: could not save idle checkpoint for ${sessionID}: ${String(error)}`))
            } else if (step.outcome === "parked") {
              entry.idleSince = undefined
              entry.hasDeferred = step.deferred === true
              // Never advance checkpoints past a deferred input that has not been delivered whole yet.
              const checkpoints = step.deferred === true
                ? baseCheckpoints
                : buildCheckpoints({
                    messages: request.messages,
                    previous: baseCheckpoints,
                    emitted: step.emitted,
                  })
              await save(entry, sessionID, {
                version: 1,
                acpSessionID: chat.sessionId,
                directory: chat.directory,
                ...lastStop,
                instructionsSent: true,
                checkpoints,
                handled,
                status: step.deferred === true ? "parked" : (chat.released ? "idle" : "parked"),
                ...(lastSettledMessageId === undefined ? {} : { lastSettledMessageId }),
                ...(receipted.length === 0 ? {} : { receipted }),
                ...(unheard.length === 0 ? {} : { unheard }),
              }).catch(error => console.warn(`Gemini lead: could not save parked checkpoint for ${sessionID}: ${String(error)}`))
            } else if (!step.sent) {
              if (signal.aborted) entry.receiptsStopped = true
              entry.idleSince = undefined
              entry.hasDeferred = step.deferred === true
              if (beforeRecord !== undefined || beforeSendRan) {
                const status = beforeStatus === "parked" || beforeStatus === "running" || beforeStatus === "interrupted" || unheard.length > 0
                  ? "interrupted"
                  : "idle"
                await save(entry, sessionID, {
                  version: 1,
                  acpSessionID: chat.sessionId,
                  directory: chat.directory,
                  ...lastStop,
                  instructionsSent: beforeInstructionsSent,
                  checkpoints: baseCheckpoints,
                  handled,
                  status,
                  ...(lastSettledMessageId === undefined ? {} : { lastSettledMessageId }),
                  ...(receipted.length === 0 ? {} : { receipted }),
                  ...(unheard.length === 0 ? {} : { unheard }),
                }).catch(error => console.warn(`Gemini lead: could not restore pre-send checkpoint for ${sessionID}: ${String(error)}`))
              }
            } else {
              entry.receiptsStopped = true
              entry.idleSince = undefined
              entry.hasDeferred = step.deferred === true
              const checkpoints = step.deferred === true
                ? baseCheckpoints
                : buildCheckpoints({
                    messages: request.messages,
                    previous: baseCheckpoints,
                  })
              await save(entry, sessionID, {
                version: 1,
                acpSessionID: chat.sessionId,
                directory: chat.directory,
                ...lastStop,
                instructionsSent: true,
                checkpoints,
                handled,
                status: "interrupted",
                ...(lastSettledMessageId === undefined ? {} : { lastSettledMessageId }),
                ...(receipted.length === 0 ? {} : { receipted }),
                ...(unheard.length === 0 ? {} : { unheard }),
              }).catch(error => console.warn(`Gemini lead: could not save interrupted checkpoint for ${sessionID}: ${String(error)}`))
            }
          }
          if (switchedAccount !== undefined && beforeSendRan && step?.incompleteStaging !== true && !lifetime.signal.aborted && !deletedSessions.has(sessionID)) {
            const noticeId = SessionMessage.ID.create()
            entry.own.add(noticeId)
            inboxes.holds(sessionID, [...heldIds, noticeId])
            const text = `Gemini lead: Antigravity switched from ${switchedAccount.from} to ${switchedAccount.to}. Started a fresh Antigravity session under ${switchedAccount.to} and replayed this conversation's OpenCode history; prompt cache and Antigravity-internal state start fresh. This note is for the user; no action is needed.`
            await ctx.session.synthetic({
              sessionID,
              id: noticeId,
              text,
              description: "Antigravity account switched",
              metadata: { source: GEMINI_LEAD_PROVIDER },
              resume: false,
            }).catch(error => console.warn(`Gemini lead: could not post account-switch notice for ${sessionID} (${String(error)})`))
          }
        }
      } finally {
        stepEnded(sessionID)
      }
    }
    const unregister = registerSteps(instance, serve)
    const self: DrainingInstance = {
      serves: sessionID => leads.has(sessionID) || activeSteps.has(sessionID),
      closing: sessionID => retiringBySession.get(sessionID),
      step(sessionID, request, signal, given) {
        if (given !== undefined) instructions.set(sessionID, given)
        return serve(request, signal)
      },
      toolEnding: (sessionID, callID) => leads.get(sessionID)?.chat.toolEnding(callID),
      continueWith(sessionID, messageID) {
        const lead = leads.get(sessionID)
        if (lead === undefined || !lead.chat.unattended) return false
        lead.own.add(messageID)
        return true
      },
    }

    await ctx.provider.transform(editor => {
      const id = Provider.ID.make(GEMINI_LEAD_PROVIDER)
      const providerPackage = import.meta.url.endsWith(".ts")
        ? new URL("./provider-package.ts", import.meta.url).href
        : new URL("./provider-package.ts", import.meta.url).href.replace(/\.ts$/, ".js")
      editor.add({
        info: { ...Provider.Info.empty(id), name: "Gemini (Antigravity)", activation: "enabled", package: providerPackage,
          settings: { provider: GEMINI_LEAD_PROVIDER, instance } },
        models: [{ ...Model.Info.default(id, Model.ID.make(GEMINI_LEAD_MODEL)), name: "Gemini 4 Neon (high)",
          capabilities: { tools: true, input: ["text", "image", "pdf", "audio", "video"], output: ["text"] }, limit: { context: ANTIGRAVITY_WINDOW, output: 64_000 } }],
      })
    })
    const only = { providerID: GEMINI_LEAD_PROVIDER }
    await ctx.session.hook("context", async event => {
      const { data: agent } = await ctx.agent.get({ agentID: event.agent })
      instructions.set(event.sessionID, instructionsOf(event.system, agent.system))
    }, only)
    // Whatever the chat switches to, each kind of request replays its history.
    for (const kind of ["context", "compaction", "generate", "title"] as const) {
      await ctx.session.hook(kind, event => {
        if (event.model.providerID !== GEMINI_LEAD_PROVIDER) event.messages = readableElsewhere(event.messages)
      })
    }
    await ctx.session.hook("model.request", event => {
      if (event.kind === "title") throw new Error("The Gemini lead answers chat turns only, never titles, summaries or other maintenance")
      event.headers[HEADER] = event.sessionID
      // A compaction is refused in `serve`, because an error here would end the agent's turn.
      if (event.kind !== "primary") event.headers[KIND_HEADER] = event.kind
    }, only)
    // OpenCode takes a step's last snapshot once its tools have settled, and a tool settles only after this.
    await ctx.tool.hook("execute.after", event => {
      const other = drainingFor(event.sessionID)
      return (other === undefined ? self : other).toolEnding(event.sessionID, event.id)
    })
    // A repeated step could repeat what agy already did, unless it never got to agy.
    await ctx.session.hook("retry", event => {
      event.decision = unsent.delete(event.sessionID) && event.decision.retry ? { retry: true, delay: RELOADED_RETRY_MS } : { retry: false }
    }, only)
    await ctx.session.hook("experimental.idle", async event => {
      const other = drainingFor(event.sessionID)
      // The input a step ended for was withdrawn. OpenCode would go idle while agy works, so ask for another step.
      const id = SessionMessage.ID.create()
      if (!(other === undefined ? self : other).continueWith(event.sessionID, id)) return
      await ctx.session.synthetic({ sessionID: event.sessionID, id, text: "Antigravity is still working on this turn.", description: "Antigravity still working",
        metadata: { source: GEMINI_LEAD_PROVIDER }, delivery: "steer" })
    })

    const watch = async () => {
      for await (const event of ctx.event.subscribe({ signal: lifetime.signal, types: ["session.inbox.enqueued", "session.inbox.delivered", "session.inbox.cancelled",
        "session.tool.success", "session.tool.failed", "session.execution.interrupted", "session.execution.failed", "session.deleted", "session.moved", "form.replied", "form.cancelled"] })) {
        if (event.type === "form.replied" || event.type === "form.cancelled") {
          openForms.get(event.data.id)?.settle()
          continue
        }
        const { sessionID } = event.data
        const known = leads.get(sessionID)
        if (event.type === "session.tool.success" || event.type === "session.tool.failed") {
          known?.chat.toolEnded(event.data.id)
          continue
        }
        // Kept for every chat: input can arrive while one still opens. Nothing here waits, so no chat holds up another.
        if (event.type === "session.inbox.enqueued") {
          if (event.data.item.delivery === "steer") {
            if (inboxes.admitted(sessionID, event.data.inboxID)) {
              if (known !== undefined) {
                clearTimer(known)
                known.idleSince = undefined
              }
              known?.chat.arrived(event.data.inboxID)
            }
          } else if (known !== undefined && !inboxes.isHeld(sessionID, event.data.inboxID)) {
            clearTimer(known)
          }
        } else if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled") {
          inboxes.settled(sessionID, event.data.inboxID)
          if (known !== undefined) scheduleIdle(sessionID)
        } else if (event.type === "session.deleted") close(sessionID, true).catch(error => console.warn(`Gemini lead: could not forget ${sessionID}: ${String(error)}`))
        else if (event.type === "session.moved") {
          if (known !== undefined && !known.chat.active) void close(sessionID, false)
        } else if (known === undefined) continue
        else {
          pendingCompactions.delete(sessionID)
          known.receiptsStopped = true
          known.chat.stopped()
          if (known.chat.alive && known.record !== undefined && (known.record.status === "parked" || known.record.status === "running")) {
            const receipted = known.chat.receiptedCalls
            const unheard = known.chat.unheardCalls
            const { receipted: _r, unheard: _u, ...rest } = known.record
            save(known, sessionID, {
              ...rest,
              status: "interrupted",
              ...(receipted.length === 0 ? {} : { receipted }),
              ...(unheard.length === 0 ? {} : { unheard }),
            }).catch(() => {})
          }
          scheduleIdle(sessionID)
        }
      }
    }
    /** OpenCode ends an instance's subscription when it unloads it. */
    const watchUntilDone = async () => {
      await watch()
      while (unloading !== undefined && !lifetime.signal.aborted) {
        const watching = watch()
        // What was answered between the two subscriptions.
        for (const [formID, { sessionID, settle }] of openForms) {
          void ctx.session.form.get({ sessionID, formID }).then(({ state }) => { if (state.status !== "pending") settle() }, () => {}) // Not published yet.
        }
        await watching
        await delay(WATCH_RETRY_MS, undefined, { ref: false })
      }
    }
    watchUntilDone().catch(error => { if (!lifetime.signal.aborted) console.warn(`Gemini lead: OpenCode's events stopped (${String(error)}); steering waits for the next step, and an open question until the chat is stopped`) })

    const finish = async () => {
      lifetime.abort()
      unsubscribeAccount?.()
      monitor?.close()
      for (const lead of leads.values()) clearTimer(lead)
      await Promise.all([
        ...[...leads.keys()].map(sessionID => close(sessionID, false)),
        Promise.allSettled([...openings]),
        Promise.allSettled([...closings]),
      ])
      await Promise.allSettled([...openings, ...closings]) // The closing of a chat that opened or retired just as the unload began.
      draining.delete(self)
      unregisterHarnessAfterExit()
      await detachNotices()
      await Promise.race([Promise.allSettled([...withdrawals]), delay(WITHDRAW_LIMIT_MS, undefined, { ref: false })])
    }
    function finishDraining() {
      if (unloading === undefined || finished !== undefined || leads.size > 0 || activeSteps.size > 0 || closings.size > 0 || generating > 0) return
      finished = finish().catch(error => console.warn(`Gemini lead: error at the end of a reload (${String(error)})`))
    }

    loaded.set(instance, ctx.location.directory)
    return async () => {
      unregister()
      loaded.delete(instance)
      const kept = [...new Set([...leads.keys(), ...activeSteps.keys()])].filter(inFlight)
      if (kept.length === 0 && generating === 0) return finish()
      // OpenCode goes on with these steps, so this instance does too. A service that stops ends their agy with itself.
      unloading = "draining"
      draining.add(self)
      for (const sessionID of leads.keys()) drain(sessionID)
      await Promise.allSettled([...closings])
      // Twice in a row, because a check can fall into the next reload.
      let alone = false
      const checking = setInterval(() => {
        const wasAlone = alone
        alone = ![...loaded.values()].some(directory => sameDirectory(directory, ctx.location.directory))
        if (alone && wasAlone) {
          unloading = "abandoned"
          for (const sessionID of leads.keys()) drain(sessionID)
        }
        if (finished !== undefined) clearInterval(checking)
      }, successorMs / 2)
      checking.unref()
    }
  } })
}
