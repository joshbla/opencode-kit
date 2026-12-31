import assert from "node:assert/strict"
import test from "node:test"
import {
  ASTRA_CACHE_POLICY,
  CLAUDE_CACHE_POLICY,
  CLAUDE_KEEP_WINDOW,
  CLAUDE_OPUS,
  CLAUDE_OPUS_55,
  CODEX_ASTRA,
  CODEX_LUNA,
  CODEX_KEEP_SCHEDULE,
  DEEPSEEK_FLASH,
  GEMINI_CACHE_POLICY,
  KIMI_PRO,
  MODEL_POLICIES,
  OPENROUTER_CACHED_MODELS,
  OPENROUTER_GEMINI_CARBON,
  OPENROUTER_GEMINI_NEON,
  OPENROUTER_LUNA,
  OPENROUTER_OPUS_55,
  SHORT_CACHE_POLICY,
  alarmPolicy,
  buildApiKeyProvider,
  buildClaudeProvider,
  buildCodexProvider,
  buildOpenRouterProvider,
  cachePolicy,
  compactionPoint,
  compactsItself,
  listed,
  listedCachePolicies,
  neverWarmed,
  registerProviderCachePolicy,
  registerRouteCachePolicies,
  unlisted,
  usesHarnessCompaction,
  warmingSchedule,
} from "./model-policy.ts"
import {
  AGY_PROVIDER_CAPABILITIES,
  DEFAULT_PROVIDER_CAPABILITIES,
  GEMINI_LEAD_CAPABILITIES,
  GEMINI_LEAD_MODEL,
  GEMINI_LEAD_PROVIDER,
  WHOLE_TASK_HARNESS_CAPABILITIES,
  providerCapabilities,
  registerProviderCapabilities,
} from "./provider-capabilities.ts"

const ids = (values: readonly { id: string }[] | undefined) => values?.map(value => value.id)

const claude = { window: 432_000, due: 367_200, headsUp: 317_200 }
const gpt = { window: 272_000, due: 231_200, headsUp: 181_200 }
const gemini = { window: 510_000, due: 460_000, headsUp: 410_000 }

test("every modeled catalog entry has a known compaction point", () => {
  const rows: readonly [string, { window: number; due: number; headsUp: number }][] = [
    [CLAUDE_OPUS, claude],
    [CLAUDE_OPUS_55, claude],
    [OPENROUTER_OPUS_55, claude],
    [CODEX_ASTRA, gpt],
    [CODEX_LUNA, gpt],
    [OPENROUTER_LUNA, gpt],
    [DEEPSEEK_FLASH, claude],
    [KIMI_PRO, claude],
    [GEMINI_LEAD_MODEL, gemini],
    [OPENROUTER_GEMINI_NEON, gemini],
    [OPENROUTER_GEMINI_CARBON, gemini],
  ]
  assert.equal(MODEL_POLICIES.size, rows.length)
  for (const [id, expected] of rows) {
    assert.deepEqual(
      compactionPoint({ providerID: "custom", id, limit: { context: 1_000_000, output: 128_000 } }),
      { full: 1_000_000, ...expected },
      id,
    )
  }
  assert.equal(
    compactionPoint({ providerID: "custom", id: "unknown-model", limit: { context: 1_000_000, output: 128_000 } }),
    undefined,
  )
  assert.equal(compactionPoint(undefined), undefined)
})

test("built-in providers expose generic cache, alarm, and warming policies with zero private aliases", () => {
  assert.deepEqual(cachePolicy({ providerID: "anthropic", id: CLAUDE_OPUS_55 }), {
    ...CLAUDE_CACHE_POLICY,
    keep: { ...CLAUDE_KEEP_WINDOW, method: "turn" },
  })
  assert.deepEqual(cachePolicy({ providerID: "openai", id: CODEX_ASTRA }), {
    ...ASTRA_CACHE_POLICY,
    keep: CODEX_KEEP_SCHEDULE,
  })
  assert.deepEqual(cachePolicy({ providerID: GEMINI_LEAD_PROVIDER, id: GEMINI_LEAD_MODEL }), GEMINI_CACHE_POLICY)
  assert.deepEqual(cachePolicy({ providerID: "gemini-api", id: GEMINI_LEAD_MODEL }), GEMINI_CACHE_POLICY)
  assert.deepEqual(cachePolicy({ providerID: "google", id: GEMINI_LEAD_MODEL }), GEMINI_CACHE_POLICY)
  assert.deepEqual(cachePolicy({ providerID: "openai-api", id: CODEX_ASTRA }), ASTRA_CACHE_POLICY)
  assert.deepEqual(cachePolicy({ providerID: "openrouter", id: OPENROUTER_LUNA }), SHORT_CACHE_POLICY)
  assert.deepEqual(cachePolicy({ providerID: "openrouter", id: OPENROUTER_GEMINI_NEON }), GEMINI_CACHE_POLICY)

  // Custom or site-specific provider aliases are not baked into public core.
  for (const alias of [
    "custom-codex",
    "custom-claude",
    "custom-router",
    "custom-harness",
  ]) {
    assert.equal(cachePolicy({ providerID: alias, id: CLAUDE_OPUS_55 }), unlisted, `${alias} must not be built into core`)
    assert.equal(cachePolicy({ providerID: alias, id: CODEX_ASTRA }), unlisted, `${alias} must not be built into core`)
  }

  // Alarms and warming derive from cachePolicy
  assert.deepEqual(alarmPolicy({ providerID: "anthropic", id: CLAUDE_OPUS_55 }), { lifetime: 3600, margin: 300 })
  assert.equal(alarmPolicy({ providerID: "openrouter", id: OPENROUTER_LUNA }), undefined)
  assert.deepEqual(warmingSchedule("anthropic", CLAUDE_OPUS_55), { remind: 3000, rescue: 3360, method: "turn" })
  assert.deepEqual(warmingSchedule("openai", CODEX_ASTRA), { remind: 1320, rescue: 1620, method: "generate" })
  assert.equal(warmingSchedule("openai-api", CODEX_ASTRA), undefined)
  assert.equal(warmingSchedule(GEMINI_LEAD_PROVIDER, GEMINI_LEAD_MODEL), undefined)
})

