import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { extendPluginPaths, type PluginPathMap } from "@opencode-kit/core/plugin-paths"
import {
  areActionPatternsDisjoint,
  invalidPluginId,
  isAgentDisabled,
  isFlatDisjointStarPermissions,
  isWildcardPattern,
  normalizeModelSelection,
  parsePluginEntry,
  rawPluginEntries,
  readAgents,
  readPermissionRules,
  readPluginEntries,
  readPolicies,
  readProviders,
  validateConfigSections,
  type NormalizedPermissions,
  type PermissionRule,
} from "./config-layout.ts"
import {
  parseSitePluginLocation,
  resolveSitePluginPaths,
  type JsonObject as Json,
  type ParityOutcome as Outcome,
  type ParityPlugin as Plugin,
  type ParitySame as Same,
  type SiteParity,
  type SyncSite,
} from "./site.ts"

export type ParityItem = { readonly section: string; readonly key: string; readonly detail: string }
export type ParityReport = {
  /** No discrepancies: everything the existing configuration does, the compiled one does too. */
  readonly parityOk: boolean
  readonly exactMatches: readonly ParityItem[]
  readonly intentionalUpgrades: readonly ParityItem[]
  readonly discrepancies: readonly ParityItem[]
  readonly summary: string
}

type Note = (outcome: Outcome, section: string, key: string, detail: string) => void

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value)
const objectOf = (value: unknown): Json => isObject(value) ? value : {}
const listOf = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
const unionKeys = (a: Json, b: Json) => [...new Set([...Object.keys(a), ...Object.keys(b)])]
const baseName = (path: string) => path.split(/[\\/]/).at(-1)!.replace(/\.(?:exe|cmd|bat|com)$/i, "")
const isWindowsDrivePath = (value: string) => /^[A-Za-z]:[\\/]/.test(value)
const isWindowsUncPath = (value: string) => /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(value)
const isWindowsAbsolutePath = (value: string) => isWindowsDrivePath(value) || isWindowsUncPath(value)
const isAbsolutePath = (value: string) => value.startsWith("/") || isWindowsAbsolutePath(value)

/** Shows only harmless scalars, since a configuration can hold a key written out in full. */
function show(value: unknown): string {
  if (value === undefined) return "nothing"
  if (value === null || typeof value === "boolean" || typeof value === "number") return String(value)
  return typeof value === "string" ? "text (not shown)" : Array.isArray(value) ? "a list (not shown)" : "an object (not shown)"
}

// ---- Plugins ----

/** Locations plugins otherwise work out for themselves, which the compiler writes out. */
const LOCATION_OPTIONS = new Set(["stateFile", "stateDir", "outputDir", "transcripts", "log", "globalHome"])

const filePath = (url: string) => {
  try { return fileURLToPath(url, { windows: /^file:\/\/\/[A-Za-z]:/i.test(url) }).replaceAll("\\", "/") } catch { return undefined }
}

type ParsedPlugin = Plugin & { readonly malformed?: boolean }

function pluginsOf(config: Json, pluginPaths: PluginPathMap, fallbackPluginPaths?: PluginPathMap): ParsedPlugin[] {
  return rawPluginEntries(config).map((entry, index) => {
    const parsedEntry = parsePluginEntry(entry)
    if (parsedEntry === null) {
      return { name: invalidPluginId(index), options: {}, malformed: true }
    }
    const { spec: source, options } = parsedEntry
    const parsed = parseSitePluginLocation(source, pluginPaths, fallbackPluginPaths)
    if (parsed !== null) {
      return { name: parsed.pluginId, options: objectOf(options) }
    }
    if (source.startsWith("file:")) {
      const path = filePath(source)
      if (path === undefined) {
        return { name: invalidPluginId(index), options: {}, malformed: true }
      }
      return { name: path.replace(/\/+$/, "").split("/").at(-1)!, options: objectOf(options) }
    }
    return { name: source, options: objectOf(options) }
  })
}

