import { Integration, Model, Provider } from "@opencode/plugin"
import type { Money } from "@opencode/schema/money"
import { GEMINI_LEAD_MODEL, GEMINI_LEAD_PROVIDER, providerCapabilities } from "./provider-capabilities.ts"

export const CLAUDE_OPUS = "claude-opus-5-6"
export const CLAUDE_OPUS_55 = "claude-opus-5-5"
export const OPENROUTER_OPUS_55 = "anthropic/claude-opus-5.5"
export const CODEX_ASTRA = "gpt-6.3-astra"
export const CODEX_LUNA = "gpt-6-luna"
export type CodexModelID = typeof CODEX_ASTRA | typeof CODEX_LUNA
export const OPENROUTER_LUNA = "openai/gpt-6-luna"
export const DEEPSEEK_FLASH = "deepseek/deepseek-v4.1-flash-1214"
export const KIMI_PRO = "moonshotai/kimi-k3.1-pro"
export const OPENROUTER_GEMINI_CARBON = "google/gemini-4-carbon"
export const OPENROUTER_GEMINI_NEON = "google/gemini-4-neon"

export type ModelRef = { readonly providerID: string; readonly id: string }
/** Shell cache-expiry alarm: it fires `margin` seconds before `lifetime` runs out. */
export type AlarmPolicy = { readonly lifetime: number; readonly margin: number }
/** Idle seconds before a keep-warm decision reminder and before a direct refresh, and how the refresh is sent. */
export type KeepSchedule = { readonly remind: number; readonly rescue: number; readonly method: "turn" | "generate" }
/** All times are seconds. */
export type CachePolicy = {
  /** How long an unused prompt cache can be relied on. Absent when unknown. */
  readonly lifetime?: number
  /** Pause after which a returning prompt gets the elapsed-time note. */
  readonly elapsedSeconds: number
  /** Shortest pause that a cache miss is blamed on. */
  readonly missPauseSeconds: number
  readonly alarm?: AlarmPolicy
  readonly keep?: KeepSchedule
}
/** Settings that replace the listed values, for a provider or for one of its models. */
export type PolicyOverrides<T> = {
  readonly providers: Readonly<Record<string, T>>
  readonly models?: Readonly<Record<string, Readonly<Record<string, T>>>>
}

export type CompactionWindow = { readonly window: number; readonly due: number }
export type PointModel = Pick<Model.Info, "limit"> & { readonly providerID: string; readonly id: string; readonly modelID?: string }
/** `full` is the model's whole window and `window` the part a chat should stay within; `headsUp` and `due` are context sizes. */
export type Point = { full: number; window: number; headsUp: number; due: number }

/** Dollars per million tokens. */
export type Price = { readonly input: number; readonly output: number; readonly read: number; readonly write: number }
/** What the model selector and the request need, for models the account providers offer. */
export type CatalogSpec = {
  readonly title: string
  readonly input: readonly ("text" | "image" | "pdf" | "audio" | "video")[]
  readonly limit: { readonly context: number; readonly output: number }
  readonly price?: Price
  readonly settings?: Readonly<Record<string, unknown>>
  /** Replaces the protocol's effort variants. */
  readonly efforts?: readonly string[]
}
export type ModelPolicy = {
  readonly compaction: CompactionWindow
  /** For providers that serve several caches. A provider-wide cache takes its timing from the provider instead. */
  readonly cache?: CachePolicy
  readonly catalog?: CatalogSpec
}

const minutes = (count: number) => count * 60

function cacheRow(lifetime: number, margin: number, elapsedSeconds: number, missPauseSeconds: number): CachePolicy {
  return { lifetime, elapsedSeconds, missPauseSeconds, alarm: { lifetime, margin } }
}

