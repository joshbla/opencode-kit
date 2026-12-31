// Pure wire constants and history extractors shared between orchestration, lead-reporting, and gemini-lead.
import type { Plugin } from "@opencode/plugin"
import { isAutomaticActivity, isMaintenanceRequest } from "./messages.ts"

type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>

export const leadReportTool = "subagent_report"

export const leadReportText = (sender: string, kind: string, text: string) =>
  `Lead ${sender} — ${kind} (not task completion):\n${text}`

export const NO_RUN_REPORT = "No final report was recorded."

export const runReportText = (sessionID: string, automatic: boolean, state: string, text: string) =>
  `${automatic ? "Subagent" : "Resumed subagent"} ${sessionID}: run ${state}. This is a run report, not task completion.\n${text}`

/** Only text produced after the triggering input can become its report. */
export function resumedReport(history: History, inputID: string, first = false): string | undefined {
  const boundary = history.findIndex(message => message.id === inputID)
  if (boundary === -1) return undefined
  let maintenance = false
  let result: string | undefined
  for (const message of history.slice(boundary + 1)) {
    if (message.type === "user" || message.type === "synthetic") {
      maintenance = (first ? isAutomaticActivity : isMaintenanceRequest)([{ role: "user", content: message.text, metadata: message.metadata }])
      // A maintenance turn following a real reply cannot replace that reply,
      // even if it completed before the terminal-event observer got CPU time.
      if (maintenance && (first || result !== undefined)) return result
      continue
    }
    if (message.type !== "assistant" || maintenance || message.time.completed === undefined || message.finish === "tool-calls") continue
    result = message.content.filter(part => part.type === "text").map(part => part.text).join("\n")
    if (first) return result
  }
  return result
}
