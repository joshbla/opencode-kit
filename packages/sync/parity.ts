import { fileURLToPath } from "node:url"
import { isDeepStrictEqual } from "node:util"
import { extendPluginPaths, parsePluginLocation, type PluginPathMap } from "@opencode-kit/core/plugin-paths"
import type { JsonObject as Json, ParityOutcome as Outcome, ParityPlugin as Plugin, ParitySame as Same, SiteParity } from "./site.ts"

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
const isAbsolutePath = (value: string) => /^(?:\/|[A-Za-z]:[\\/])/.test(value)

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

function pluginsOf(config: Json, pluginPaths: PluginPathMap): Plugin[] {
  return listOf(config.plugin).map(entry => {
    const [target, options] = Array.isArray(entry) ? entry : [entry, undefined]
    const source = String(target)
    const parsed = parsePluginLocation(source, pluginPaths)
    if (parsed !== null) {
      return { name: parsed.pluginId, options: objectOf(options) }
    }
    const path = source.startsWith("file:") ? filePath(source) : undefined
    return { name: path === undefined ? source : path.replace(/\/+$/, "").split("/").at(-1)!, options: objectOf(options) }
  })
}

/** Checkouts the configuration loads plugins from (supports both legacy `plugins/v2/*` and workspace `packages/*` layouts). */
function checkoutsOf(config: Json, pluginPaths: PluginPathMap): string[] {
  const roots = listOf(config.plugin).flatMap(entry => {
    const source = String(Array.isArray(entry) ? entry[0] : entry)
    const parsed = parsePluginLocation(source, pluginPaths)
    if (parsed !== null && parsed.checkoutDir !== "") {
      return [parsed.checkoutDir.replaceAll("\\", "/").replace(/\/+$/, "")]
    }
    return []
  })
  return [...new Set(roots)].sort((a, b) => b.length - a.length)
}

function normalizer(config: Json, checkoutPaths: boolean, pluginPaths: PluginPathMap): (value: unknown) => unknown {
  const roots = checkoutPaths ? checkoutsOf(config, pluginPaths) : []
  const text = (value: string): string => {
    // `~` and the written-out home directory name the same secret.
    const result = value.replace(/\{file:([^}]*)\}/g, (_, path: string) => {
      const inside = /(?:^|\/)opencode\/(secrets\/.+)$/.exec(path.replaceAll("\\", "/"))
      return `{file:${inside === null ? path : `<config>/${inside[1]}`}}`
    })
    const forward = result.replaceAll("\\", "/")
    if (checkoutPaths && isAbsolutePath(result) && baseName(result) === "node") return "<node>"
    for (const root of roots) {
      const at = forward.indexOf(root)
      const next = forward[at + root.length]
      if (at !== -1 && (next === undefined || next === "/")) return `${forward.slice(0, at)}<checkout>${forward.slice(at + root.length)}`
    }
    return result
  }
  const visit = (value: unknown): unknown => typeof value === "string" ? text(value)
    : Array.isArray(value) ? value.map(visit)
      : isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)])) : value
  return visit
}

const sameSet = (a: unknown, b: unknown) => Array.isArray(a) && Array.isArray(b) && isDeepStrictEqual(new Set(a), new Set(b))

const defaultLocationUpgrade = (key: string, before: Json) =>
  before[key] === undefined && LOCATION_OPTIONS.has(key) ? `the default ${key} is now explicit` : undefined

