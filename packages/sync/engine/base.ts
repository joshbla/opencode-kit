export type Permission = "allow" | "ask" | "deny"
export type AgentConfig = {
  readonly disable?: boolean
  readonly description?: string
  readonly mode?: "primary" | "subagent"
  readonly hidden?: boolean
  readonly model?: string
  readonly permission?: Readonly<Record<string, Permission>>
}
export type ProviderPolicy = { readonly action: "provider.use"; readonly resource: string; readonly effect: "allow" | "deny" }

/** Settings every machine of a site shares, before packs add to them. */
export type BaseConfig = {
  readonly settings: Readonly<Record<string, unknown>> & { readonly experimental?: Readonly<Record<string, unknown>> }
  readonly permission: Readonly<Record<string, Permission>>
  readonly agents: Readonly<Record<string, AgentConfig>>
  /** Agents that are disabled unless a pack gives them a model, so they never silently inherit their caller's. */
  readonly routedAgents: readonly string[]
  /** Agents denied every MCP server's tools; their permissions cannot be overridden. */
  readonly mcpDeniedAgents: readonly string[]
}

export const DENY_ALL_PROVIDERS: ProviderPolicy = { action: "provider.use", resource: "*", effect: "deny" }

export const minimalBaseConfig: BaseConfig = {
  settings: { $schema: "https://opencode.ai/config.json" },
  permission: {},
  agents: {},
  routedAgents: [],
  mcpDeniedAgents: [],
}
