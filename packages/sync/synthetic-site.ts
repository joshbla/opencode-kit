// A small made-up site for this package's own tests, exercising every hook without any real configuration.
import { createPackRegistry, definePack, fail, flag, objectFields, parseOptions, PLATFORMS, SURFACES, text, type AgentConfig } from "./engine/index.ts"
import type { SyncSite } from "./site.ts"

export const RETIRED_PACK = "retired-tool"

type SyntheticAccounts = { readonly provider: string; readonly secretFile: string; readonly verified: boolean }
const anywhere = { platforms: PLATFORMS, surfaces: SURFACES } as const
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

const agents: Readonly<Record<string, AgentConfig>> = {
  helper: { mode: "subagent", permission: { task: "deny" } },
  worker: { mode: "subagent" },
}

const packs = createPackRegistry([
  definePack<object, { readonly accounts: SyntheticAccounts }>({
    ...anywhere, id: "accounts", description: "The synthetic account.", activation: "required", restartClass: "service",
    validateOptions: input => parseOptions(input, {}),
    resolveRequires: ({ accounts }) => ({ secrets: [accounts.accounts.secretFile] }),
    plugins: ({ accounts }) => [{ plugin: "accounts", slot: "10-accounts", order: 0, options: { ...accounts.accounts } }],
    policies: ({ accounts }) => [{ action: "provider.use", resource: accounts.accounts.provider, effect: "allow" }],
    agents: ({ accounts }) => ({ worker: { model: `${accounts.accounts.provider}/model` } }),
  }),
  definePack({
    ...anywhere, id: "text-tool", description: "A command.", activation: "optional", restartClass: "reload",
    validateOptions: input => parseOptions(input, {}), requires: { cliShims: ["pdf-text"] },
  }),
  definePack({
    ...anywhere, id: "docs-server", description: "An MCP server.", activation: "optional", restartClass: "reload",
    validateOptions: input => parseOptions(input, { startEnabled: flag }),
    mcp: ({ options }) => [{
      id: "docs", toolPrefix: "docs_", startEnabled: (options as { startEnabled?: boolean }).startEnabled === true,
      definition: { type: "remote", url: "https://docs.example.com/mcp" },
    }],
    instructions: { mcpInventoryLine: "Documentation search." },
  }),
  definePack({
    ...anywhere, id: "patched-tool", description: "Needs a patched dependency.", activation: "optional", restartClass: "service",
    validateOptions: input => parseOptions(input, {}), requires: { patches: true },
  }),
])

export function syntheticSite(overrides: Partial<SyncSite> = {}): SyncSite {
  return {
    baseConfig: {
      settings: { $schema: "https://opencode.ai/config.json", update: "notify" },
      permission: { doom_loop: "allow" },
      agents,
      routedAgents: ["worker"],
      mcpDeniedAgents: ["helper"],
    },
    packs,
    pluginPaths: { accounts: "packages/synthetic-accounts" },
    presets: {
      ids: ["small", "documented"],
      load: id => ({ description: id, platforms: PLATFORMS, surface: "headless", packs: Object.fromEntries((id === "small" ? ["text-tool"] : ["text-tool", "docs-server"]).map(pack => [pack, true as const])) }),
      recommend: ({ surface }) => surface === "headless" ? "small" : fail("Preset", "must be named on a desktop"),
    },
    accounts: {
      validate: input => {
        const { provider, secretFile, verified } = objectFields(input, "accounts", ["provider", "secretFile", "verified"])
        return { provider: text(provider, "accounts.provider"), secretFile: text(secretFile, "accounts.secretFile"), verified: flag(verified, "accounts.verified") }
      },
      synthesize: accounts => ({ accounts }),
      initial: () => ({ provider: "example", secretFile: "secrets/example-key", verified: true }),
      blocked: accounts => (accounts as SyntheticAccounts).verified ? undefined : { reason: "the example login is not verified.", guidance: "Verify the example login." },
      servicePlugins: ["accounts"],
      loadedPluginIDs: name => name === "accounts" ? ["account-engine"] : [],
      expectedModels: options => {
        const accounts = options.get("accounts")
        return isObject(accounts) ? { providers: [String(accounts.provider)], models: [`${String(accounts.provider)}/model`] } : { providers: [], models: [] }
      },
    },
    instructions: { requirePersonalRules: false },
    migrate: raw => {
      if (!isObject(raw.packs) || !Object.hasOwn(raw.packs, RETIRED_PACK)) return { raw: { ...raw }, notes: [], reasons: [], guidance: [], handledPacks: [] }
      if (raw.packs[RETIRED_PACK] !== false) return { raw: { ...raw }, notes: [], reasons: [`Pack ${RETIRED_PACK} is retired but still on.`], guidance: ["Remove it."], handledPacks: [RETIRED_PACK] }
      const { [RETIRED_PACK]: _, ...rest } = raw.packs
      return { raw: { ...raw, packs: rest }, notes: [`Removed ${RETIRED_PACK}.`], reasons: [], guidance: [], handledPacks: [RETIRED_PACK] }
    },
    legacyImport: {
      run: (config, plugins, host) => {
        for (const { name } of plugins) if (name !== "accounts") { host.warnings.push(`${name} was dropped`); host.blockingReasons.push(`${name} was dropped`) }
        return { preset: "small", accounts: { provider: "example", secretFile: "secrets/example-key", verified: true }, packs: {}, binaries: {} }
      },
    },
    parity: {
      removedPlugin: ({ name }) => name === "old-accounts" ? { replacedBy: "accounts", verdicts: [{ outcome: "upgrade", detail: "replaced by accounts" }] } : undefined,
      optionUpgrade: (plugin, key) => plugin === "accounts" && key === "secretFile" ? "the key file moved" : undefined,
      removedProvider: id => id === "example" ? [{ outcome: "upgrade", detail: "defined by the accounts plugin" }] : undefined,
    },
    checklist: () => [{ category: "oauth", title: "Sign in to Example", detail: "Once." }],
    ...overrides,
  }
}
