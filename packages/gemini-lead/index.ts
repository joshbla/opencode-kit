import { createAntigravityAccountMonitor } from "./account-watch.ts"
import { productionLaunch } from "./lead-agent.ts"
import { createGeminiLeadPlugin, type ProcessLifetimePolicy } from "./plugin.ts"

/** Provisional process lifetime policy for the registered Gemini lead provider:
 * 15 minutes idle retirement and a soft cap of 12 live processes balance process hygiene against paid reopen cost. */
export const PRODUCTION_PROCESS_POLICY: ProcessLifetimePolicy = {
  idleMs: 15 * 60_000,
  maxProcesses: 12,
}

export default createGeminiLeadPlugin({
  ...PRODUCTION_PROCESS_POLICY,
  launch: (directory, profile) => productionLaunch(directory, { profile }),
  createAccountMonitor: () => createAntigravityAccountMonitor(),
})
