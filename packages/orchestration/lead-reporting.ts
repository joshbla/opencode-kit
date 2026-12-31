import { createHash } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import { leadReportText, leadReportTool } from "@opencode-kit/core/orchestration-reports"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { createMessageID, type MessageID } from "@opencode-kit/core/runtime"
import { Schema } from "effect"
import { isRestartNotice, type OrchestrationStore } from "./orchestration-store.ts"

export { leadReportText, leadReportTool }

type SessionID = SessionContext["sessionID"]
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
export const LEAD_POLICY_PREFIX = "orchestration/lead-policy/"
export const QUIET_REPORT_PREFIX = "orchestration/quiet-report/"
export const LEAD_OUTBOX_PREFIX = "orchestration/lead-outbox/"
export const MODEL_ACTIVITY_PREFIX = "orchestration/model-activity/"
const QUIET_RUN_PREFIX = "orchestration/quiet-run/"
const RECEIPT_PREFIX = "orchestration/lead-receipt/"
export const leadReportNote = "Intermediate leads manage their workers through review and correction. Routine waiting reports from newly enrolled leads remain in history but do not trigger parent model work. " +
  "Use subagent_report for a decision, unresolved blocker, agreed checkpoint or ready deliverable while workers continue. End your turn normally to wait: worker results wake you automatically. " +
  "Your ordinary end-of-turn text while background work runs is NOT shown to your parent's model, even if it contains a question or result; use subagent_report for that. " +
  "Errors and final reports with no background work still reach your parent automatically. A report never completes an assignment."
const kinds = ["decision", "blocked", "checkpoint", "deliverable"] as const
type Kind = typeof kinds[number]
type Pending = { version: 1; sender: string; parent: string; id: string; kind: Kind; text: string }
type Serialize = <T>(key: string, work: () => Promise<T>) => Promise<T>

function pending(value: unknown): Pending {
  const item = value as Pending
  if (item === null || typeof item !== "object" || item.version !== 1 || typeof item.sender !== "string" ||
    typeof item.parent !== "string" || typeof item.id !== "string" || !kinds.includes(item.kind) || typeof item.text !== "string")
    throw new Error("Invalid explicit lead report")
  return item
}

/** Deliberately recognize only the installed native format, not the model's prose.
 * Unknown shapes and every error/cancellation remain visible. */
export function runningLeadReport(message: History[number]): string | undefined {
  if (message.type !== "synthetic" || message.metadata?.source !== "subagent" || message.metadata.state !== "completed" ||
    typeof message.metadata.childID !== "string") return undefined
  const header = message.text.split("\n", 1)[0]
  const prefix = header.startsWith('<background-result kind="subagent" ') ? '<background-result kind="subagent"' : "<subagent"
  if (!header.startsWith(`${prefix} sessionID="${message.metadata.childID}" state="running" description="`) || !header.endsWith("\">")) return undefined
  return message.metadata.childID
}

/** Recognizes a Gemini-lead child's quiet finish that raced its last background worker ending, so OpenCode stamped the
 * report `state="completed"` instead of `state="running"`. Requires the child's recorded `rawFinish === "quiet"` reply
 * from `gemini-lead` at or before the report timestamp so real answers are never filtered. */
export function completedQuietLeadReport(message: History[number], childHistory: History): boolean {
  if (message.type !== "synthetic" || message.metadata?.source !== "subagent" || message.metadata.state !== "completed" ||
    typeof message.metadata.childID !== "string") return false
  const header = message.text.split("\n", 1)[0]
  const prefix = header.startsWith('<background-result kind="subagent" ') ? '<background-result kind="subagent"' : "<subagent"
  if (!header.startsWith(`${prefix} sessionID="${message.metadata.childID}" state="completed" description="`) || !header.endsWith("\">")) return false
  const last = childHistory.findLast(entry => entry.type === "assistant" && entry.time.created <= message.time.created)
  return last?.type === "assistant" && last.rawFinish === "quiet" && providerCapabilities(last.model?.providerID).orchestration.ownsQuietFinish
}