export const CLAUDE_CACHE_POLICY: CachePolicy = cacheRow(minutes(60), minutes(5), minutes(30), minutes(55))
export const ASTRA_CACHE_POLICY: CachePolicy = cacheRow(minutes(30), minutes(5), minutes(15), minutes(30))
export const GEMINI_CACHE_POLICY: CachePolicy = cacheRow(minutes(20), minutes(5), minutes(15), minutes(20))
/** No alarm: on a metered route, waking the agent every few minutes would cost more than the cache it saves. */
export const SHORT_CACHE_POLICY: CachePolicy = { lifetime: minutes(5), elapsedSeconds: minutes(15), missPauseSeconds: minutes(5) }

export const CLAUDE_KEEP_WINDOW = { remind: minutes(50), rescue: minutes(56) } as const
export const CODEX_KEEP_SCHEDULE: KeepSchedule = { remind: minutes(22), rescue: minutes(27), method: "generate" }

const claudeCache = CLAUDE_CACHE_POLICY
const astraCache = ASTRA_CACHE_POLICY
const geminiCache = GEMINI_CACHE_POLICY
const shortCache = SHORT_CACHE_POLICY
const claudeKeep = CLAUDE_KEEP_WINDOW
const codexKeep = CODEX_KEEP_SCHEDULE

/** OpenCode's own rule: it keeps 15% of the window free, or 16,000 tokens if that is more. */
const openCodeDue = (window: number) => window - Math.max(Math.floor(window * 0.15), window >= 32_000 ? 16_000 : 0)
const vendor = (window: number): CompactionWindow => ({ window, due: openCodeDue(window) })

// OpenCode 2.7.0's vendor caps (claude-context-caps.ts and openai-context-caps.ts). They do not reach this repository's
// account providers, so they are repeated here. DeepSeek and Kimi have no upstream cap and use the Claude window.
const claudeWindow = vendor(432_000)
const gptWindow = vendor(272_000)
// Antigravity compacts its own chats at about 510,000 tokens; this stays clear of it.
const geminiWindow: CompactionWindow = { window: 510_000, due: 460_000 }

const throughput = { provider: { sort: "throughput" } }
const claudeCatalog = (title: string): CatalogSpec => ({ title, input: ["text", "image", "pdf"], limit: { context: 1_000_000, output: 128_000 } })

/** Every known model, by exact ID. */
export const MODEL_POLICIES: ReadonlyMap<string, ModelPolicy> = new Map<string, ModelPolicy>([
  [CLAUDE_OPUS, { compaction: claudeWindow, catalog: claudeCatalog("Opus 5.6") }],
  [CLAUDE_OPUS_55, { compaction: claudeWindow, catalog: claudeCatalog("Opus 5.5") }],
  [CODEX_ASTRA, { compaction: gptWindow, cache: astraCache, catalog: {
    title: "GPT-6.3 Astra", input: ["text", "image", "pdf", "audio"], limit: { context: 1_050_000, output: 128_000 },
    settings: { store: false, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] } } }],
  [CODEX_LUNA, { compaction: gptWindow, catalog: {
    title: "GPT-6 Luna", input: ["text", "image", "pdf"], limit: { context: 1_050_000, output: 128_000 },
    settings: { store: false, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }, efforts: [] } }],
  [OPENROUTER_OPUS_55, { compaction: claudeWindow, cache: shortCache, catalog: {
    title: "Claude Opus 5.5", input: ["text", "image", "pdf"], limit: { context: 1_000_000, output: 128_000 },
    price: { input: 4, output: 20, read: 0.2, write: 5 }, settings: throughput } }],
  [DEEPSEEK_FLASH, { compaction: claudeWindow, cache: shortCache, catalog: {
    title: "DeepSeek Flash", input: ["text", "image"], limit: { context: 1_048_576, output: 384_000 },
    price: { input: 0.15, output: 0.6, read: 0.003, write: 0 },
    settings: { provider: { sort: "throughput", quantizations: ["fp8"] } }, efforts: ["none", "low", "high", "max"] } }],
  [OPENROUTER_LUNA, { compaction: gptWindow, cache: shortCache, catalog: {
    title: "GPT-6 Luna", input: ["text", "image", "pdf"], limit: { context: 1_050_000, output: 128_000 },
    price: { input: 0.1, output: 0.5, read: 0.01, write: 0.125 }, settings: throughput } }],
  [OPENROUTER_GEMINI_CARBON, { compaction: geminiWindow, cache: geminiCache, catalog: {
    title: "Gemini 4 Carbon", input: ["text", "image", "pdf"], limit: { context: 1_048_576, output: 943_718 },
    price: { input: 4, output: 20, read: 0.2, write: 0.1875 } } }],
  [OPENROUTER_GEMINI_NEON, { compaction: geminiWindow, cache: geminiCache, catalog: {
    title: "Gemini 4 Neon", input: ["text", "image", "pdf"], limit: { context: 1_048_576, output: 943_718 },
    price: { input: 3, output: 15, read: 0.15, write: 0.0833 } } }],
  [KIMI_PRO, { compaction: claudeWindow, cache: shortCache, catalog: {
    title: "Kimi K3.1 Pro", input: ["text", "image", "video"], limit: { context: 1_048_576, output: 943_718 },
    price: { input: 2, output: 10, read: 0.2, write: 0 },
    settings: { provider: { sort: "throughput", quantizations: ["mxfp4", "fp8", "bf16"] } } } }],
  [GEMINI_LEAD_MODEL, { compaction: geminiWindow, cache: geminiCache }],
])