/** Checkouts the configuration loads plugins from (supports legacy `plugins/v2/*`, workspace `packages/*`, and split `.toolkit/packages/*` layouts). */
function checkoutsOf(config: Json, pluginPaths: PluginPathMap, fallbackPluginPaths?: PluginPathMap): string[] {
  const roots = readPluginEntries(config).flatMap(({ spec }) => {
    const parsed = parseSitePluginLocation(spec, pluginPaths, fallbackPluginPaths)
    if (parsed !== null && parsed.checkoutDir !== "") {
      return [parsed.checkoutDir.replaceAll("\\", "/").replace(/\/+$/, "")]
    }
    return []
  })
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    const key = process.platform === "win32" || isWindowsAbsolutePath(root) ? root.toLowerCase() : root
    if (!seen.has(key)) {
      seen.add(key)
      deduped.push(root)
    }
  }
  return deduped.sort((a, b) => b.length - a.length)
}

function normalizer(
  config: Json,
  checkoutPaths: boolean,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): (value: unknown) => unknown {
  const roots = checkoutPaths ? checkoutsOf(config, pluginPaths, fallbackPluginPaths) : []
  const text = (value: string): string => {
    // `~` and the written-out home directory name the same secret.
    const result = value.replace(/\{file:([^}]*)\}/g, (_, path: string) => {
      const inside = /(?:^|\/)opencode\/(secrets\/.+)$/.exec(path.replaceAll("\\", "/"))
      return `{file:${inside === null ? path : `<config>/${inside[1]}`}}`
    })
    const forward = result.replaceAll("\\", "/")
    if (checkoutPaths && isAbsolutePath(result) && baseName(result) === "node") return "<node>"
    for (const root of roots) {
      const caseInsensitive = process.platform === "win32" || isWindowsAbsolutePath(root)
      const haystack = caseInsensitive ? forward.toLowerCase() : forward
      const needle = caseInsensitive ? root.toLowerCase() : root
      const at = haystack.indexOf(needle)
      const next = forward[at + root.length]
      if (at !== -1 && (next === undefined || next === "/")) return `${forward.slice(0, at)}<checkout>${forward.slice(at + root.length)}`
    }
    return isWindowsAbsolutePath(result) ? forward : result
  }
  const visit = (value: unknown): unknown => typeof value === "string" ? text(value)
    : Array.isArray(value) ? value.map(visit)
      : isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)])) : value
  return visit
}

const sameSet = (a: unknown, b: unknown) => Array.isArray(a) && Array.isArray(b) && isDeepStrictEqual(new Set(a), new Set(b))

const defaultLocationUpgrade = (key: string, before: Json) =>
  before[key] === undefined && LOCATION_OPTIONS.has(key) ? `the default ${key} is now explicit` : undefined

function comparePlugins(
  existing: Json,
  compiled: Json,
  site: SiteParity,
  same: Same,
  note: Note,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): void {
  const rawBefore = pluginsOf(existing, pluginPaths, fallbackPluginPaths)
  const rawAfter = pluginsOf(compiled, pluginPaths, fallbackPluginPaths)
  for (const plugin of rawBefore) {
    if (plugin.malformed === true) note("discrepancy", "plugin", plugin.name, "existing plugin entry is malformed")
  }
  for (const plugin of rawAfter) {
    if (plugin.malformed === true) note("discrepancy", "plugin", plugin.name, "compiled plugin entry is malformed")
  }
  const before = rawBefore.filter(plugin => plugin.malformed !== true)
  const after = rawAfter.filter(plugin => plugin.malformed !== true)
  const find = (name: string) => after.find(item => item.name === name)
  const replacements = new Set<string>()
  for (const plugin of before) {
    const { name, options } = plugin
    const current = find(name)
    const known = current === undefined ? site.removedPlugin?.(plugin, after, same) : undefined
    if (known !== undefined) {
      if (known.replacedBy !== undefined) replacements.add(known.replacedBy)
      for (const { outcome, detail } of known.verdicts) note(outcome, "plugin", name, detail)
      continue
    }
    if (current === undefined) { note("discrepancy", "plugin", name, "removed"); continue }
    let changed = false
    for (const key of unionKeys(options, current.options)) {
      const [old, now] = [options[key], current.options[key]]
      if (same(old, now) || (/agents$/i.test(key) && sameSet(old, now))) continue
      changed = true
      const upgrade = site.optionUpgrade?.(name, key, options, current.options) ?? defaultLocationUpgrade(key, options)
      if (upgrade !== undefined) note("upgrade", "plugin", `${name}.${key}`, upgrade)
      else note("discrepancy", "plugin", `${name}.${key}`, `was ${show(old)}, now ${show(now)}`)
    }
    if (!changed) note("exact", "plugin", name, "same options")
  }
  for (const { name } of after) {
    if (!replacements.has(name) && !before.some(item => item.name === name)) note("discrepancy", "plugin", name, "added; the existing configuration does not load it")
  }
  if (before.some(item => item.name === "instruction-dedup") && find("instruction-dedup") !== undefined && after[0].name !== "instruction-dedup" && before[0].name === "instruction-dedup") {
    note("discrepancy", "plugin", "order", "instruction-dedup no longer loads first")
  }
  const shared = (list: readonly Plugin[], other: readonly Plugin[]) => list.map(item => item.name).filter(name => other.some(item => item.name === name))
  if (!isDeepStrictEqual(shared(before, after), shared(after, before))) note("upgrade", "plugin", "order", "plugins load in the compiler's fixed order")
}

