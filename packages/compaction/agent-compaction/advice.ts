import type { CheckpointAdvice, CheckpointAdviceInput } from "@opencode-kit/core/capabilities"
import { label } from "../context-checkpoint-core.ts"
import { compactionPoint, type Point } from "./point.ts"
import type { CompactionState } from "./rpc.ts"
import { format, quoting } from "./summary.ts"

/** In order of urgency; a chat gets a note as soon as it reaches a later one. */
export const stages = ["early", "headsUp", "due", "overdue", "critical"] as const
export type Stage = typeof stages[number]

/** How far a chat is towards its compaction point, and past it through the rest of the working window. */
export function stage(tokens: number, point: Point): Stage {
  const room = point.window - point.due
  if (tokens >= point.due + room * 2 / 3) return "critical"
  if (tokens >= point.due + room / 3) return "overdue"
  if (tokens >= point.due) return "due"
  return tokens >= point.headsUp ? "headsUp" : "early"
}

const size = (tokens: number) => tokens.toLocaleString("en-US")
const percent = (tokens: number, of: number) => `${Math.round(tokens / of * 100)}%`

/** A sub-agent has no chat instruction about compaction, so each note that asks for it also says how. */
function childAdvice(at: Stage, state: CompactionState, point: Point, harness: boolean): string {
  if (state.remaining === 0) {
    const none = " You have used the one compaction a sub-agent gets and have none left."
    if (at === "early" || at === "headsUp") return `${none} Finish the work in progress and report; do not compact or hand off.`
    return `${none} Context is running out: finish only the operation in hand, then report what is done and what remains. Do not compact or hand off.`
  }
  if (at === "early") return ""
  const how = harness
    ? "To compact, call session_compact({ covers }) through Code Mode with nothing else in that response. covers is one line naming the work being compacted. Antigravity writes the summary, and you carry on with the task here."
    : `To compact, call session_compact({ covers, summary }) through Code Mode with nothing else in that response, and carry on with the task here afterwards. covers is one line naming the work being compacted; summary is the whole summary. ${quoting} ${format}`
  const otherwise = harness ? "Near 510,000 tokens Antigravity compacts by itself, without your focus, and that uses your compaction." : "Otherwise this chat is soon compacted for you, without a summary of your own."
  if (at === "headsUp") return ` You can compact this chat once, which comes due at about ${size(point.due)} tokens. If the work reaches a natural break before then, compact there rather than waiting. If it is nearly finished, finish and report instead. ${how}`
  if (at === "due") return ` Your one compaction is due. Unless you are about to report, compact now: finish the operation in hand first. ${how}`
  return ` Your one compaction is ${at === "critical" ? "long " : ""}overdue. Unless your next message is your report, make it your next step. ${otherwise} ${how}`
}

function advice(at: Stage, state: CompactionState, point: Point, harness: boolean): string {
  if (state.child === true) return childAdvice(at, state, point, harness)
  if (at === "early") return ""
  if (state.remaining === 0) {
    const handoff = "hand off to a fresh chat with session_handoff if the user has enabled handoffs; otherwise stop there and tell the user a fresh chat is needed"
    if (at === "headsUp") return ` This chat has used its last compaction, so it ends in a handoff, due at about ${size(point.due)} tokens. If the work reaches a natural break before then, ${handoff}.`
    if (at === "due") return ` This chat has used its last compaction and a handoff is due. Finish the operation in hand, then ${handoff}.`
    return ` This chat has used its last compaction and the handoff is ${at === "critical" ? "long " : ""}overdue. ${at === "critical" ? "Start nothing new: make" : "Make"} the project safe to leave, then ${handoff}.`
  }
  const total = state.used + state.remaining
  const which = `compaction ${state.used + 1} of ${total}${state.remaining === 1 ? ", the last before a handoff" : ""}`
  const how = harness ? "call session_compact({ covers })" : "call session_compact with the seven-section summary as its argument"
  if (at === "headsUp") return ` Compaction comes due at about ${size(point.due)} tokens (${which}). If the work reaches a natural break before then, compact there rather than waiting: bring the project's documents up to date and ${how}. Otherwise carry on.`
  if (at === "due") return ` Compaction is due (${which}). Compact now: finish the operation in hand, then ${how}. While compactions remain, compact here rather than handing off.`
  if (at === "overdue") return ` Compaction is overdue (${which}). Quality and cost worsen from here, so make it your next step: ${how}.`
  const tail = harness
    ? "Near 510,000 tokens Antigravity compacts by itself, without your focus, and that uses one of your compactions."
    : "Nothing will compact this chat for you, and it stops working once the model's window is full."
  return ` Compaction is long overdue (${which}). Start nothing new and ${how}. ${tail}`
}

/**
 * The context-size note for a chat that can compact: a main chat with the setting on, or a sub-agent. It replaces the ordinary note and the
 * handoff advisory. An undefined point means none is known for the model.
 */
export function compactionNote(tokens: number, point: Point | undefined, state: CompactionState, harness = false): string {
  const head = `${label}: This ${state.child === true ? "subagent session" : "conversation"} is at approximately ${size(tokens)} tokens of context`
  if (point === undefined) return `${head}. No compaction point is known for this model, so no warning will come. Tell the user, and judge for yourself when to ${state.remaining === 0 ? "hand off" : "compact"}.`
  return `${head} (${percent(tokens, point.due)} of this model's compaction point, about ${size(point.due)} tokens; ${percent(tokens, point.full)} of the full window).${advice(stage(tokens, point), state, point, harness)}`
}

/** The note's one-line Desktop label. */
export function compactionLabel(tokens: number, point: Point | undefined, state: CompactionState): string {
  const head = `Context checkpoint · ${Math.round(tokens / 1000)}k tokens`
  if (point === undefined) return `${head} · compaction point unknown`
  const at = stage(tokens, point)
  const next = state.remaining > 0 ? "compaction" : state.child === true ? "report" : "handoff"
  const urgency = { early: "", headsUp: ` · ${next} coming up`, due: ` · ${next} due`, overdue: ` · ${next} overdue`, critical: ` · ${next} long overdue` }[at]
  return `${head} · ${percent(tokens, point.due)} of compaction point · ${percent(tokens, point.full)} of window${urgency}`
}

/** The note for a chat's current size, as the context checkpoint asks for it. Without a known point only the size counts. */
export function checkpointAdvice({ tokens, state, model, harness }: Omit<CheckpointAdviceInput, "ctx" | "sessionID">): CheckpointAdvice {
  const point = compactionPoint(model)
  const at = point === undefined ? "early" : stage(tokens, point)
  return { stage: stages.indexOf(at), critical: at === "critical", text: compactionNote(tokens, point, state, harness), description: compactionLabel(tokens, point, state) }
}

/** What `/compaction` tells the user about the chat's current model. `name` is undefined when none was picked and none has answered. */
export function pointText(name: string | undefined, itself: boolean, point: Point | undefined): string {
  if (name === undefined) return "No model has answered here yet, so there is no compaction point to show. Run /compaction status after the first reply."
  if (itself) return `${name} compacts its own conversation inside Antigravity. OpenCode cannot compact it, so the agent gets the ordinary size notes and no compaction point.`
  if (point === undefined) return `No compaction point is known for ${name}: it is missing from the plugin's table, or its context window is not reported. The agent will not be told when compaction is due.`
  return `With ${name}, the agent gets a heads-up at about ${size(point.headsUp)} tokens and is told to compact at about ${size(point.due)}.`
}