function modelPolicy(id: string): ModelPolicy {
  const policy = MODEL_POLICIES.get(id)
  if (policy === undefined) throw new Error(`${id} has no model policy`)
  return policy
}

/** Standard built-in providers whose cache lifetime comes from the provider route, whatever model it serves. */
const providerCaches: ReadonlyMap<string, CachePolicy> = new Map<string, CachePolicy>([
  ["anthropic", { ...claudeCache, keep: { ...claudeKeep, method: "turn" } }],
  ["openai", { ...astraCache, keep: codexKeep }],
  [GEMINI_LEAD_PROVIDER, geminiCache],
])

export const OPENROUTER_CACHED_MODELS = [OPENROUTER_GEMINI_CARBON, OPENROUTER_GEMINI_NEON, OPENROUTER_OPUS_55, OPENROUTER_LUNA, DEEPSEEK_FLASH, KIMI_PRO] as const

function modelCaches(ids: readonly string[]): ReadonlyMap<string, CachePolicy> {
  return new Map(ids.map(id => {
    const { cache } = modelPolicy(id)
    if (cache === undefined) throw new Error(`${id} has no cache policy`)
    return [id, cache]
  }))
}

/** Standard built-in providers that serve several caches, with the models whose cache is known on that route. */
const routeCaches: ReadonlyMap<string, ReadonlyMap<string, CachePolicy>> = new Map([
  ["openai-api", modelCaches([CODEX_ASTRA])],
  ["gemini-api", modelCaches([GEMINI_LEAD_MODEL])],
  ["google", modelCaches([GEMINI_LEAD_MODEL])],
  ["openrouter", modelCaches(OPENROUTER_CACHED_MODELS)],
])

type ProviderCacheRegistration = { readonly policy: CachePolicy }
type RouteCacheRegistration = { readonly models: ReadonlyMap<string, CachePolicy> }
type PolicyRegistry = {
  readonly providerCaches: Map<string, ProviderCacheRegistration[]>
  readonly routeCaches: Map<string, RouteCacheRegistration[]>
}
const policyRegistryKey = Symbol.for("opencode-kit.model-policy.v1")

/** Shared by every loaded copy of this module, since each plugin can load its own. */
function policyRegistry(): PolicyRegistry {
  const shared = globalThis as { [policyRegistryKey]?: PolicyRegistry }
  const existing = shared[policyRegistryKey]
  if (existing !== undefined) return existing
  const created: PolicyRegistry = { providerCaches: new Map(), routeCaches: new Map() }
  shared[policyRegistryKey] = created
  return created
}

/**
 * Registers a provider-wide cache policy ahead of built-in defaults. The latest registration applies.
 * The returned disposer removes only its own registration.
 */