test("runtime registration adds provider and route cache policies with clean disposal", () => {
  const baselineCount = listedCachePolicies().length
  assert.equal(listed.length, baselineCount)

  const customClaudePolicy = { ...CLAUDE_CACHE_POLICY, keep: { ...CLAUDE_KEEP_WINDOW, method: "generate" as const } }
  const disposeProvider = registerProviderCachePolicy("provider-primary", customClaudePolicy)
  const disposeRoute = registerRouteCachePolicies("provider-router", OPENROUTER_CACHED_MODELS)
  try {
    assert.deepEqual(
      cachePolicy({ providerID: "provider-primary", id: CLAUDE_OPUS_55 }),
      customClaudePolicy,
    )
    assert.deepEqual(
      cachePolicy({ providerID: "provider-router", id: OPENROUTER_LUNA }),
      SHORT_CACHE_POLICY,
    )
    assert.deepEqual(
      cachePolicy({ providerID: "provider-router", id: OPENROUTER_GEMINI_NEON }),
      GEMINI_CACHE_POLICY,
    )
    assert.equal(cachePolicy({ providerID: "provider-router", id: "unknown/model" }), unlisted)
    assert.ok(listedCachePolicies().length > baselineCount)

    // Whole-task harness capability suppresses warming even when a cache policy is registered.
    const disposeCap = registerProviderCapabilities("provider-primary", WHOLE_TASK_HARNESS_CAPABILITIES)
    try {
      assert.equal(neverWarmed("provider-primary"), true)
      assert.equal(cachePolicy({ providerID: "provider-primary", id: CLAUDE_OPUS_55 }).keep, undefined)
    } finally {
      disposeCap()
    }
    assert.deepEqual(warmingSchedule("provider-primary", CLAUDE_OPUS_55), { remind: 3000, rescue: 3360, method: "generate" })
  } finally {
    disposeProvider()
    disposeRoute()
  }

  assert.equal(cachePolicy({ providerID: "provider-primary", id: CLAUDE_OPUS_55 }), unlisted)
  assert.equal(cachePolicy({ providerID: "provider-router", id: OPENROUTER_LUNA }), unlisted)
  assert.equal(listedCachePolicies().length, baselineCount)
})

test("provider capabilities default cleanly, support gemini-lead built-in, and register dynamically", () => {
  assert.deepEqual(providerCapabilities("unknown"), DEFAULT_PROVIDER_CAPABILITIES)
  assert.deepEqual(providerCapabilities(GEMINI_LEAD_PROVIDER), GEMINI_LEAD_CAPABILITIES)
  assert.equal(usesHarnessCompaction(GEMINI_LEAD_PROVIDER), true)
  assert.equal(compactsItself(GEMINI_LEAD_PROVIDER), false)
  assert.equal(neverWarmed(GEMINI_LEAD_PROVIDER), true)

  const dispose = registerProviderCapabilities("harness-provider", AGY_PROVIDER_CAPABILITIES)
  try {
    assert.deepEqual(providerCapabilities("harness-provider"), AGY_PROVIDER_CAPABILITIES)
    assert.equal(compactsItself("harness-provider"), true)
    assert.equal(usesHarnessCompaction("harness-provider"), false)
    assert.equal(neverWarmed("harness-provider"), true)
    assert.equal(
      compactionPoint({ providerID: "harness-provider", id: CLAUDE_OPUS_55, limit: { context: 1_000_000, output: 128_000 } }),
      undefined,
    )
  } finally {
    dispose()
  }
  assert.deepEqual(providerCapabilities("harness-provider"), DEFAULT_PROVIDER_CAPABILITIES)
})