export function createLeadReporting(ctx: Plugin.Context, store: OrchestrationStore, serialize: Serialize) {
  const enabled = ctx.options.leadReports === "explicit"
  const decisions = new Map<string, Record<string, boolean>>()
  const failedEnrollment = new Set<string>()
  const warnedDeliveries = new Set<string>()
  async function enrolled(sessionID: string) {
    return enabled && await ctx.storage.get(`${LEAD_POLICY_PREFIX}${sessionID}`) === true
  }
  async function deliver(key: string) {
    await serialize(key, async () => {
      const saved = await ctx.storage.get(key)
      if (saved === undefined) return
      const item = pending(saved)
      const receipt = `${RECEIPT_PREFIX}${item.sender}/${item.id}`
      // Restore the per-call receipt before delivery after a crash between the
      // outbox write and preparation receipt. Otherwise replay could send twice.
      const digest = key.slice(key.lastIndexOf("/") + 1)
      await ctx.storage.set(`${RECEIPT_PREFIX}${item.sender}/call-${digest}`, item.id)
      if (await ctx.storage.get(receipt) !== true) {
        const native = await ctx.session.get({ sessionID: item.sender as SessionID })
        if (native.parentID !== item.parent) throw new Error("Explicit report parent no longer matches native ancestry")
        const parent = await store.get(item.parent)
        await ctx.session.synthetic({ sessionID: item.parent as SessionID, id: item.id as MessageID,
          description: `Lead ${item.kind}`, metadata: { source: "orchestration-report", childID: item.sender, kind: item.kind },
          text: leadReportText(item.sender, item.kind, item.text),
          resume: parent === undefined || (parent.control === "running" && parent.task === "active"), delivery: "steer" })
        await ctx.storage.set(receipt, true)
      }
      await ctx.storage.remove(key)
    })
  }
  async function clock(sessionID: string, history: History) {
    // Native timestamps advance on quiet wakes; only completed provider work
    // and explicit maintenance successes are evidence of cache freshness.
    const latest = Math.max(0, ...history.flatMap(message => message.type === "assistant" && typeof message.time?.completed === "number"
      ? [message.time.completed] : []))
    await serialize(`${MODEL_ACTIVITY_PREFIX}${sessionID}`, async () => {
      const prior = await ctx.storage.get(`${MODEL_ACTIVITY_PREFIX}${sessionID}`)
      if (prior === undefined || (typeof prior === "number" && prior < latest)) await ctx.storage.set(`${MODEL_ACTIVITY_PREFIX}${sessionID}`, latest)
    })
  }

  return {
    enabled,
    enrolled,
    async enroll(sessionID: string) {
      if (!enabled || failedEnrollment.has(sessionID)) return
      try { await ctx.storage.set(`${LEAD_POLICY_PREFIX}${sessionID}`, true) }
      catch {
        failedEnrollment.add(sessionID)
        console.warn(`Lead policy enrollment unavailable for ${sessionID}; native reporting is preserved`)
      }
    },
    /** Whether an ended run was one the quiet gate stopped. The start time identifies
     * the run, because the gate's own interruption of a root looks like a user's. */
    async settled(sessionID: string, interrupted: boolean) {
      if (!enabled) return false
      const recorded = await ctx.storage.get(`${MODEL_ACTIVITY_PREFIX}${sessionID}`)
      if (recorded !== undefined) await clock(sessionID, await ctx.session.context({ sessionID: sessionID as SessionID }))
      if (!interrupted) return false
      const quiet = await ctx.storage.get(`${QUIET_RUN_PREFIX}${sessionID}`) as { busy: number } | undefined
      if (quiet === undefined) return false
      const session = await ctx.session.get({ sessionID: sessionID as SessionID })
      return session.time.busy === quiet.busy
    },
    async pending(sessionID: string) {
      return (await ctx.storage.scan({ prefix: `${LEAD_OUTBOX_PREFIX}${sessionID}/` })).entries.length > 0
    },
    async recover() {
      let after: string | undefined
      do {
        const page = await ctx.storage.scan({ prefix: LEAD_OUTBOX_PREFIX, ...(after === undefined ? {} : { after }) })
        // One failed recipient must not hold unrelated recipients' reports.
        const results = await Promise.allSettled(page.entries.map(entry => deliver(entry.key)))
        for (let index = 0; index < results.length; index++) {
          const key = page.entries[index].key
          if (results[index].status === "fulfilled") { warnedDeliveries.delete(key); continue }
          if (warnedDeliveries.has(key)) continue
          warnedDeliveries.add(key)
          console.warn(`Explicit lead report ${key} remains queued for retry`)
        }
        after = page.next
      } while (after !== undefined)
    },
    async report(input: { kind: Kind; text: string }, context: Pick<ToolContext, "sessionID" | "id">) {
      if (!kinds.includes(input.kind) || input.text.trim() === "") throw new Error("A lead report needs a kind and substantive text")
      const sender = await store.get(context.sessionID)
      if (!await enrolled(context.sessionID) || sender?.role !== "lead" || sender.parentID === null)
        throw new Error("Explicit reporting is available only to newly enrolled intermediate leads. Return your normal final response instead.")
      const digest = createHash("sha256").update(context.id).digest("hex")
      const key = `${LEAD_OUTBOX_PREFIX}${sender.sessionID}/${digest}`
      const callReceipt = `${RECEIPT_PREFIX}${sender.sessionID}/call-${digest}`
      await serialize(`${key}/prepare`, async () => {
        let id = await ctx.storage.get(callReceipt)
        if (id === undefined) {
          const saved = await ctx.storage.get(key)
          const item: Pending = saved === undefined
            ? { version: 1, sender: sender.sessionID, parent: sender.parentID!, id: createMessageID(), ...input }
            : pending(saved)
          id = item.id
          if (saved === undefined) await ctx.storage.set(key, item)
          await ctx.storage.set(callReceipt, id)
        }
        // An interrupted preparation may have persisted the outbox but not its
        // call receipt. Recovery still delivers that original frozen report.
      })
      try { await deliver(key) }
      catch { return "Report saved durably and queued for automatic delivery retry. Do not resend it. It remains visible as pendingParentReport in orchestration status and blocks completion until delivered." }
      return "Report delivered or parked for your parent. Continue managing your assignment; this does not complete it."
    },
    async install(report: (input: { kind: Kind; text: string }, context: ToolContext) => Promise<string>) {
      if (!enabled) return
      await ctx.tool.transform(editor => editor.add({ name: leadReportTool,
        description: "Newly enrolled intermediate leads only: send an actionable report to your direct parent while other work continues. " +
          "Use for a parent decision, blocker you cannot resolve, agreed checkpoint, or ready deliverable. Handle routine worker progress, review findings and fixes yourself. " +
          "Ordinary end-of-turn text while background work runs is not shown to your parent's model, including questions and results. " +
          "Reports to paused/completed parents are parked without waking them. A report does not complete your assignment; errors and quiescent final responses are already delivered automatically.",
        options: { codemode: false }, input: Schema.Struct({ kind: Schema.Literals(kinds), text: Schema.String }),
        async execute(input, context) { return { content: await report(input, context) } },
      }))
    },
    /** Keep native history intact. Only exact, individually matched report messages
     * are removed from the model view. Unknown/mixed content remains visible. */
    async boundary(sessionID: string, messages: SessionContext["messages"]): Promise<boolean> {
      if (!enabled || !messages.some(message => message.metadata?.source === "subagent")) return false
      try {
        const history = await ctx.session.context({ sessionID: sessionID as SessionID })
        const lastAssistant = history.findLastIndex(message => message.type === "assistant")
        const nativeReports = history.filter(message => message.type === "synthetic" && message.metadata?.source === "subagent")
        const newIDs = new Set(history.slice(lastAssistant + 1).map(message => message.id))
        const policies = new Map<string, Promise<boolean>>()
        const policy = (childID: string) => {
          if (!policies.has(childID)) policies.set(childID, (async () => {
            const child = await store.get(childID)
            return child?.parentID === sessionID && child.role === "lead" && await enrolled(childID)
          })())
          return policies.get(childID)!
        }
        const decisionKey = `${QUIET_REPORT_PREFIX}${sessionID}`
        let saved = decisions.get(sessionID)
        if (saved === undefined || nativeReports.some(message => saved![message.id] === undefined)) {
          saved = await serialize(decisionKey, async () => {
            const stored = await ctx.storage.get(decisionKey) as Record<string, boolean> | undefined
            const previous = stored === undefined ? {} : stored
            // Resolve the whole batch before one atomic storage replacement.
            // A partial read failure must not commit half a quiet decision.
            const additions = await Promise.all(nativeReports.filter(message => previous[message.id] === undefined).map(async message => {
              if (!newIDs.has(message.id)) return [message.id, false] as const
              const childID = runningLeadReport(message)
              if (childID !== undefined) return [message.id, await policy(childID)] as const
              const maybeChild = message.metadata?.childID
              if (typeof maybeChild === "string" && await policy(maybeChild)) {
                const childHistory = await ctx.session.context({ sessionID: maybeChild as SessionID })
                return [message.id, completedQuietLeadReport(message, childHistory)] as const
              }
              return [message.id, false] as const
            }))
            const next = { ...previous, ...Object.fromEntries(additions) }
            if (additions.length > 0) await ctx.storage.set(decisionKey, next)
            decisions.set(sessionID, next)
            return next
          })
        }
        const quiet = nativeReports.filter(message => saved![message.id] === true)
        const removed = new Set<string>()
        const filtered = messages.filter(message => {
          if (message.role !== "user" || message.metadata?.source !== "subagent") return true
          const source = quiet.find(item => item.id === message.id && item.metadata?.childID === message.metadata?.childID)
          if (source === undefined) return true
          removed.add(source.id)
          return false
        })
        // Never interrupt a model->tool->model continuation merely because a
        // routine report arrived while that tool was running.
        const last = history[lastAssistant]
        // A restart resumes a quieted child with only a notice added. Its last
        // reply had finished, so that notice continues nothing.
        const inputs = history.slice(lastAssistant + 1).filter(message => message.type !== "idle" && !(message.type === "synthetic" && isRestartNotice(message)))
        const pendingMessages = messages.slice(messages.findLastIndex(message => message.role === "assistant") + 1).filter(message => !isRestartNotice(message))
        let stop = last?.type === "assistant" && last.finish === "stop" && inputs.length > 0 &&
          inputs.every(message => removed.has(message.id)) && pendingMessages.length > 0 &&
          pendingMessages.every(message => message.role === "user" && typeof message.id === "string" && removed.has(message.id))
        messages.splice(0, messages.length, ...filtered)
        if (stop) {
          // Recheck after asynchronous classification. The native race probe
          // also covers input arriving after this final read, during shutdown.
          const current = await ctx.session.context({ sessionID: sessionID as SessionID })
          stop = current.length === history.length && current.every((message, index) => message.id === history[index].id)
          if (stop) {
            const session = await ctx.session.get({ sessionID: sessionID as SessionID })
            if (typeof session.time.busy !== "number") stop = false
            else {
              await clock(sessionID, current)
              await ctx.storage.set(`${QUIET_RUN_PREFIX}${sessionID}`, { busy: session.time.busy })
            }
          }
        }
        return stop
      } catch {
        // Availability failures must expose the report, never silently eat work.
        console.warn("Lead report boundary unavailable; native reports remain visible")
        return false
      }
    },
  }
}