export function registerProviderCachePolicy(providerID: string, policy: CachePolicy): () => void {
  if (providerID === "") throw new Error("Provider cache policy needs a provider ID")
  const all = policyRegistry().providerCaches
  const entry: ProviderCacheRegistration = { policy }
  const current = all.get(providerID)
  if (current === undefined) all.set(providerID, [entry])
  else current.push(entry)
  return () => {
    const entries = all.get(providerID)
    if (entries === undefined) return
    const index = entries.indexOf(entry)
    if (index === -1) return
    entries.splice(index, 1)
    if (entries.length === 0) all.delete(providerID)
  }
}

/**
 * Registers per-model cache policies for a multi-model provider route ahead of built-in defaults.
 * Accepts model IDs (resolved from `MODEL_POLICIES`), a record, or a map.
 */
export function registerRouteCachePolicies(
  providerID: string,
  models: ReadonlyMap<string, CachePolicy> | Readonly<Record<string, CachePolicy>> | readonly string[],
): () => void {
  if (providerID === "") throw new Error("Route cache policies need a provider ID")
  const resolved: ReadonlyMap<string, CachePolicy> = Array.isArray(models)
    ? modelCaches(models)
    : models instanceof Map
      ? new Map(models)
      : new Map(Object.entries(models))
  const all = policyRegistry().routeCaches
  const entry: RouteCacheRegistration = { models: resolved }
  const current = all.get(providerID)
  if (current === undefined) all.set(providerID, [entry])
  else current.push(entry)
  return () => {
    const entries = all.get(providerID)
    if (entries === undefined) return
    const index = entries.indexOf(entry)
    if (index === -1) return
    entries.splice(index, 1)
    if (entries.length === 0) all.delete(providerID)
  }
}

/** For models without a row: no lifetime is claimed, so there is no alarm or warming, only the general note thresholds. */
export const unlisted: CachePolicy = { elapsedSeconds: minutes(30), missPauseSeconds: minutes(5) }

/** Built-in distinct rows, for checking them against a plugin's own settings. */
export const listed: readonly CachePolicy[] = [...providerCaches.values(), ...[...routeCaches.values()].flatMap(rows => [...rows.values()])]

/** Every built-in and currently registered cache policy row. */
export function listedCachePolicies(): readonly CachePolicy[] {
  const reg = policyRegistry()
  const registeredProviders = [...reg.providerCaches.values()].flatMap(entries => {
    const latest = entries.at(-1)
    return latest === undefined ? [] : [latest.policy]
  })
  const registeredRoutes = [...reg.routeCaches.values()].flatMap(entries => {
    const latest = entries.at(-1)
    return latest === undefined ? [] : [...latest.models.values()]
  })
  return [...listed, ...registeredProviders, ...registeredRoutes]
}

/** Whether a refresh from OpenCode cannot keep this provider's cache warm. No option overrides this. */
export function neverWarmed(providerID: string): boolean {
  return !providerCapabilities(providerID).cache.warmable
}

/** The model's row, or `unlisted`. Whole-task harness runs are deliberately unlisted. */
export function cachePolicy(model: ModelRef): CachePolicy {
  const reg = policyRegistry()
  const registeredRoute = reg.routeCaches.get(model.providerID)?.at(-1)?.models.get(model.id)
  const registeredProvider = reg.providerCaches.get(model.providerID)?.at(-1)?.policy
  const exact = routeCaches.get(model.providerID)?.get(model.id)
  const provider = providerCaches.get(model.providerID)
  const policy = registeredRoute !== undefined
    ? registeredRoute
    : registeredProvider !== undefined
      ? registeredProvider
      : exact !== undefined
        ? exact
        : provider !== undefined
          ? provider
          : unlisted
  if (policy.keep === undefined || !neverWarmed(model.providerID)) return policy
  const { keep: _, ...unwarmed } = policy
  return unwarmed
}