// ---- Providers and policies ----

function compareProviders(
  existing: Json,
  compiled: Json,
  site: SiteParity,
  same: Same,
  note: Note,
  pluginPaths: PluginPathMap,
  fallbackPluginPaths?: PluginPathMap,
): void {
  const before = readProviders(existing)
  const after = readProviders(compiled)
  const plugins = pluginsOf(compiled, pluginPaths, fallbackPluginPaths).filter(plugin => plugin.malformed !== true)
  for (const [id, value] of Object.entries(before)) {
    if (Object.hasOwn(after, id)) {
      if (same(value, after[id])) note("exact", "provider", id, "same definition")
      else note("discrepancy", "provider", id, "defined differently")
      continue
    }
    const known = site.removedProvider?.(id, value, plugins, same)
    if (known === undefined) note("discrepancy", "provider", id, "removed")
    else for (const { outcome, detail } of known) note(outcome, "provider", id, detail)
  }
  for (const id of Object.keys(after)) if (!Object.hasOwn(before, id)) note("discrepancy", "provider", id, "added")
}

type Policy = { readonly action?: unknown; readonly resource?: unknown; readonly effect?: unknown }
const providerPolicies = (config: Json) => readPolicies(config).filter(isObject).filter(item => item.action === "provider.use") as readonly Policy[]
const deniesFirst = (policies: readonly Policy[]) => policies[0]?.resource === "*" && policies[0].effect === "deny"
/** A well-formed `provider.use` policy with valid string resource and allow/deny effect. */
const isWellFormedProviderPolicy = (policy: Policy): boolean => {
  const keys = Object.keys(policy)
  if (!keys.every(key => key === "action" || key === "resource" || key === "effect")) return false
  if (policy.action !== "provider.use") return false
  if (typeof policy.resource !== "string" || policy.resource.length === 0) return false
  return policy.effect === "allow" || policy.effect === "deny"
}
/** A standard `provider.use` policy that the literal/deny-star evaluator can prove equivalent. */
const isStandardProviderPolicy = (policy: Policy): boolean => {
  if (!isWellFormedProviderPolicy(policy)) return false
  const resource = policy.resource as string
  if (resource === "*") return policy.effect === "deny"
  return !isWildcardPattern(resource)
}
/** The last policy naming a provider applies (valid only for standard literal/deny-star policies). */
const allowedIDs = (policies: readonly Policy[]) => [...new Set(policies.map(item => String(item.resource)))]
  .filter(id => id !== "*" && policies.findLast(item => item.resource === id || item.resource === "*")?.effect === "allow")

