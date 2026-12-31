export const AGY_MODEL = "gemini-4-neon-high"
/** The context Antigravity works within: it compacts a chat by itself near this size, although `agy` reports a 1M window. */
export const ANTIGRAVITY_WINDOW = 512_000
/** The provider of a chat led by Gemini through `agy acp`. Separate from whole-task harness providers. */
export const GEMINI_LEAD_PROVIDER = "gemini-lead"
export const GEMINI_LEAD_MODEL = "gemini-4-neon"

/** How a provider differs from an ordinary OpenCode model route. Behavior depends on these, never on provider IDs. */
export type ProviderCapabilities = {
  readonly compaction: {
    /** `native`: OpenCode's summarizer. `harness`: the harness's own command, on request. `self`: the harness alone decides. */
    readonly mode: "native" | "harness" | "self"
    /** The model's due point applies as listed, because the reported window already leaves out the harness's reserve. */
    readonly fixedDuePoint: boolean
    /** No context-size notes. */
    readonly suppressCheckpoints: boolean
  }
  readonly orchestration: {
    /** A message can reach a run in progress. */
    readonly supportsSteer: boolean
    /** A synthetic orchestration message can start another run. Native follow-ups to a finished task are separate. */
    readonly supportsResume: boolean
    /** The provider ends a quiet step itself, so orchestration must not interrupt it. */
    readonly ownsQuietFinish: boolean
    /** Status reports the task as retained without maintenance inference. */
    readonly excludeFromMaintenanceWarmth: boolean
    /** Reports of finished work leave out the context size. */
    readonly omitCompletionContextTotal: boolean
  }
  readonly usage: {
    /** Recorded usage describes one context window. False when it adds up a whole task. */
    readonly singleTurnContext: boolean
    /** Steps that sent no model request are recorded with all-zero usage. */
    readonly emitsZeroTokenSteps: boolean
    /** Usage without output means the cache split could not be read, not that the cache was missed. */
    readonly unsplitHasZeroOutput: boolean
    /** A compaction can leave no history entry and show only as a smaller context. */
    readonly detectsImplicitCompactionDrop: boolean
  }
  readonly cache: {
    /** A refresh from OpenCode can keep the cache warm. No option overrides false. */
    readonly warmable: boolean
    /** `policy`: timed from the step's start. `latest-request`: timed from the latest tool call. `none`: no alarm, even if configured. */
    readonly alarmMode: "policy" | "none" | "latest-request"
  }
  readonly auxiliary: {
    /** `generate`: a finished run can be asked for inefficiencies. `answer-only`: they come only from its final answer. */
    readonly efficiencyMode: "generate" | "answer-only"
  }
}

export const DEFAULT_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  compaction: { mode: "native", fixedDuePoint: false, suppressCheckpoints: false },
  orchestration: { supportsSteer: true, supportsResume: true, ownsQuietFinish: false, excludeFromMaintenanceWarmth: false, omitCompletionContextTotal: false },
  usage: { singleTurnContext: true, emitsZeroTokenSteps: false, unsplitHasZeroOutput: false, detectsImplicitCompactionDrop: false },
  cache: { warmable: true, alarmMode: "policy" },
  auxiliary: { efficiencyMode: "generate" },
}

/** Capabilities for a whole-task harness provider where each delegated task runs as one step. */
export const AGY_PROVIDER_CAPABILITIES: ProviderCapabilities = {
  compaction: { mode: "self", fixedDuePoint: false, suppressCheckpoints: true },
  orchestration: { supportsSteer: false, supportsResume: false, ownsQuietFinish: false, excludeFromMaintenanceWarmth: true, omitCompletionContextTotal: true },
  usage: { singleTurnContext: false, emitsZeroTokenSteps: false, unsplitHasZeroOutput: false, detectsImplicitCompactionDrop: false },
  cache: { warmable: false, alarmMode: "none" },
  auxiliary: { efficiencyMode: "answer-only" },
}
export const WHOLE_TASK_HARNESS_CAPABILITIES: ProviderCapabilities = AGY_PROVIDER_CAPABILITIES

export const GEMINI_LEAD_CAPABILITIES: ProviderCapabilities = {
  compaction: { mode: "harness", fixedDuePoint: true, suppressCheckpoints: false },
  orchestration: { supportsSteer: true, supportsResume: true, ownsQuietFinish: true, excludeFromMaintenanceWarmth: false, omitCompletionContextTotal: false },
  usage: { singleTurnContext: true, emitsZeroTokenSteps: true, unsplitHasZeroOutput: true, detectsImplicitCompactionDrop: true },
  cache: { warmable: false, alarmMode: "latest-request" },
  auxiliary: { efficiencyMode: "generate" },
}

const builtIn: ReadonlyMap<string, ProviderCapabilities> = new Map([
  [GEMINI_LEAD_PROVIDER, GEMINI_LEAD_CAPABILITIES] as const,
])

type Registration = { readonly capabilities: ProviderCapabilities }
type Registry = Map<string, Registration[]>
const registryKey = Symbol.for("opencode-kit.provider-capabilities.v1")

/** Shared by every loaded copy of this module, since each plugin can load its own. */
function registry(): Registry {
  const shared = globalThis as { [registryKey]?: Registry }
  const existing = shared[registryKey]
  if (existing !== undefined) return existing
  const created: Registry = new Map()
  shared[registryKey] = created
  return created
}

/**
 * Declares a provider's capabilities, ahead of any built-in ones. The latest registration applies. The returned disposer
 * removes only its own, so a reloaded plugin's late cleanup cannot remove its replacement's.
 */
export function registerProviderCapabilities(providerID: string, capabilities: ProviderCapabilities): () => void {
  if (providerID === "") throw new Error("Provider capabilities need a provider ID")
  const all = registry()
  const registration: Registration = { capabilities }
  const current = all.get(providerID)
  if (current === undefined) all.set(providerID, [registration])
  else current.push(registration)
  return () => {
    const entries = all.get(providerID)
    if (entries === undefined) return
    const index = entries.indexOf(registration)
    if (index === -1) return
    entries.splice(index, 1)
    if (entries.length === 0) all.delete(providerID)
  }
}

/** Registered capabilities, then built-in ones by exact ID; every other provider is an ordinary OpenCode route. */
export function providerCapabilities(providerID: string | undefined): ProviderCapabilities {
  if (providerID === undefined) return DEFAULT_PROVIDER_CAPABILITIES
  const registered = registry().get(providerID)?.at(-1)
  if (registered !== undefined) return registered.capabilities
  const known = builtIn.get(providerID)
  return known === undefined ? DEFAULT_PROVIDER_CAPABILITIES : known
}
