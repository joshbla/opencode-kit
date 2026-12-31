// Session ancestry verification, permission approval, and elicitation form helpers for the Gemini lead plugin.
import type { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { Elicitation, ElicitationAnswer, PermissionRequest } from "./acp/client.ts"
import type { Params } from "./acp/connection.ts"
import { fileQuestions, nativePermission, type NativePermission } from "./approval.ts"
import type { History, Verifier } from "./inputs.ts"
import { isForkNoticeEntry, verifyNotice } from "./notices.ts"
import type { SessionID, SessionInfo } from "./plugin-format.ts"
import { questionFields } from "./questions.ts"

const MAX_FORK_HOPS = 16
const WITHDRAW_RETRY_MS = 50

export interface OpenForm {
  readonly sessionID: SessionID
  readonly settle: () => void
}

export interface InteractionContext {
  readonly ctx: Plugin.Context
  readonly pendingApprovals: Map<string, number>
  readonly openForms: Map<string, OpenForm>
  readonly offersWebsearch: (sessionID: SessionID) => boolean
  readonly onAskStart: (sessionID: SessionID) => void
  readonly onAskEnd: (sessionID: SessionID) => void
  readonly trackWithdrawal: <T>(sessionID: string, work: Promise<T>) => Promise<T>
}

export function createSessionVerifier(ctx: Plugin.Context, sessionID: SessionID): Verifier {
  // One verifier serves one step, whose history does not change, so what every notice needs is read once.
  let own: Promise<SessionInfo> | undefined
  let ancestors: Promise<ReadonlyMap<string, number>> | undefined
  const readOwn = () => own === undefined ? own = ctx.session.get({ sessionID }) : own
  /** Each fork ancestor with the time its history was copied, which is when the next session in the chain was created.
   * What that session wrote itself is newer, also when a later fork copied both parts. */
  const readAncestors = async () => {
    const copiedAt = new Map<string, number>()
    let copy: SessionInfo | undefined = await readOwn()
    for (let hop = 0; hop < MAX_FORK_HOPS && copy?.fork !== undefined; hop++) {
      const source: SessionID = copy.fork.sessionID
      if (source === sessionID || copiedAt.has(source)) break
      copiedAt.set(source, copy.time.created)
      copy = await ctx.session.get({ sessionID: source }).catch(() => undefined)
    }
    return copiedAt
  }
  const copiedFrom = async (ownerID: string, id: string, history: History) => {
    const forkBoundary = history.findIndex(item => isForkNoticeEntry(item, sessionID))
    const index = history.findIndex(item => item.id === id)
    if (index === -1 || index >= forkBoundary) return false
    if (ancestors === undefined) ancestors = readAncestors()
    const copiedAt = (await ancestors).get(ownerID)
    return copiedAt !== undefined && history[index].time.created < copiedAt
  }
  const isChild = async (childID: string, agent?: string, scope?: { readonly id: string; readonly history: History }) => {
    const child = await ctx.session.get({ sessionID: childID as SessionID }).catch(() => undefined)
    if (child === undefined || (agent !== undefined && child.agent !== agent)) return false
    if (child.parentID === sessionID) return true
    return scope !== undefined && child.parentID !== undefined && copiedFrom(child.parentID, scope.id, scope.history)
  }
  const readSession = async (childID: string) => {
    const input = { sessionID: childID as SessionID }
    const [child, history] = await Promise.all([ctx.session.get(input), ctx.session.context(input)]).catch(() => [undefined, undefined] as const)
    return child === undefined ? undefined : { parentID: child.parentID, agent: child.agent, history }
  }
  return { isChild, notice: (id, text, history) => verifyNotice(id, text, history, { sessionID, copiedFrom, readSession }) }
}

export function createInteractionHandlers(deps: InteractionContext) {
  const { ctx, pendingApprovals, openForms, offersWebsearch, onAskStart, onAskEnd, trackWithdrawal } = deps

  /** agy waits for the user meanwhile, so its process stays. */
  async function whileAsking<T>(sessionID: SessionID, ask: () => Promise<T>): Promise<T> {
    pendingApprovals.set(sessionID, (pendingApprovals.get(sessionID) ?? 0) + 1)
    onAskStart(sessionID)
    try {
      return await ask()
    } finally {
      const remaining = (pendingApprovals.get(sessionID) ?? 1) - 1
      if (remaining <= 0) pendingApprovals.delete(sessionID)
      else pendingApprovals.set(sessionID, remaining)
      onAskEnd(sessionID)
    }
  }

  async function permit(sessionID: SessionID, asked: NativePermission, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false
    const question = randomUUID()
    let settled = false
    // OpenCode withdraws only the questions of its own tools when a chat stops. The turn can end before OpenCode has
    // published this one, so look for it until it is answered.
    const withdraw = async () => {
      while (!settled) {
        const open = (await ctx.permission.list({ sessionID })).find(item => item.metadata?.question === question)
        if (open !== undefined) return ctx.permission.reply({ sessionID, requestID: open.id, decision: "reject", message: "The turn ended" })
        await delay(WITHDRAW_RETRY_MS, undefined, { ref: false })
      }
    }
    const ended = () => {
      void trackWithdrawal(sessionID, withdraw().catch(error => { if (!settled) console.warn(`Gemini lead: a question of ${sessionID} stays open: ${String(error)}`) }))
    }
    signal.addEventListener("abort", ended, { once: true })
    try {
      await ctx.permission.assert({ sessionID, ...asked, metadata: { ...asked.metadata, question } })
      return !signal.aborted
    } catch (error) {
      // A rule or a rejection with feedback refuses one call. A plain rejection stops the chat, as for OpenCode's own tools.
      if ((error as { _tag?: unknown } | null)?._tag !== "Tool.Error" && !signal.aborted) await ctx.session.interrupt({ sessionID })
      return false
    } finally {
      settled = true
      signal.removeEventListener("abort", ended)
    }
  }

  async function approve(sessionID: SessionID, directory: string, request: PermissionRequest, signal: AbortSignal): Promise<boolean> {
    const asked = nativePermission(request)
    if (asked === undefined || signal.aborted) return false
    // The agent definition leaves `search_web` out; this covers an agy that offers it anyway and asks.
    // `"websearch": false` in OpenCode's config is a switch, not a rule: it only takes the tool out of the request.
    if (asked.action === "websearch" && !offersWebsearch(sessionID)) return false
    const questions = fileQuestions(asked, directory, ctx.location.project.directory)
    return whileAsking(sessionID, async () => {
      for (const question of questions) if (!await permit(sessionID, question, signal)) return false
      return true
    })
  }

  /** agy's question as OpenCode's own question tool asks it: under the `question` rule, in the same form. */
  async function elicit(sessionID: SessionID, request: Elicitation, signal: AbortSignal): Promise<ElicitationAnswer> {
    const fields = questionFields(request)
    if (fields === undefined) {
      console.warn(`Gemini lead: a question in ${sessionID} has a form OpenCode cannot show, so it was declined`)
      return { action: "decline" }
    }
    return whileAsking(sessionID, async () => {
      if (!await permit(sessionID, { action: "question", resources: ["*"], metadata: { tool: "antigravity_ask_question" } }, signal)) return { action: signal.aborted ? "cancel" : "decline" }
      if (signal.aborted) return { action: "cancel" }
      const formID = `frm_${randomUUID().replaceAll("-", "")}`
      const settled = new Promise<void>(resolve => { openForms.set(formID, { sessionID, settle: resolve }) })
      const closed = new AbortController()
      try {
        const created = ctx.session.form.create({ sessionID, id: formID, title: "Antigravity asks", metadata: { kind: "question" }, fields })
        // Tracked from the moment of the Stop, which can come before OpenCode has made the form.
        signal.addEventListener("abort", () => {
          openForms.get(formID)?.settle()
          void trackWithdrawal(sessionID, created.then(() => ctx.session.form.cancel({ sessionID, formID, message: "The turn ended" })).catch(() => {})) // It may have been answered just now.
        }, { once: true, signal: closed.signal })
        await created
        await settled
        if (signal.aborted) return { action: "cancel" }
        const { state } = await ctx.session.form.get({ sessionID, formID })
        if (state.status === "answered") return { action: "accept", content: state.answer as Params }
        // Dismissing a question stops the chat, as for OpenCode's own. A dismissal with a message only declines.
        if (state.status === "cancelled" && state.message !== undefined) return { action: "decline" }
        await ctx.session.interrupt({ sessionID })
        return { action: "cancel" }
      } finally {
        openForms.delete(formID)
        closed.abort()
      }
    })
  }

  return { approve, elicit }
}
