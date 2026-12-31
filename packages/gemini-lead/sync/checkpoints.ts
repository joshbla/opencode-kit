// Builds the updated checkpoint list after a step finishes, parks, ends quietly, or is interrupted.
import type { Message } from "@opencode/ai/effect"
import { assistantHash, groups, type EmittedPart } from "./fingerprint.ts"
import type { Checkpoint } from "./record.ts"

export interface BuildCheckpointsInput {
  readonly messages: readonly Message[]
  readonly previous?: readonly Checkpoint[]
  readonly emitted?: readonly EmittedPart[]
  /** ACP `messageId` settled by this step (or inherited by a local quiet finish). */
  readonly messageId?: string
  /** True when the step was answered locally (quiet finish) without an agy turn. */
  readonly local?: boolean
}

export function buildCheckpoints(input: BuildCheckpointsInput): Checkpoint[] {
  const prev = input.previous === undefined ? [] : input.previous
  const current = groups(input.messages, prev)
  const checkpoints: Checkpoint[] = []

  for (let i = 0; i < current.length; i++) {
    const group = current[i]
    const saved = prev[i]
    if (saved !== undefined && saved.hash === group.hash) checkpoints.push(saved)
    else checkpoints.push({ hash: group.hash })
  }

  if (input.emitted !== undefined && input.emitted.length > 0) {
    const hash = assistantHash(input.emitted)
    if (hash !== undefined) {
      const local = input.local === true
      // A local checkpoint (e.g. quiet finish) may inherit an earlier ACP `messageId` only when the
      // immediately preceding group already settled at that `messageId`; otherwise intervening
      // unsettled turns (such as a stopped turn) would be skipped on a later `session/fork`.
      const messageId = input.messageId !== undefined && (!local || checkpoints.at(-1)?.messageId === input.messageId)
        ? input.messageId
        : undefined
      checkpoints.push({
        hash,
        ...(messageId === undefined ? {} : { messageId }),
        ...(local ? { local: true } : {}),
      })
    }
  }

  return checkpoints
}