function comparePolicies(existing: Json, compiled: Json, note: Note): void {
  const section = "experimental.policies"
  const rawBefore = readPolicies(existing)
  const rawAfter = readPolicies(compiled)
  for (let index = 0; index < rawBefore.length; index++) {
    if (!isObject(rawBefore[index])) note("discrepancy", section, `(invalid policies[${index}])`, "existing policy entry is not an object")
  }
  for (let index = 0; index < rawAfter.length; index++) {
    if (!isObject(rawAfter[index])) note("discrepancy", section, `(invalid policies[${index}])`, "compiled policy entry is not an object")
  }
  const [before, after] = [providerPolicies(existing), providerPolicies(compiled)]
  if (!deniesFirst(after)) note("discrepancy", section, "*", "the compiled policies do not deny every provider first")
  else if (deniesFirst(before)) note("exact", section, "*", "every provider is denied first")
  else note("upgrade", section, "*", "providers are now denied unless allowed")

  const allStandard = before.every(isStandardProviderPolicy) && after.every(isStandardProviderPolicy)
  if (!allStandard) {
    const allWellFormed = before.every(isWellFormedProviderPolicy) && after.every(isWellFormedProviderPolicy)
    if (allWellFormed && isDeepStrictEqual(before, after)) {
      note("exact", section, "provider.use", "same provider policies")
    } else {
      note("discrepancy", section, "provider.use", "provider policies contain wildcard or non-standard rules that differ")
    }
  } else {
    const [was, now] = [allowedIDs(before), allowedIDs(after)]
    for (const id of was) note(now.includes(id) ? "exact" : "discrepancy", section, id, now.includes(id) ? "allowed" : "no longer allowed")
    if (deniesFirst(before)) for (const id of now) if (!was.includes(id)) note("discrepancy", section, id, "newly allowed")
  }

  const others = (list: readonly unknown[]) => list.filter(item => isObject(item) && item.action !== "provider.use")
  const hasWildcardAction = (list: readonly unknown[]) =>
    list.some(item => isObject(item) && typeof item.action === "string" && item.action !== "provider.use" && isWildcardPattern(item.action))
  if (!isDeepStrictEqual(others(rawBefore), others(rawAfter))) {
    note("discrepancy", section, "other", "policies other than provider.use differ")
  } else if ((hasWildcardAction(rawBefore) || hasWildcardAction(rawAfter)) && !isDeepStrictEqual(rawBefore, rawAfter)) {
    note("discrepancy", section, "other", "policies with wildcard actions differ in order")
  }
}

// ---- Permissions and agents ----

const canonicalRuleTuple = (rule: PermissionRule) => [rule.action, rule.resource, rule.effect] as const

function comparePermissions(before: NormalizedPermissions, after: NormalizedPermissions, section: string, prefix: string, note: Note): void {
  const invalidActions = new Set<string>()
  for (const entry of before.invalid) {
    if (entry.canonicalAction !== undefined) invalidActions.add(entry.canonicalAction)
    note("discrepancy", section, `${prefix}${entry.key}`, entry.detail)
  }
  for (const entry of after.invalid) {
    if (entry.canonicalAction !== undefined) invalidActions.add(entry.canonicalAction)
    note("discrepancy", section, `${prefix}${entry.key}`, entry.detail)
  }

  const beforeRules = before.rules
  const afterRules = after.rules
  const allowsNewlyDeniedUpgrade = section === "permission" || prefix === "light.permission."

  // Prefer the compiled config's action name (e.g. `task`, `bash`), falling back to the existing action name.
  const displayAction = (canonical: string): string =>
    afterRules.find(rule => rule.action === canonical)?.rawAction
    ?? beforeRules.find(rule => rule.action === canonical)?.rawAction
    ?? canonical

  // Simple case: both sides are flat, pairwise-disjoint `resource: "*"` maps (order cannot affect evaluation).
  if (isFlatDisjointStarPermissions(beforeRules) && isFlatDisjointStarPermissions(afterRules)) {
    const beforeMap = new Map(beforeRules.map(rule => [rule.action, rule]))
    const afterMap = new Map(afterRules.map(rule => [rule.action, rule]))
    const allActions = [...new Set([...beforeMap.keys(), ...afterMap.keys()])]
    const allPairwiseDisjoint = allActions.every((a, i) =>
      allActions.slice(i + 1).every(b => areActionPatternsDisjoint(a, b)),
    )
    if (allPairwiseDisjoint) {
      for (const action of allActions) {
        if (invalidActions.has(action)) continue
        const old = beforeMap.get(action)?.effect
        const now = afterMap.get(action)?.effect
        const at = `${prefix}${displayAction(action)}`
        if (old === now) note("exact", section, at, "same permission")
        else if (allowsNewlyDeniedUpgrade && old === undefined && now === "deny") note("upgrade", section, at, "newly denied")
        else if (now === undefined) note("discrepancy", section, at, `no longer ${old}`)
        else note("discrepancy", section, at, `was ${old ?? "not set"}, now ${now}`)
      }
      return
    }
  }

  // Conservative ordered comparison whenever non-`*` resources, duplicate actions, or overlapping wildcards appear.
  const beforeTuples = beforeRules.map(canonicalRuleTuple)
  const afterTuples = afterRules.map(canonicalRuleTuple)
  const allActions = [...new Set([...beforeRules.map(r => r.action), ...afterRules.map(r => r.action)])]
  const reportKey = allActions.length === 1 ? `${prefix}${displayAction(allActions[0])}` : `${prefix}(rules)`

  if (isDeepStrictEqual(beforeTuples, afterTuples)) {
    for (const action of allActions) {
      if (!invalidActions.has(action)) note("exact", section, `${prefix}${displayAction(action)}`, "same permission")
    }
    return
  }

  // Allow trailing newly-denied `resource: "*"` rules added at the end of `permission` or `light.permission.`.
  if (allowsNewlyDeniedUpgrade && afterRules.length > beforeRules.length) {
    const beforeActions = new Set(beforeRules.map(rule => rule.action))
    const head = afterRules.slice(0, beforeRules.length)
    const tail = afterRules.slice(beforeRules.length)
    if (
      isDeepStrictEqual(beforeTuples, head.map(canonicalRuleTuple)) &&
      tail.every(rule => rule.resource === "*" && rule.effect === "deny" && !beforeActions.has(rule.action))
    ) {
      for (const action of beforeActions) {
        if (!invalidActions.has(action)) note("exact", section, `${prefix}${displayAction(action)}`, "same permission")
      }
      for (const rule of tail) {
        if (!invalidActions.has(rule.action)) note("upgrade", section, `${prefix}${rule.rawAction}`, "newly denied")
      }
      return
    }
  }

  note("discrepancy", section, reportKey, "permission rules differ")
}

