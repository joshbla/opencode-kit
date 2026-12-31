// Dual-layout readers for OpenCode configuration objects.
// OpenCode V2 accepts both legacy singular keys (`plugin`, `provider`, `agent`, `permission`, `experimental.policies`)
// and V2 native plural keys (`plugins`, `providers`, `agents`, `permissions`, top-level `policies`).
// These helpers normalize both layouts when reading existing or staged configurations while keeping compiled output unchanged.

import { isDeepStrictEqual } from "node:util"
import type { JsonObject } from "./site.ts"

const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const objectOf = (value: unknown): JsonObject => (isObject(value) ? value : {})
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const isMcpServerDef = (value: unknown): value is JsonObject =>
  isObject(value) && (value.type === "local" || value.type === "remote")

export type ConfiguredPluginEntry = {
  readonly spec: string
  readonly options: unknown
}

export type ConfigLayoutIssue = {
  readonly section: string
  readonly key: string
  readonly detail: string
}

/** Safe, secret-free identifier for a malformed plugin entry at `index`. */
export const invalidPluginId = (index: number): string => `<invalid-plugin[${index}]>`

/**
 * Parses one plugin entry from either legacy `plugin` (string or `[url, options]` tuple)
 * or V2 native `plugins` (string or `{ package, options }` object).
 * Returns `null` when the entry lacks a non-empty string specifier/package or carries non-object options.
 */
export function parsePluginEntry(entry: unknown): ConfiguredPluginEntry | null {
  if (typeof entry === "string") {
    return entry.trim() === "" ? null : { spec: entry, options: undefined }
  }
  if (Array.isArray(entry)) {
    if (entry.length === 0 || entry.length > 2) return null
    const [target, options] = entry
    if (typeof target !== "string" || target.trim() === "") return null
    if (options !== undefined && !isObject(options)) return null
    return { spec: target, options }
  }
  if (isObject(entry)) {
    if (typeof entry.package !== "string" || entry.package.trim() === "") return null
    if (entry.options !== undefined && !isObject(entry.options)) return null
    return { spec: entry.package, options: entry.options }
  }
  return null
}

/** Returns the raw entries from both `config.plugin` and `config.plugins`, preserving order. */
export function rawPluginEntries(config: unknown): readonly unknown[] {
  if (!isObject(config)) return []
  return [...listOf(config.plugin), ...listOf(config.plugins)]
}

/** Extracts valid plugin entries from both `config.plugin` and `config.plugins`. */
export function readPluginEntries(config: unknown): readonly ConfiguredPluginEntry[] {
  return rawPluginEntries(config).flatMap((entry) => {
    const parsed = parsePluginEntry(entry)
    return parsed === null ? [] : [parsed]
  })
}

/** Merges legacy `provider` and V2 native `providers` maps (`providers` takes precedence on key collision). */
export function readProviders(config: unknown): JsonObject {
  if (!isObject(config)) return {}
  return { ...objectOf(config.provider), ...objectOf(config.providers) }
}

/**
 * Merges legacy `agent` and V2 native `agents` maps.
 * When the same agent appears in both, merges fields with `agents` taking precedence while retaining
 * both `permission` and `permissions` so callers can evaluate the combined rules.
 */
export function readAgents(config: unknown): Readonly<Record<string, JsonObject>> {
  if (!isObject(config)) return {}
  const legacy = objectOf(config.agent)
  const native = objectOf(config.agents)
  const names = new Set([...Object.keys(legacy), ...Object.keys(native)])
  const out: Record<string, JsonObject> = {}
  for (const name of names) {
    const hasLegacy = Object.hasOwn(legacy, name)
    const hasNative = Object.hasOwn(native, name)
    if (hasLegacy && hasNative) {
      out[name] = { ...objectOf(legacy[name]), ...objectOf(native[name]) }
    } else if (hasNative) {
      out[name] = objectOf(native[name])
    } else {
      out[name] = objectOf(legacy[name])
    }
  }
  return out
}