/** The model's override, then its provider's. */
function overrideFor<T>(overrides: PolicyOverrides<T>, providerID: string, modelID: string | undefined): T | undefined {
  const specific = modelID === undefined ? undefined : overrides.models?.[providerID]?.[modelID]
  return specific === undefined ? overrides.providers[providerID] : specific
}

/** When to warm the model's cache: an override, then its row. Undefined for providers that cannot be warmed, even with an override. */
export function warmingSchedule<T = KeepSchedule>(providerID: string | undefined, modelID: string | undefined,
  overrides: PolicyOverrides<T> = { providers: {} }): T | KeepSchedule | undefined {
  if (providerID === undefined || neverWarmed(providerID)) return undefined
  const override = overrideFor(overrides, providerID, modelID)
  if (override !== undefined) return override
  return modelID === undefined ? undefined : cachePolicy({ providerID, id: modelID }).keep
}

/** When to raise the cache-expiry alarm: an override, then the model's row. Undefined for providers without alarms, even with an override. */
export function alarmPolicy(model: ModelRef, overrides: PolicyOverrides<AlarmPolicy> = { providers: {} }): AlarmPolicy | undefined {
  if (providerCapabilities(model.providerID).cache.alarmMode === "none") return undefined
  const override = overrideFor(overrides, model.providerID, model.id)
  return override === undefined ? cachePolicy(model).alarm : override
}

/** The provider compacts through its harness's own command rather than OpenCode's summarizer. */
export function usesHarnessCompaction(providerID: string): boolean {
  return providerCapabilities(providerID).compaction.mode === "harness"
}

/** The provider compacts itself, outside agent-controlled compaction. */
export function compactsItself(providerID: string): boolean {
  return providerCapabilities(providerID).compaction.mode === "self"
}

/**
 * When the chat's agent is told to compact, and an earlier heads-up. A model reported with a smaller window than its row
 * follows OpenCode's rule for that window. Undefined when the model has no row, its limits are unknown or its provider
 * compacts itself.
 */
export function compactionPoint(model: PointModel | undefined): Point | undefined {
  if (model === undefined || compactsItself(model.providerID)) return undefined
  const row = MODEL_POLICIES.get(model.modelID === undefined ? model.id : model.modelID)?.compaction
  // OpenCode reports an unknown limit as 0 or leaves it out.
  const known = [model.limit.input, model.limit.context].filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0)
  if (row === undefined || known.length === 0) return undefined
  const full = Math.min(...known)
  const due = providerCapabilities(model.providerID).compaction.fixedDuePoint ? row.due : Math.min(row.due, openCodeDue(full))
  return { full, window: Math.min(full, row.window), due, headsUp: due - Math.min(50_000, Math.floor(due / 4)) }
}

export const DEFAULT_CODEX_MODELS = [CODEX_ASTRA] as const

const RESERVED_API_KEY_SETTINGS = new Set([
  "baseurl",
  "base_url",
  "apikey",
  "api_key",
  "headers",
  "fetch",
  "transport",
  "organization",
  "project",
  "integrationid",
  "integration_id",
  "package",
  "url",
  "endpoint",
])