function malformedAgentNames(config: Json): Set<string> {
  const names = new Set<string>()
  for (const map of [config.agent, config.agents]) {
    if (!isObject(map)) continue
    for (const [name, value] of Object.entries(map)) {
      if (!isObject(value)) names.add(name)
    }
  }
  return names
}

function compareAgents(existing: Json, compiled: Json, same: Same, note: Note): void {
  const [before, after] = [readAgents(existing), readAgents(compiled)]
  const malformedBefore = malformedAgentNames(existing)
  const malformedAfter = malformedAgentNames(compiled)
  for (const name of unionKeys(before, after)) {
    if (malformedBefore.has(name) || malformedAfter.has(name)) continue
    if (!Object.hasOwn(after, name)) { note("discrepancy", "agent", name, "removed"); continue }
    const [old, now] = [objectOf(before[name]), objectOf(after[name])]
    const nowDisabled = isAgentDisabled(now)
    if (!Object.hasOwn(before, name)) {
      const nowPerms = readPermissionRules(now, "compiled")
      for (const entry of nowPerms.invalid) note("discrepancy", "agent", `${name}.permission.${entry.key}`, entry.detail)
      if (nowPerms.invalid.length === 0) {
        note(nowDisabled ? "upgrade" : "discrepancy", "agent", name, nowDisabled ? "now turned off explicitly" : "added")
      }
      continue
    }
    if (isAgentDisabled(old) !== nowDisabled) { note("discrepancy", "agent", name, nowDisabled ? "now turned off" : "no longer turned off"); continue }
    if (nowDisabled) {
      const oldPerms = readPermissionRules(old, "existing")
      const nowPerms = readPermissionRules(now, "compiled")
      for (const entry of oldPerms.invalid) note("discrepancy", "agent", `${name}.permission.${entry.key}`, entry.detail)
      for (const entry of nowPerms.invalid) note("discrepancy", "agent", `${name}.permission.${entry.key}`, entry.detail)
      if (oldPerms.invalid.length === 0 && nowPerms.invalid.length === 0) note("exact", "agent", name, "turned off")
      continue
    }
    for (const key of unionKeys(old, now)) {
      if (key === "permission" || key === "permissions" || key === "disable" || key === "disabled") continue
      const [oldValue, nowValue] = key === "model" ? [normalizeModelSelection(old[key]), normalizeModelSelection(now[key])] : [old[key], now[key]]
      if (same(oldValue, nowValue)) note("exact", "agent", `${name}.${key}`, "same value")
      else if (key === "description" && now[key] !== undefined) note("upgrade", "agent", `${name}.description`, "uses the shared wording")
      else if (key === "hidden" && old.hidden === undefined && now.hidden === false) note("upgrade", "agent", `${name}.hidden`, "the default is now explicit")
      else note("discrepancy", "agent", `${name}.${key}`, "differs")
    }
    comparePermissions(readPermissionRules(old, "existing"), readPermissionRules(now, "compiled"), "agent", `${name}.permission.`, note)
  }
}

