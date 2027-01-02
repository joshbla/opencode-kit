import type { Plugin } from "@opencode/plugin"
import type { Plugin as NativePlugin } from "@opencode/plugin/effect"
import { fromPromise } from "@opencode/plugin/promise/adapter"
import { Effect } from "effect"
import type { KeepExtension } from "./subagent-keep.ts"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { isMaintenanceRequest, isRestartNotice } from "./orchestration-store.ts"
import { orchestrationTool, setupOrchestration, type OrchestrationControls } from "./orchestration.ts"
import { providerCapabilities } from "@opencode-kit/core/provider-capabilities"
import { leadReportTool } from "./lead-reporting.ts"
import { HandoffCompletion } from "./subagent-keep/handoff-rpc.ts"

/** Ends a gated run without a model request. A bare interrupt counts as a service
 * shutdown, which keeps OpenCode's execution claim, so every later restart resumes
 * the session. Interrupting through the session API settles a root instead. With
 * `resume`, a steer accepted while the gate was deciding still runs; the input that
 * reached the gate has already been taken, so it cannot loop. Stock rings for any
 * pending steer, including input parked on purpose for a paused or completed task,
 * so callers pass `resume` only for a running, uncompleted task. OpenCode would
 * report the same interruption of a child to its parent as a cancellation, so a
 * child keeps the claim and the gates recognize the notice a restart adds. */
function endRun(ctx: NativePlugin.Context, sessionID: SessionContext["sessionID"], resume: () => Promise<boolean>) {
  return Effect.gen(function* () {
    const session = yield* ctx.session.get({ sessionID }).pipe(Effect.orDie)
    if (session.parentID === undefined) {
      const ring = yield* Effect.promise(resume)
      yield* ctx.session.interrupt({ sessionID, resume: ring }).pipe(Effect.orDie)
    }
    return yield* Effect.interrupt
  })
}

/** Pause at the next primary-model boundary, after the preceding step's tools
 * have settled. Installed V2 records this as interruption, not session deletion. */
export function installPauseGate(ctx: NativePlugin.Context, controls: Pick<OrchestrationControls, "pauseBoundary" | "resumable">) {
  return ctx.session.hook("context", event => Effect.gen(function* () {
    // Keep the tools/system prefix stable, but never let a rejected maintenance
    // tool call produce an unbounded model retry loop. This is not a task pause.
    if (maintenanceLimitReached(event.messages)) return yield* endRun(ctx, event.sessionID, () => controls.resumable(event.sessionID))
    const paused = yield* Effect.promise(() => controls.pauseBoundary(event.sessionID, event.messages))
    if (paused) return yield* endRun(ctx, event.sessionID, async () => false)
  }))
}

export function maintenanceLimitReached(received: SessionContext["messages"]): boolean {
  const messages = received.filter(message => !isRestartNotice(message))
  if (!isMaintenanceRequest(messages)) return false
  const ping = messages.findLastIndex(message => message.role === "user" && isMaintenanceRequest([message]))
  return ping !== -1 && messages.slice(ping + 1).some(message => message.role === "assistant")
}

/** The public Promise adapter preserves the keep plugin's scope and storage ID.
 * Keeping one owner avoids cross-plugin storage and independent schedulers. */
export function withOrchestration(createKeep: (extensions: readonly KeepExtension[]) => Plugin.Plugin): NativePlugin.Plugin {
  return {
    id: "local.subagent-keep",
    effect: ctx => Effect.gen(function* () {
      let controls: OrchestrationControls | undefined
      // Register before keep-warm's context observer: a quiet notification is
      // not genuine root work and must not extend its inactivity deadline.
      yield* ctx.session.hook("context", event => Effect.gen(function* () {
        if (controls === undefined) return
        const maintenance = isMaintenanceRequest(event.messages)
        const quiet = yield* Effect.promise(() => controls!.reportBoundary(event.sessionID, event.messages))
        // Some providers, such as the Gemini lead, end a quiet step themselves.
        if (quiet && !maintenance && !providerCapabilities(event.model.providerID).orchestration.ownsQuietFinish) return yield* endRun(ctx, event.sessionID, () => controls!.resumable(event.sessionID))
      }))
      const keep = createKeep([async runtime => {
        controls = await setupOrchestration(runtime.ctx, runtime.store, runtime.isMaintenance, undefined, {
          isRunning: runtime.isRunning,
          isObserved: runtime.isObserved,
        })
        const handoff = controls.completeHandoff
        await runtime.ctx.rpc.register(HandoffCompletion, {
          complete: async (input, { error }) => {
            try { return await handoff((input as { sessionID: string }).sessionID) }
            catch (cause) { return error("refused", cause instanceof Error ? cause.message : String(cause), {}) }
          },
        })
        return { unblocked: [orchestrationTool, leadReportTool], dispose: controls.dispose, drop: controls.drop, activeBranchWork: controls.hasActiveBranchWork }
      }])
      yield* fromPromise(keep).effect(ctx)
      if (controls !== undefined) yield* installPauseGate(ctx, controls)
    }),
  }
}