/** Reads an agent's disabled flag from V2 `disabled` (preferred when present) or legacy `disable`. */
export function isAgentDisabled(agent: unknown): boolean {
  if (!isObject(agent)) return false
  if (agent.disabled !== undefined) return agent.disabled === true
  return agent.disable === true
}

/** Extracts policies from both legacy `experimental.policies` and V2 native top-level `policies`. */
export function readPolicies(config: unknown): readonly unknown[] {
  if (!isObject(config)) return []
  return [...listOf(objectOf(config.experimental).policies), ...listOf(config.policies)]
}

/**
 * Checks top-level and nested section containers for invalid types and singular/plural conflicts
 * so malformed or ambiguous sections are explicitly reported before dual-layout normalization.
 * Never quotes raw values (which may contain secrets).
 */
export function validateConfigSections(config: unknown, label: string): readonly ConfigLayoutIssue[] {
  if (!isObject(config)) {
    return [{ section: "settings", key: "(root)", detail: `${label} config is not an object` }]
  }
  const issues: ConfigLayoutIssue[] = []

  const checkArrayPair = (section: string, singular: string, plural: string): void => {
    const sVal = config[singular]
    const pVal = config[plural]
    if (sVal !== undefined && !Array.isArray(sVal)) {
      issues.push({ section, key: singular, detail: `${label} ${singular} is not a list` })
    }
    if (pVal !== undefined && !Array.isArray(pVal)) {
      issues.push({ section, key: plural, detail: `${label} ${plural} is not a list` })
    }
    if (Array.isArray(sVal) && Array.isArray(pVal)) {
      issues.push({ section, key: plural, detail: `${label} config sets both ${singular} and ${plural}` })
    }
  }

  const checkObjectPair = (section: string, singular: string, plural: string): void => {
    const sVal = config[singular]
    const pVal = config[plural]
    if (sVal !== undefined && !isObject(sVal)) {
      issues.push({ section, key: singular, detail: `${label} ${singular} is not an object` })
    }
    if (pVal !== undefined && !isObject(pVal)) {
      issues.push({ section, key: plural, detail: `${label} ${plural} is not an object` })
    }
    if (isObject(sVal) && isObject(pVal)) {
      issues.push({ section, key: plural, detail: `${label} config sets both ${singular} and ${plural}` })
    }
  }

  checkArrayPair("plugin", "plugin", "plugins")
  checkObjectPair("provider", "provider", "providers")
  checkObjectPair("agent", "agent", "agents")

  // Validate individual agent definitions and disable/disabled flags.
  const inspectAgents = (agentsMap: unknown): void => {
    if (!isObject(agentsMap)) return
    for (const [name, entry] of Object.entries(agentsMap)) {
      if (!isObject(entry)) {
        issues.push({ section: "agent", key: name, detail: `${label} agent definition is not an object` })
        continue
      }
      if (entry.disable !== undefined && typeof entry.disable !== "boolean") {
        issues.push({ section: "agent", key: `${name}.disable`, detail: `${label} disable is not a boolean` })
      }
      if (entry.disabled !== undefined && typeof entry.disabled !== "boolean") {
        issues.push({ section: "agent", key: `${name}.disabled`, detail: `${label} disabled is not a boolean` })
      }
      if (typeof entry.disable === "boolean" && typeof entry.disabled === "boolean" && entry.disable !== entry.disabled) {
        issues.push({ section: "agent", key: `${name}.disabled`, detail: `${label} agent sets conflicting disable and disabled` })
      }
    }
  }
  inspectAgents(config.agent)
  inspectAgents(config.agents)

  // Validate experimental, experimental.policies, and top-level policies.
  if (config.experimental !== undefined && !isObject(config.experimental)) {
    issues.push({ section: "settings", key: "experimental", detail: `${label} experimental is not an object` })
  }
  const expPolicies = isObject(config.experimental) ? config.experimental.policies : undefined
  const topPolicies = config.policies
  if (expPolicies !== undefined && !Array.isArray(expPolicies)) {
    issues.push({ section: "experimental.policies", key: "experimental.policies", detail: `${label} experimental.policies is not a list` })
  }
  if (topPolicies !== undefined && !Array.isArray(topPolicies)) {
    issues.push({ section: "experimental.policies", key: "policies", detail: `${label} policies is not a list` })
  }
  if (Array.isArray(expPolicies) && Array.isArray(topPolicies)) {
    issues.push({ section: "experimental.policies", key: "policies", detail: `${label} config sets both experimental.policies and policies` })
  }

  // Validate mcp, mcp.servers, and server entry shapes.
  if (config.mcp !== undefined && !isObject(config.mcp)) {
    issues.push({ section: "mcp", key: "mcp", detail: `${label} mcp is not an object` })
  } else if (isObject(config.mcp)) {
    const { servers, ...direct } = config.mcp
    if (servers !== undefined && !isObject(servers)) {
      issues.push({ section: "mcp", key: "servers", detail: `${label} mcp.servers is not an object` })
    }
    const directServerEntries = Object.entries(direct).filter(([id, val]) => !(id === "timeout" && !isMcpServerDef(val)))
    if (isObject(servers)) {
      const serverIds = new Set(Object.keys(servers))
      for (const [id] of directServerEntries) {
        if (serverIds.has(id)) {
          issues.push({ section: "mcp", key: id, detail: `${label} config defines mcp server ${id} in both mcp.servers and mcp` })
        }
      }
    }
    const inspectServer = (id: string, value: unknown): void => {
      if (!isObject(value)) {
        issues.push({ section: "mcp", key: id, detail: `${label} mcp server definition is not an object` })
        return
      }
      if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
        issues.push({ section: "mcp", key: id, detail: `${label} mcp server enabled flag is not a boolean` })
      }
      if (value.disabled !== undefined && typeof value.disabled !== "boolean") {
        issues.push({ section: "mcp", key: id, detail: `${label} mcp server disabled flag is not a boolean` })
      }
      if (typeof value.enabled === "boolean" && typeof value.disabled === "boolean" && value.enabled === value.disabled) {
        issues.push({ section: "mcp", key: id, detail: `${label} mcp server sets conflicting enabled and disabled` })
      }
    }
    if (isObject(servers)) {
      for (const [id, value] of Object.entries(servers)) inspectServer(id, value)
    }
    for (const [id, value] of directServerEntries) inspectServer(id, value)
  }

  // Validate conflicting update / autoupdate when both are present.
  if (config.update !== undefined && config.autoupdate !== undefined && !isDeepStrictEqual(config.update, config.autoupdate)) {
    issues.push({ section: "settings", key: "update", detail: `${label} config sets conflicting update and autoupdate` })
  }

  return issues
}