function assertSafeApiKeySettings(value: unknown, label: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`)
  }
  const seen = new Set<object>()
  const visit = (node: unknown, path: string): void => {
    if (node === null || typeof node !== "object") return
    if (seen.has(node)) return
    seen.add(node)
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i], `${path}[${i}]`)
      return
    }
    for (const [key, item] of Object.entries(node)) {
      if (RESERVED_API_KEY_SETTINGS.has(key.toLowerCase())) {
        throw new Error(`${path}.${key} is a reserved transport/authentication setting and is not allowed on api-key models or variants.`)
      }
      visit(item, `${path}.${key}`)
    }
  }
  visit(value, label)
}

// The brand is type-only. A runtime schema import would load this repository's
// copy against the host's effect, which breaks whenever OpenCode updates effect.
const price = (amount: number) => amount as Money.USDPerMillionTokens

export type ProviderDefinition = { info: Provider.Info; models: Model.Info[] }

export type OpenRouterProviderSpec = {
  readonly id: string
  readonly name: string
  readonly apiKey: string
  readonly models: readonly string[]
  readonly modelNameSuffix?: string
}

export type ClaudeProviderSpec = {
  readonly id: string
  readonly name: string
  readonly label: string
  readonly models: readonly string[]
}

export type CodexProviderSpec = {
  readonly id: string
  readonly name: string
  readonly label: string
  readonly integrationID: string
  readonly models?: readonly string[]
}

export type ApiKeyModelSpec =
  | string
  | {
      readonly id: string
      readonly title?: string
      readonly input?: CatalogSpec["input"]
      readonly limit?: CatalogSpec["limit"]
      readonly efforts?: readonly string[]
      readonly effortSettings?: (effort: string) => Record<string, unknown>
      readonly settings?: Readonly<Record<string, unknown>>
      readonly price?: Price
    }

export type ApiKeyProviderSpec = {
  readonly id: string
  readonly name: string
  readonly package: string
  readonly apiKey: string
  readonly baseURL?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly models: readonly ApiKeyModelSpec[]
}

type Family = {
  readonly info: Partial<Provider.Info>
  readonly models: readonly string[]
  readonly modelName: (title: string) => string
  readonly efforts: readonly string[]
  readonly effortSettings: (effort: string) => Record<string, unknown>
  readonly tiers: readonly (readonly [string, string])[]
}

function requireNonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`${label} must be a non-empty string.`)
  return value
}

function buildCatalogModels(providerID: Provider.ID, family: Family): Model.Info[] {
  if (!Array.isArray(family.models) || family.models.length === 0) {
    throw new Error(`Provider ${providerID} requires at least one model.`)
  }
  return family.models.map((slug): Model.Info => {
    const { catalog } = modelPolicy(slug)
    if (catalog === undefined) throw new Error(`${slug} has no catalog entry`)
    const efforts = catalog.efforts === undefined ? family.efforts : catalog.efforts
    const tiers = efforts.includes("high") ? family.tiers : []
    return {
      ...Model.Info.default(providerID, Model.ID.make(slug)),
      name: family.modelName(catalog.title),
      capabilities: { tools: true, input: [...catalog.input], output: ["text"] },
      limit: { ...catalog.limit },
      ...(catalog.settings === undefined ? {} : { settings: structuredClone(catalog.settings) }),
      ...(catalog.price === undefined ? {} : { cost: [{ input: price(catalog.price.input), output: price(catalog.price.output),
        cache: { read: price(catalog.price.read), write: price(catalog.price.write) } }] }),
      // Plugin-defined sources do not pass through the config plugin's automatic
      // variant creation. Declare the verified native protocol overlays explicitly.
      variants: [
        ...efforts.map(effort => ({ id: Model.VariantID.make(effort), settings: family.effortSettings(effort) })),
        ...tiers.map(([tier, serviceTier]) => ({ id: Model.VariantID.make(tier), settings: { ...family.effortSettings("high"), serviceTier } })),
      ],
    }
  })
}

function buildFamilyProvider(providerName: string, family: Family): ProviderDefinition {
  const id = Provider.ID.make(requireNonEmpty(providerName, "Provider id"))
  return {
    info: { ...Provider.Info.empty(id), activation: "enabled", ...family.info },
    models: buildCatalogModels(id, family),
  }
}

export function buildOpenRouterProvider(spec: OpenRouterProviderSpec): ProviderDefinition {
  if (spec.models.includes(CODEX_LUNA)) throw new Error(`${CODEX_LUNA} requires a Codex subscription provider`)
  const id = requireNonEmpty(spec.id, "OpenRouter provider id")
  const name = requireNonEmpty(spec.name, `OpenRouter provider ${id} name`)
  if (typeof spec.apiKey !== "string" || spec.apiKey.trim() === "") throw new Error(`Missing ${id} key.`)
  const suffix = spec.modelNameSuffix === undefined ? "" : spec.modelNameSuffix.trim()
  return buildFamilyProvider(id, {
    info: {
      name,
      package: "@opencode/ai/providers/openrouter",
      settings: { apiKey: spec.apiKey },
      headers: { "HTTP-Referer": "", "X-Title": "" },
    },
    models: spec.models,
    modelName: title => suffix === "" ? title : `${title} ${suffix}`,
    efforts: ["low", "medium", "high"],
    effortSettings: effort => ({ reasoning: { effort } }),
    tiers: [],
  })
}

export function buildClaudeProvider(spec: ClaudeProviderSpec): ProviderDefinition {
  const id = requireNonEmpty(spec.id, "Claude provider id")
  const name = requireNonEmpty(spec.name, `Claude provider ${id} name`)
  const label = requireNonEmpty(spec.label, `Claude provider ${id} label`)
  return buildFamilyProvider(id, {
    info: {
      name,
      package: "@opencode/ai/providers/anthropic",
      settings: { apiKey: "local-bridge-not-an-api-key", baseURL: "http://127.0.0.1:1" },
    },
    models: spec.models,
    modelName: title => `${title} (${label})`,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    effortSettings: effort => ({ thinking: { type: "adaptive", display: "summarized" }, effort }),
    tiers: [],
  })
}

export function buildCodexProvider(spec: CodexProviderSpec): ProviderDefinition {
  const id = requireNonEmpty(spec.id, "Codex provider id")
  const name = requireNonEmpty(spec.name, `Codex provider ${id} name`)
  const label = requireNonEmpty(spec.label, `Codex provider ${id} label`)
  const integrationID = requireNonEmpty(spec.integrationID, `Codex provider ${id} integrationID`)
  const models = spec.models === undefined ? DEFAULT_CODEX_MODELS : spec.models
  for (const model of models) {
    if (model !== CODEX_ASTRA && model !== CODEX_LUNA) throw new Error(`Unsupported Codex model: ${model}`)
  }
  return buildFamilyProvider(id, {
    info: {
      name,
      package: "@opencode/ai/providers/openai/responses",
      integrationID: Integration.ID.make(integrationID),
      settings: { baseURL: "https://chatgpt.com/backend-api/codex", apiKey: "opencode-oauth-dummy-key", transport: "http", store: false, headerTimeout: 300000 },
    },
    models,
    modelName: title => `${title} (${label})`,
    efforts: ["low", "medium", "high", "xhigh", "max"],
    effortSettings: effort => ({ reasoningEffort: effort, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] }),
    // Codex speed tiers ride on high effort. Ultrafast is plan-gated and runs at
    // standard speed on accounts or models that OpenAI has not enabled.
    tiers: [["high-fast", "priority"], ["high-ultrafast", "ultrafast"]],
  })
}

function defaultApiKeyEffortSettings(pkg: string): (effort: string) => Record<string, unknown> {
  if (pkg === "@opencode/ai/providers/anthropic") return effort => ({ thinking: { type: "adaptive", display: "summarized" }, effort })
  if (pkg === "@opencode/ai/providers/openrouter") return effort => ({ reasoning: { effort } })
  if (pkg === "@opencode/ai/providers/openai/responses" || pkg === "@opencode/ai/providers/openai") return effort => ({ reasoningEffort: effort })
  return effort => ({ effort })
}

export function buildApiKeyProvider(spec: ApiKeyProviderSpec): ProviderDefinition {
  const idText = requireNonEmpty(spec.id, "API-key provider id")
  const name = requireNonEmpty(spec.name, `API-key provider ${idText} name`)
  const pkg = requireNonEmpty(spec.package, `API-key provider ${idText} package`)
  if (typeof spec.apiKey !== "string" || spec.apiKey.trim() === "") throw new Error(`Missing ${idText} key.`)
  if (spec.baseURL !== undefined) requireNonEmpty(spec.baseURL, `API-key provider ${idText} baseURL`)
  if (!Array.isArray(spec.models) || spec.models.length === 0) throw new Error(`API-key provider ${idText} requires at least one model.`)

  const providerID = Provider.ID.make(idText)
  const fallbackEffort = defaultApiKeyEffortSettings(pkg)
  const models = spec.models.map((entry): Model.Info => {
    if ((typeof entry === "string" ? entry : entry.id) === CODEX_LUNA) throw new Error(`${CODEX_LUNA} requires a Codex subscription provider`)
    if (typeof entry === "string") {
      const { catalog } = modelPolicy(entry)
      if (catalog === undefined) throw new Error(`${entry} has no catalog entry`)
      const efforts = catalog.efforts === undefined ? [] : catalog.efforts
      return {
        ...Model.Info.default(providerID, Model.ID.make(entry)),
        name: catalog.title,
        capabilities: { tools: true, input: [...catalog.input], output: ["text"] },
        limit: { ...catalog.limit },
        ...(catalog.settings === undefined ? {} : { settings: structuredClone(catalog.settings) }),
        ...(catalog.price === undefined ? {} : { cost: [{ input: price(catalog.price.input), output: price(catalog.price.output),
          cache: { read: price(catalog.price.read), write: price(catalog.price.write) } }] }),
        variants: efforts.map(effort => ({ id: Model.VariantID.make(effort), settings: fallbackEffort(effort) })),
      }
    }
    const modelID = requireNonEmpty(entry.id, `API-key provider ${idText} model id`)
    const catalog = MODEL_POLICIES.get(modelID)?.catalog
    const title = entry.title === undefined ? catalog?.title : entry.title
    const input = entry.input === undefined ? catalog?.input : entry.input
    const limit = entry.limit === undefined ? catalog?.limit : entry.limit
    const settings = entry.settings === undefined ? catalog?.settings : entry.settings
    const modelPrice = entry.price === undefined ? catalog?.price : entry.price
    const efforts: readonly string[] = entry.efforts === undefined ? (catalog?.efforts === undefined ? [] : catalog.efforts) : entry.efforts
    if (typeof title !== "string" || title.trim() === "") throw new Error(`Model ${idText}/${modelID} requires a non-empty title.`)
    if (!Array.isArray(input) || input.length === 0) throw new Error(`Model ${idText}/${modelID} requires at least one input modality.`)
    if (limit === undefined || !Number.isFinite(limit.context) || limit.context <= 0 || !Number.isFinite(limit.output) || limit.output <= 0) {
      throw new Error(`Model ${idText}/${modelID} requires positive context and output limits.`)
    }
    const effortSettings = entry.effortSettings === undefined ? fallbackEffort : entry.effortSettings
    if (settings !== undefined) {
      assertSafeApiKeySettings(settings, `Model ${idText}/${modelID} settings`)
    }
    const variants = efforts.map(effort => {
      const variantSettings = effortSettings(effort)
      assertSafeApiKeySettings(variantSettings, `Model ${idText}/${modelID} variant ${effort} settings`)
      return { id: Model.VariantID.make(effort), settings: structuredClone(variantSettings) }
    })
    return {
      ...Model.Info.default(providerID, Model.ID.make(modelID)),
      name: title,
      capabilities: { tools: true, input: [...input], output: ["text"] },
      limit: { ...limit },
      ...(settings === undefined ? {} : { settings: structuredClone(settings) }),
      ...(modelPrice === undefined ? {} : { cost: [{ input: price(modelPrice.input), output: price(modelPrice.output),
        cache: { read: price(modelPrice.read), write: price(modelPrice.write) } }] }),
      variants,
    }
  })

  const providerSettings: Record<string, unknown> = { apiKey: spec.apiKey }
  if (spec.baseURL !== undefined) providerSettings.baseURL = spec.baseURL
  return {
    info: {
      ...Provider.Info.empty(providerID),
      activation: "enabled",
      name,
      package: pkg,
      settings: providerSettings,
      ...(spec.headers === undefined ? {} : { headers: { ...spec.headers } }),
    },
    models,
  }
}