function comparePlugins(existing: Json, compiled: Json, site: SiteParity, same: Same, note: Note, pluginPaths: PluginPathMap): void {
  const before = pluginsOf(existing, pluginPaths)
  const after = pluginsOf(compiled, pluginPaths)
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

function compareProviders(existing: Json, compiled: Json, site: SiteParity, same: Same, note: Note, pluginPaths: PluginPathMap): void {
  const after = objectOf(compiled.provider)
  const plugins = pluginsOf(compiled, pluginPaths)
  for (const [id, value] of Object.entries(objectOf(existing.provider))) {
    if (Object.hasOwn(after, id)) {
      if (same(value, after[id])) note("exact", "provider", id, "same definition")
      else note("discrepancy", "provider", id, "defined differently")
      continue
    }
    const known = site.removedProvider?.(id, value, plugins, same)
    if (known === undefined) note("discrepancy", "provider", id, "removed")
    else for (const { outcome, detail } of known) note(outcome, "provider", id, detail)
  }
  for (const id of Object.keys(after)) if (!Object.hasOwn(objectOf(existing.provider), id)) note("discrepancy", "provider", id, "added")
}

type Policy = { readonly action?: unknown; readonly resource?: unknown; readonly effect?: unknown }
const providerPolicies = (config: Json) => listOf(objectOf(config.experimental).policies).filter(isObject).filter(item => item.action === "provider.use") as readonly Policy[]
const deniesFirst = (policies: readonly Policy[]) => policies[0]?.resource === "*" && policies[0].effect === "deny"
/** The last policy naming a provider applies. */
const allowedIDs = (policies: readonly Policy[]) => [...new Set(policies.map(item => String(item.resource)))]
  .filter(id => id !== "*" && policies.findLast(item => item.resource === id || item.resource === "*")?.effect === "allow")

function comparePolicies(existing: Json, compiled: Json, note: Note): void {
  const section = "experimental.policies"
  const [before, after] = [providerPolicies(existing), providerPolicies(compiled)]
  if (!deniesFirst(after)) note("discrepancy", section, "*", "the compiled policies do not deny every provider first")
  else if (deniesFirst(before)) note("exact", section, "*", "every provider is denied first")
  else note("upgrade", section, "*", "providers are now denied unless allowed")
  const [was, now] = [allowedIDs(before), allowedIDs(after)]
  for (const id of was) note(now.includes(id) ? "exact" : "discrepancy", section, id, now.includes(id) ? "allowed" : "no longer allowed")
  if (deniesFirst(before)) for (const id of now) if (!was.includes(id)) note("discrepancy", section, id, "newly allowed")
  const others = (config: Json) => listOf(objectOf(config.experimental).policies).filter(item => objectOf(item).action !== "provider.use")
  if (!isDeepStrictEqual(others(existing), others(compiled))) note("discrepancy", section, "other", "policies other than provider.use differ")
}

// ---- Permissions and agents ----

function comparePermissions(before: Json, after: Json, section: string, prefix: string, note: Note): void {
  for (const key of unionKeys(before, after)) {
    const [old, now] = [before[key], after[key]]
    const at = `${prefix}${key}`
    if (isDeepStrictEqual(old, now)) note("exact", section, at, "same permission")
    else if (old === undefined && now === "deny" && (section === "permission" || prefix === "light.permission.")) note("upgrade", section, at, "newly denied")
    else if (now === undefined) note("discrepancy", section, at, `no longer ${typeof old === "string" ? old : "set"}`)
    else note("discrepancy", section, at, `was ${typeof old === "string" ? old : "not set"}, now ${typeof now === "string" ? now : "set"}`)
  }
}

function compareAgents(existing: Json, compiled: Json, same: Same, note: Note): void {
  const [before, after] = [objectOf(existing.agent), objectOf(compiled.agent)]
  for (const name of unionKeys(before, after)) {
    if (!Object.hasOwn(after, name)) { note("discrepancy", "agent", name, "removed"); continue }
    const [old, now] = [objectOf(before[name]), objectOf(after[name])]
    if (!Object.hasOwn(before, name)) {
      note(now.disable === true ? "upgrade" : "discrepancy", "agent", name, now.disable === true ? "now turned off explicitly" : "added")
      continue
    }
    if ((old.disable === true) !== (now.disable === true)) { note("discrepancy", "agent", name, now.disable === true ? "now turned off" : "no longer turned off"); continue }
    if (now.disable === true) { note("exact", "agent", name, "turned off"); continue }
    for (const key of unionKeys(old, now)) {
      if (key === "permission" || key === "disable") continue
      if (same(old[key], now[key])) note("exact", "agent", `${name}.${key}`, "same value")
      else if (key === "description" && now[key] !== undefined) note("upgrade", "agent", `${name}.description`, "uses the shared wording")
      else if (key === "hidden" && old.hidden === undefined && now.hidden === false) note("upgrade", "agent", `${name}.hidden`, "the default is now explicit")
      else note("discrepancy", "agent", `${name}.${key}`, "differs")
    }
    comparePermissions(objectOf(old.permission), objectOf(now.permission), "agent", `${name}.permission.`, note)
  }
}

// ---- MCP servers ----

type Server = { readonly enabled: boolean; readonly definition: Json }

function serversOf(config: Json): Map<string, Server> {
  const { servers, ...direct } = objectOf(config.mcp)
  const result = new Map<string, Server>()
  for (const [id, value] of Object.entries(objectOf(servers))) {
    const { disabled, ...definition } = objectOf(value)
    result.set(id, { enabled: disabled !== true, definition })
  }
  for (const [id, value] of Object.entries(direct)) {
    const { enabled, ...definition } = objectOf(value)
    result.set(id, { enabled: enabled !== false, definition })
  }
  return result
}

function compareServers(existing: Json, compiled: Json, same: Same, note: Note): void {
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
      const [program, ...args] = listOf(is)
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

const SECTIONS = new Set(["plugin", "provider", "permission", "agent", "mcp", "experimental", "autoupdate", "update"])

function compareSettings(before: Json, after: Json, prefix: string, skip: ReadonlySet<string>, same: Same, note: Note): void {
  for (const key of unionKeys(before, after)) {
    if (skip.has(key)) continue
    const at = `${prefix}${key}`
    if (same(before[key], after[key])) note("exact", "settings", at, "same value")
    else if (key === "$schema" && before[key] === undefined) note("upgrade", "settings", at, "added")
    else note("discrepancy", "settings", at, `was ${show(before[key])}, now ${show(after[key])}`)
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
  } = {},
): ParityReport {
  const { normalizeCheckoutPaths = true, parity = {} } = options
  const pluginPaths = extendPluginPaths(options.pluginPaths)
  const items: Record<Outcome, ParityItem[]> = { exact: [], upgrade: [], discrepancy: [] }
  const note: Note = (outcome, section, key, detail) => { items[outcome].push({ section, key, detail }) }
  const [before, after] = [
    normalizer(existingConfig, normalizeCheckoutPaths, pluginPaths),
    normalizer(compiledConfig, normalizeCheckoutPaths, pluginPaths),
  ]
  const same: Same = (a, b) => isDeepStrictEqual(before(a), after(b))

  compareUpdates(existingConfig, compiledConfig, note)
  compareSettings(existingConfig, compiledConfig, "", SECTIONS, same, note)
  compareSettings(objectOf(existingConfig.experimental), objectOf(compiledConfig.experimental), "experimental.", new Set(["policies"]), same, note)
  comparePolicies(existingConfig, compiledConfig, note)
  comparePlugins(existingConfig, compiledConfig, parity, same, note, pluginPaths)
  compareProviders(existingConfig, compiledConfig, parity, same, note, pluginPaths)
  comparePermissions(objectOf(existingConfig.permission), objectOf(compiledConfig.permission), "permission", "", note)
  compareAgents(existingConfig, compiledConfig, same, note)
  compareServers(existingConfig, compiledConfig, same, note)

  const { exact, upgrade, discrepancy } = items
  const count = (amount: number, one: string, many: string) => `${amount} ${amount === 1 ? one : many}`
  return {
    parityOk: discrepancy.length === 0, exactMatches: exact, intentionalUpgrades: upgrade, discrepancies: discrepancy,
    summary: `${count(exact.length, "exact match", "exact matches")}, ${count(upgrade.length, "intentional upgrade", "intentional upgrades")}, ${count(discrepancy.length, "discrepancy", "discrepancies")}`,
  }
}