/** V1 permission action names renamed in OpenCode V2. */
const PERMISSION_ACTION_ALIASES: Readonly<Record<string, string>> = {
  task: "subagent",
  bash: "shell",
}

/** Maps renamed V1 permission action names (`task`, `bash`) to their canonical V2 action names (`subagent`, `shell`). */
export function canonicalPermissionAction(action: string): string {
  return Object.hasOwn(PERMISSION_ACTION_ALIASES, action) ? PERMISSION_ACTION_ALIASES[action] : action
}

/** Returns all equivalent action names (canonical V2 and legacy V1 alias) for `action`. */
export function permissionActionAliases(action: string): readonly string[] {
  const canonical = canonicalPermissionAction(action)
  if (canonical === "subagent") return ["subagent", "task"]
  if (canonical === "shell") return ["shell", "bash"]
  return [canonical]
}

const HAS_WILDCARD = /[*?]/
const HAS_EXTENDED_GLOB = /[\[{]/

/** Returns true when `pattern` contains wildcard or glob metacharacters (`*`, `?`, `[`, `{`). */
export function isWildcardPattern(pattern: string): boolean {
  return HAS_WILDCARD.test(pattern) || HAS_EXTENDED_GLOB.test(pattern)
}

/**
 * Conservatively checks whether two action patterns are provably disjoint.
 * Supports exact names and simple trailing-star prefixes (e.g. `supabase_*`, `automation_*`);
 * any other wildcard shape (`*`, `?`, `[`, `{`, mid-string `*`, or trailing space before `*`) is treated as overlapping.
 */
function singleActionPairDisjoint(a: string, b: string): boolean {
  if (a === b) return false
  if (HAS_EXTENDED_GLOB.test(a) || HAS_EXTENDED_GLOB.test(b) || a.includes("?") || b.includes("?")) return false
  const parse = (value: string): { readonly prefix: string; readonly star: boolean } | null => {
    const idx = value.indexOf("*")
    if (idx === -1) return { prefix: value, star: false }
    if (idx !== value.length - 1 || idx === 0 || value.endsWith(" *")) return null
    return { prefix: value.slice(0, -1), star: true }
  }
  const pa = parse(a)
  const pb = parse(b)
  if (pa === null || pb === null) return false
  if (!pa.star && !pb.star) return pa.prefix !== pb.prefix
  if (pa.star && !pb.star) return !pb.prefix.startsWith(pa.prefix)
  if (!pa.star && pb.star) return !pa.prefix.startsWith(pb.prefix)
  return !pa.prefix.startsWith(pb.prefix) && !pb.prefix.startsWith(pa.prefix)
}

/** Returns true only when two action patterns (including V1/V2 aliases) are provably disjoint. */
export function areActionPatternsDisjoint(a: string, b: string): boolean {
  for (const aa of permissionActionAliases(a)) {
    for (const bb of permissionActionAliases(b)) {
      if (!singleActionPairDisjoint(aa, bb)) return false
    }
  }
  return true
}

/**
 * Verifies that ordered permission rules (evaluated last-match-wins) effectively deny every action
 * matching `denyAction` (for example `docs_*`) across all resources:
 * 1. At least one rule explicitly matches `denyAction` with `resource === "*"` and `effect === "deny"`.
 * 2. No subsequent rule after the last such blanket deny can overlap `denyAction` with `effect !== "deny"`.
 */
export function isActionPatternDenied(rules: readonly PermissionRule[], denyAction: string): boolean {
  const canonicalDeny = canonicalPermissionAction(denyAction)
  let lastDenyIndex = -1
  for (let index = 0; index < rules.length; index++) {
    const rule = rules[index]!
    if (
      (rule.action === canonicalDeny || rule.rawAction === denyAction) &&
      rule.resource === "*" &&
      rule.effect === "deny"
    ) {
      lastDenyIndex = index
    }
  }
  if (lastDenyIndex === -1) return false
  for (let index = lastDenyIndex + 1; index < rules.length; index++) {
    const rule = rules[index]!
    if (rule.effect === "deny") continue
    if (
      !areActionPatternsDisjoint(canonicalDeny, rule.action) ||
      !areActionPatternsDisjoint(denyAction, rule.rawAction)
    ) {
      return false
    }
  }
  return true
}

export type PermissionRule = {
  /** Canonical V2 action name used for equivalence (`task` -> `subagent`, `bash` -> `shell`). */
  readonly action: string
  /** Original action name as written in the source config (used for stable report keys). */
  readonly rawAction: string
  readonly resource: string
  readonly effect: string
}

export type InvalidPermissionEntry = {
  readonly key: string
  readonly rawAction?: string
  readonly canonicalAction?: string
  readonly detail: string
}

export type NormalizedPermissions = {
  readonly rules: readonly PermissionRule[]
  readonly invalid: readonly InvalidPermissionEntry[]
}

/**
 * Returns true when `rules` can safely be compared as an unordered map of `canonicalAction -> effect`:
 * every rule targets `resource: "*"`, canonical actions are unique, and all action patterns are provably disjoint.
 */
export function isFlatDisjointStarPermissions(rules: readonly PermissionRule[]): boolean {
  const seen = new Set<string>()
  for (const rule of rules) {
    if (rule.resource !== "*") return false
    if (seen.has(rule.action)) return false
    for (const existing of seen) {
      if (!areActionPatternsDisjoint(existing, rule.action)) return false
    }
    seen.add(rule.action)
  }
  return true
}

/**
 * Extracts ordered permission rules from legacy `permission` objects
 * and V2 native `permissions` arrays while explicitly reporting malformed containers,
 * malformed entries, and singular/plural conflicts.
 */
export function readPermissionRules(container: unknown, label = "config"): NormalizedPermissions {
  if (!isObject(container)) return { rules: [], invalid: [] }
  const rules: PermissionRule[] = []
  const invalid: InvalidPermissionEntry[] = []

  const hasSingular = container.permission !== undefined
  const hasPlural = container.permissions !== undefined
  if (hasSingular && !isObject(container.permission)) {
    invalid.push({ key: "(invalid permission)", detail: `${label} permission is not an object` })
  }
  if (hasPlural && !Array.isArray(container.permissions)) {
    invalid.push({ key: "(invalid permissions)", detail: `${label} permissions is not a list` })
  }
  if (isObject(container.permission) && Array.isArray(container.permissions)) {
    invalid.push({ key: "permissions", detail: `${label} sets both permission and permissions` })
  }

  if (isObject(container.permission)) {
    for (const [rawAction, value] of Object.entries(container.permission)) {
      const action = canonicalPermissionAction(rawAction)
      if (typeof value === "string") {
        rules.push({ action, rawAction, resource: "*", effect: value })
      } else if (isObject(value)) {
        const entries = Object.entries(value)
        if (entries.length === 0) {
          invalid.push({
            key: rawAction,
            rawAction,
            canonicalAction: action,
            detail: `${label} permission rule map is empty`,
          })
        } else {
          for (const [resource, effect] of entries) {
            if (typeof effect === "string") {
              rules.push({ action, rawAction, resource, effect })
            } else {
              invalid.push({
                key: rawAction,
                rawAction,
                canonicalAction: action,
                detail: `${label} permission rule has a non-text effect`,
              })
            }
          }
        }
      } else {
        invalid.push({
          key: rawAction,
          rawAction,
          canonicalAction: action,
          detail: `${label} permission value is malformed`,
        })
      }
    }
  }

  if (Array.isArray(container.permissions)) {
    for (let index = 0; index < container.permissions.length; index++) {
      const entry = container.permissions[index]
      if (
        isObject(entry) &&
        typeof entry.action === "string" &&
        typeof entry.resource === "string" &&
        typeof entry.effect === "string"
      ) {
        rules.push({
          action: canonicalPermissionAction(entry.action),
          rawAction: entry.action,
          resource: entry.resource,
          effect: entry.effect,
        })
      } else {
        invalid.push({
          key: `(invalid permissions[${index}])`,
          detail: `${label} permissions[${index}] is malformed`,
        })
      }
    }
  }

  return { rules, invalid }
}

/**
 * Normalizes V2 explicit model selection objects (`{ providerID, model, variant? }`)
 * to the short `"providerID/model"` / `"providerID/model#variant"` string form.
 */
export function normalizeModelSelection(value: unknown): unknown {
  if (!isObject(value)) return value
  const keys = Object.keys(value)
  if (!keys.every((key) => key === "providerID" || key === "model" || key === "variant")) return value
  if (typeof value.providerID !== "string" || typeof value.model !== "string") return value
  if (value.variant !== undefined && typeof value.variant !== "string") return value
  return value.variant === undefined
    ? `${value.providerID}/${value.model}`
    : `${value.providerID}/${value.model}#${value.variant}`
}
