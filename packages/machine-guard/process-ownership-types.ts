// What process ownership and the harness runtimes tell each other about running work.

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
export type ProcessItem = ScannedItem & {
  firstSeen: number
  origin?: { callID: string; command: string }
  decision: Decision
  handedUpTo?: string
}