test("buildCodexProvider builds GPT-6.3 Astra with standard variants", () => {
  const provider = buildCodexProvider({
    id: "codex-custom",
    name: "Codex (Custom)",
    label: "Custom",
    integrationID: "codex-custom",
  })
  assert.equal(provider.info.id, "codex-custom")
  assert.equal(provider.info.name, "Codex (Custom)")
  assert.deepEqual(ids(provider.models), [CODEX_ASTRA])
  assert.equal(provider.models[0].name, "GPT-6.3 Astra (Custom)")
  assert.deepEqual(ids(provider.models[0].variants), ["low", "medium", "high", "xhigh", "max", "high-fast", "high-ultrafast"])
})

test("Codex Luna opts into subscription defaults without Astra speed or effort overrides", () => {
  const spec = { id: "custom", name: "Codex", label: "Custom", integrationID: "custom" }
  const provider = buildCodexProvider({ ...spec, models: [CODEX_ASTRA, CODEX_LUNA] })
  assert.deepEqual(ids(provider.models), [CODEX_ASTRA, "gpt-6-luna"])
  assert.equal(provider.info.settings?.baseURL, "https://chatgpt.com/backend-api/codex")
  assert.equal(provider.info.integrationID, spec.integrationID)
  const [astra, luna] = provider.models
  assert.equal(luna.name, "GPT-6 Luna (Custom)")
  assert.deepEqual(luna.variants, [])
  assert.deepEqual(luna.settings, { store: false, reasoningSummary: "auto", include: ["reasoning.encrypted_content"] })
  assert.deepEqual(luna.cost, astra.cost)
  assert.deepEqual(cachePolicy({ providerID: "openai", id: CODEX_LUNA }), cachePolicy({ providerID: "openai", id: CODEX_ASTRA }))
  assert.equal(cachePolicy({ providerID: "openai-api", id: CODEX_LUNA }), unlisted)
  assert.throws(() => buildCodexProvider({ ...spec, models: [OPENROUTER_LUNA] }), /Unsupported Codex model/)
  const metered = { id: "custom", name: "Custom", apiKey: "dummy", models: [CODEX_LUNA] }
  assert.throws(() => buildApiKeyProvider({ ...metered, models: [{ id: CODEX_LUNA }], package: "@opencode/ai/providers/openai" }), /requires a Codex subscription/)
  assert.throws(() => buildOpenRouterProvider(metered), /requires a Codex subscription/)
  assert.throws(() => buildApiKeyProvider({ ...metered, package: "@opencode/ai/providers/openai" }), /requires a Codex subscription/)
})

test("buildClaudeProvider builds configured Claude models with effort variants", () => {
  const provider = buildClaudeProvider({
    id: "claude-custom",
    name: "Claude (Custom)",
    label: "Custom",
    models: [CLAUDE_OPUS_55, CLAUDE_OPUS],
  })
  assert.equal(provider.info.id, "claude-custom")
  assert.deepEqual(ids(provider.models), [CLAUDE_OPUS_55, CLAUDE_OPUS])
  assert.equal(provider.models[0].name, "Opus 5.5 (Custom)")
  assert.deepEqual(ids(provider.models[0].variants), ["low", "medium", "high", "xhigh", "max"])
})

test("buildOpenRouterProvider binds API key and configured models", () => {
  const provider = buildOpenRouterProvider({
    id: "openrouter-custom",
    name: "OpenRouter (Custom)",
    apiKey: "sk-or-test",
    models: [OPENROUTER_LUNA, DEEPSEEK_FLASH],
    modelNameSuffix: "Custom",
  })
  assert.equal(provider.info.id, "openrouter-custom")
  assert.equal(provider.info.name, "OpenRouter (Custom)")
  assert.equal(provider.info.settings?.apiKey, "sk-or-test")
  assert.deepEqual(ids(provider.models), [OPENROUTER_LUNA, DEEPSEEK_FLASH])
  assert.equal(provider.models[0].name, "GPT-6 Luna Custom")
})

test("buildApiKeyProvider constructs generic API-key providers with optional baseURL and efforts", () => {
  const provider = buildApiKeyProvider({
    id: "custom-api",
    name: "Custom API",
    package: "@ai-sdk/openai",
    apiKey: "sk-test",
    baseURL: "https://api.example.test/v1",
    models: [
      {
        id: "model-1",
        title: "Model 1",
        input: ["text", "image"],
        limit: { context: 128_000, output: 16_384 },
        price: { input: 2, output: 8, read: 0.5, write: 2.5 },
        settings: { store: false },
        efforts: ["high"],
        effortSettings: effort => ({ reasoningEffort: effort }),
      },
    ],
  })
  assert.equal(provider.info.id, "custom-api")
  assert.equal(provider.info.package, "@ai-sdk/openai")
  assert.equal(provider.info.settings?.baseURL, "https://api.example.test/v1")
  assert.equal(provider.models[0].name, "Model 1")
  assert.deepEqual(ids(provider.models[0].variants), ["high"])
  assert.equal(provider.models[0].cost?.[0]?.input, 2)
})
