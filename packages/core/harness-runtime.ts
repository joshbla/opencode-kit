// Compatibility adapter over `core/capabilities.ts` harness runtime and compaction observer slots.
import {
  HARNESS_MACHINE,
  compactHarnessLive,
  compactHarnessSession,
  harnessBackground,
  harnessHandoffBlockers,
  hasHarnessForSession,
  hasHarnessRuntime,
  holdHarnessForSession,
  notifyHarnessCompaction,
  notifyHarnessCompactionFailed,
  registerHarnessCompactionObserver,
  registerHarnessRuntime,
  requestHarnessCompaction,
  settleHarnessForSession,
  stopHarnessItem,
  type HarnessCompactionEvent,
  type HarnessCompactionLive,
  type HarnessCompactionNow,
  type HarnessCompactionObserver,
  type HarnessCompactionRequest,
  type HarnessCompactionResult,
  type HarnessItem,
  type HarnessLiveCompactionResult,
  type HarnessRuntime,
} from "./capabilities.ts"

export {
  HARNESS_MACHINE,
  compactHarnessLive,
  compactHarnessSession as compactHarnessNow,
  harnessBackground,
  hasHarnessForSession,
  hasHarnessRuntime,
  notifyHarnessCompaction as notifyHarnessCompacted,
  notifyHarnessCompactionFailed,
  registerHarnessCompactionObserver,
  registerHarnessRuntime as registerHarness,
  requestHarnessCompaction,
  stopHarnessItem,
  type HarnessCompactionEvent,
  type HarnessCompactionLive,
  type HarnessCompactionNow,
  type HarnessCompactionObserver,
  type HarnessCompactionRequest,
  type HarnessCompactionResult,
  type HarnessItem,
  type HarnessLiveCompactionResult,
  type HarnessRuntime,
}

export interface HeldHandoff {
  /** Returns once no harness turn or process of this chat is left, so that its successor never works beside it. */
  settle(signal: AbortSignal | undefined): Promise<void>
  release(): void
}

/** Refuses a handoff that would cut something off. Otherwise the chat gets no new work until `release`. */
export function holdForHandoff(sessionID: string): HeldHandoff {
  const held = holdHarnessForSession(sessionID)
  const release = held === undefined ? () => {} : held
  const blockers = harnessHandoffBlockers(sessionID)
  if (blockers.length > 0) {
    release()
    throw new Error(`Handoff refused: this chat's agent stops before the next chat starts, which would cut off ${blockers.join("; ")}. Nothing was completed and no new chat was created. ` +
      "Wait for it or stop it first, also if it was kept. Work that must outlive this chat has to run detached from the agent.")
  }
  return {
    release,
    async settle(signal) {
      const settled = await settleHarnessForSession(sessionID)
      // Settling takes seconds, so the user may have stopped the chat meanwhile.
      if (held !== undefined || settled) signal?.throwIfAborted()
    },
  }
}