// ---- MCP servers ----

type Server = { readonly enabled: boolean; readonly definition: Json }

const isMcpServerDef = (value: unknown): value is Json =>
  isObject(value) && (value.type === "local" || value.type === "remote")

function mcpTimeoutOf(config: Json): unknown {
  const mcp = objectOf(config.mcp)
  if (!Object.hasOwn(mcp, "timeout") || isMcpServerDef(mcp.timeout)) return undefined
  return mcp.timeout
}

function serversOf(config: Json): Map<string, Server> {
  const { servers, ...direct } = objectOf(config.mcp)
  const result = new Map<string, Server>()
  for (const [id, value] of Object.entries(objectOf(servers))) {
    if (!isObject(value)) continue
    const { disabled, enabled, ...definition } = value
    const isEnabled = disabled !== undefined ? disabled !== true : enabled !== false
    result.set(id, { enabled: isEnabled, definition })
  }
  for (const [id, value] of Object.entries(direct)) {
    if (id === "timeout" && !isMcpServerDef(value)) continue
    if (!isObject(value)) continue
    const { enabled, disabled, ...definition } = value
    const isEnabled = disabled !== undefined ? disabled !== true : enabled !== false
    result.set(id, { enabled: isEnabled, definition })
  }
  return result
}

function compareServers(existing: Json, compiled: Json, same: Same, note: Note): void {
  const [oldTimeout, nowTimeout] = [mcpTimeoutOf(existing), mcpTimeoutOf(compiled)]
  if (oldTimeout !== undefined || nowTimeout !== undefined) {
    if (same(oldTimeout, nowTimeout)) note("exact", "settings", "mcp.timeout", "same value")
    else note("discrepancy", "settings", "mcp.timeout", `was ${show(oldTimeout)}, now ${show(nowTimeout)}`)
  }
  const [before, after] = [serversOf(existing), serversOf(compiled)]
  for (const [id, old] of before) {
    const now = after.get(id)
    if (now === undefined) { note("discrepancy", "mcp", id, "removed"); continue }
    let changed = false
    const report = (outcome: Outcome, detail: string) => { changed = true; note(outcome, "mcp", id, detail) }
    if (old.enabled !== now.enabled) report("discrepancy", now.enabled ? "now connects at startup" : "no longer connects at startup")
    for (const key of unionKeys(old.definition, now.definition)) {
      const [was, is] = [old.definition[key], now.definition[key]]
      if (same(was, is)) continue
      const [first, ...rest] = listOf(was)
      const rawNow = listOf(is)
      const isSafeCmdBatchWrapper =
        rawNow.length >= 5 &&
        rawNow[0] === "cmd.exe" &&
        rawNow[1] === "/d" &&
        rawNow[2] === "/v:off" &&
        rawNow[3] === "/c" &&
        typeof rawNow[4] === "string" &&
        isWindowsAbsolutePath(rawNow[4]) &&
        /\.(?:cmd|bat)$/i.test(rawNow[4]) &&
        !/["%!*?&|<>^\x00-\x1f]/.test(rawNow[4]) &&
        rawNow.slice(5).every(arg => typeof arg === "string" && /^[a-z0-9@_.,:/=-]+$/i.test(arg))
      const [program, ...args] = isSafeCmdBatchWrapper ? rawNow.slice(4) : rawNow
      if (key === "command" && typeof first === "string" && typeof program === "string" && !/[\\/]/.test(first) && isAbsolutePath(program) && baseName(program) === baseName(first) && same(rest, args)) {
        report("upgrade", `${first} is now an absolute path`)
      } else report("discrepancy", `${key} differs`)
    }
    if (!changed) note("exact", "mcp", id, now.enabled ? "same definition, on" : "same definition, off")
  }
  for (const [id, { enabled }] of after) {
    if (!before.has(id)) note(enabled ? "discrepancy" : "upgrade", "mcp", id, enabled ? "added and connects at startup" : "added, but off until switched on")
  }
}

// ---- Everything else ----

const SECTIONS = new Set([
  "plugin",
  "plugins",
  "provider",
  "providers",
  "permission",
  "permissions",
  "agent",
  "agents",
  "policies",
  "mcp",
  "experimental",
  "autoupdate",
  "update",
])

function compareSettings(before: Json, after: Json, prefix: string, skip: ReadonlySet<string>, same: Same, note: Note): void {
  for (const key of unionKeys(before, after)) {
    if (skip.has(key)) continue
    const at = `${prefix}${key}`
    const [oldValue, nowValue] =
      prefix === "" && key === "model"
        ? [normalizeModelSelection(before[key]), normalizeModelSelection(after[key])]
        : [before[key], after[key]]
    if (same(oldValue, nowValue)) note("exact", "settings", at, "same value")
    else if (key === "$schema" && before[key] === undefined) note("upgrade", "settings", at, "added")
    else note("discrepancy", "settings", at, `was ${show(oldValue)}, now ${show(nowValue)}`)
  }
}

function compareUpdates(existing: Json, compiled: Json, note: Note): void {
  const old = existing.update === undefined ? existing.autoupdate : existing.update
  const now = compiled.update === undefined ? compiled.autoupdate : compiled.update
  if (isDeepStrictEqual(old, now)) note("exact", "settings", "update", "same value")
  else if (now === "notify") note("upgrade", "settings", "update", "updates are announced instead of installed")
  else note("discrepancy", "settings", "update", `was ${show(old)}, now ${show(now)}`)
}

/**
 * Compares what two OpenCode configurations do rather than how they are written. A difference is a discrepancy unless it
 * is a known improvement. Details never quote text values, which could be secrets.
 *
 * `normalizeCheckoutPaths` (on unless false) treats the checkouts the two load from, and their Node programs, as the same.
 */
export function compareConfigParity(
  existingConfig: Readonly<Record<string, unknown>>, compiledConfig: Readonly<Record<string, unknown>>,
  options: {
    readonly normalizeCheckoutPaths?: boolean
    readonly parity?: SiteParity
    readonly pluginPaths?: Readonly<Record<string, string>>
    readonly toolkitDir?: SyncSite["toolkitDir"]
    readonly checkoutDir?: string
  } = {},
): ParityReport {
  const { normalizeCheckoutPaths = true, parity = {} } = options
  const pluginPaths = resolveSitePluginPaths(
    { pluginPaths: options.pluginPaths, toolkitDir: options.toolkitDir },
    options.checkoutDir,
  )
  const fallbackPluginPaths = extendPluginPaths(undefined)
  const items: Record<Outcome, ParityItem[]> = { exact: [], upgrade: [], discrepancy: [] }
  const note: Note = (outcome, section, key, detail) => { items[outcome].push({ section, key, detail }) }
  const [before, after] = [
    normalizer(existingConfig, normalizeCheckoutPaths, pluginPaths, fallbackPluginPaths),
    normalizer(compiledConfig, normalizeCheckoutPaths, pluginPaths, fallbackPluginPaths),
  ]
  const same: Same = (a, b) => isDeepStrictEqual(before(a), after(b))

  for (const issue of validateConfigSections(existingConfig, "existing")) {
    note("discrepancy", issue.section, issue.key, issue.detail)
  }
  for (const issue of validateConfigSections(compiledConfig, "compiled")) {
    note("discrepancy", issue.section, issue.key, issue.detail)
  }

  compareUpdates(existingConfig, compiledConfig, note)
  compareSettings(existingConfig, compiledConfig, "", SECTIONS, same, note)
  compareSettings(objectOf(existingConfig.experimental), objectOf(compiledConfig.experimental), "experimental.", new Set(["policies"]), same, note)
  comparePolicies(existingConfig, compiledConfig, note)
  comparePlugins(existingConfig, compiledConfig, parity, same, note, pluginPaths, fallbackPluginPaths)
  compareProviders(existingConfig, compiledConfig, parity, same, note, pluginPaths, fallbackPluginPaths)
  comparePermissions(readPermissionRules(existingConfig, "existing"), readPermissionRules(compiledConfig, "compiled"), "permission", "", note)
  compareAgents(existingConfig, compiledConfig, same, note)
  compareServers(existingConfig, compiledConfig, same, note)

  const { exact, upgrade, discrepancy } = items
  const count = (amount: number, one: string, many: string) => `${amount} ${amount === 1 ? one : many}`
  return {
    parityOk: discrepancy.length === 0, exactMatches: exact, intentionalUpgrades: upgrade, discrepancies: discrepancy,
    summary: `${count(exact.length, "exact match", "exact matches")}, ${count(upgrade.length, "intentional upgrade", "intentional upgrades")}, ${count(discrepancy.length, "discrepancy", "discrepancies")}`,
  }
}
