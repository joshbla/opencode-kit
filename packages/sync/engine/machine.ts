import { resolveXdgPaths, type XdgPaths } from "@opencode-kit/core/runtime"
import { absolutePath, fail, flag, objectFields, oneOf, pathsOf, PLATFORMS, SURFACES, text, textList, type PackRegistry, type Platform, type Surface } from "./pack.ts"
import type { EngineSite } from "./types.ts"

export const ARCHITECTURES = ["arm64", "x64"] as const
export type Architecture = (typeof ARCHITECTURES)[number]
/** Stands for "no value there": as `expect` when adding a setting, or as `value` to remove one. */
export const ABSENT = { $absent: true } as const

export type ConfigOverride = {
  /** Names separated by dots, such as `agent.reviewer.hidden`. Write `\.` for a dot and `\\` for a backslash inside a name. */
  readonly path: string
  /** The compiled value this replaces. A different one stops the compile, so an upstream change is noticed. */
  readonly expect: unknown
  readonly value: unknown
  readonly reason: string
}
export type PackSelection = boolean | Readonly<Record<string, unknown>>
export type McpInventoryOverride = {
  readonly note?: string
  readonly prohibited?: boolean
}
/** OpenCode's own directories, each named `opencode` because OpenCode adds that name to its XDG variables. */
export type XdgOverrides = { readonly configDir?: string; readonly dataDir?: string; readonly stateDir?: string }
export type MachineManifest = {
  readonly schemaVersion: 1
  readonly label: string
  readonly platform: Platform
  readonly arch: Architecture
  readonly surface: Surface
  readonly checkoutDir: string
  readonly homeDir: string
  readonly xdg?: XdgOverrides
  readonly preset?: string
  /** Absolute paths for programs that should not be looked up by name. */
  readonly binaries: Readonly<Record<string, string>>
  /** Checked and resolved by the site's accounts hook; absent when the site has none. */
  readonly accounts?: unknown
  readonly packs: Readonly<Record<string, PackSelection>>
  /** Packs this machine does not want, even if a preset adds them later. */
  readonly declinedPacks: readonly string[]
  readonly overrides: readonly ConfigOverride[]
  /** Per-server instruction overrides for configured MCP servers on this machine. */
  readonly mcpInventoryOverrides?: Readonly<Record<string, McpInventoryOverride>>
}

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"])

export function parseOverridePath(path: string): string[] {
  const segments = [""]
  for (let index = 0; index < path.length; index++) {
    const char = path[index]
    if (char === ".") segments.push("")
    else if (char === "\\") {
      const next = path[++index]
      if (next !== "." && next !== "\\") fail(`path ${JSON.stringify(path)}`, "may use a backslash only before a dot or another backslash")
      segments[segments.length - 1] += next
    } else segments[segments.length - 1] += char
  }
  if (segments.includes("")) fail(`path ${JSON.stringify(path)}`, "has an empty segment")
  const forbidden = segments.find(segment => FORBIDDEN.has(segment))
  if (forbidden !== undefined) fail(`path ${JSON.stringify(path)}`, `cannot use ${forbidden}`)
  return segments
}

function plainJson(value: unknown, path: string): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return value
  if (Array.isArray(value)) return value.map((item, index) => plainJson(item, `${path}[${index}]`))
  if (typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (FORBIDDEN.has(key)) fail(path, `cannot contain ${key}`)
      return [key, plainJson(item, `${path}.${key}`)]
    }))
  }
  return fail(path, "must be plain JSON")
}

function override(input: unknown, path: string): ConfigOverride {
  const item = objectFields(input, path, ["path", "expect", "value", "reason"])
  for (const key of ["expect", "value"]) {
    if (!Object.hasOwn(item, key)) fail(`${path}.${key}`, "is required; use { \"$absent\": true } when there is no value")
  }
  const target = text(item.path, `${path}.path`)
  parseOverridePath(target)
  return { path: target, expect: plainJson(item.expect, `${path}.expect`), value: plainJson(item.value, `${path}.value`), reason: text(item.reason, `${path}.reason`) }
}

function xdgOverrides(input: unknown, platform: Platform): XdgOverrides {
  const xdg = objectFields(input, "xdg", ["configDir", "dataDir", "stateDir"])
  return Object.fromEntries(Object.entries(xdg).map(([key, value]) => {
    const directory = absolutePath(platform)(value, `xdg.${key}`)
    if (pathsOf(platform).basename(directory) !== "opencode") fail(`xdg.${key}`, "must end in a folder named opencode, which OpenCode adds itself")
    return [key, directory]
  }))
}

function mcpInventoryOverrides(input: unknown): Record<string, McpInventoryOverride> {
  const raw = objectFields(input, "mcpInventoryOverrides")
  return Object.fromEntries(Object.entries(raw).map(([serverId, value]) => {
    if (FORBIDDEN.has(serverId) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(serverId)) {
      fail("mcpInventoryOverrides", `contains invalid MCP server name: ${serverId}`)
    }
    const path = `mcpInventoryOverrides.${serverId}`
    const fields = objectFields(value, path, ["note", "prohibited"])
    const hasNote = Object.hasOwn(fields, "note")
    const hasProhibited = Object.hasOwn(fields, "prohibited")
    if (!hasNote && !hasProhibited) fail(path, "must specify note or prohibited")
    return [serverId, {
      ...(hasNote ? { note: text(fields.note, `${path}.note`) } : {}),
      ...(hasProhibited ? { prohibited: flag(fields.prohibited, `${path}.prohibited`) } : {}),
    }]
  }))
}

/**
 * Checks a machine.json. Pack options are checked here one pack at a time; whether the packs fit the machine and each other
 * is the compiler's job. Validating the result again returns an equal one.
 */
export function validateMachineManifest(input: unknown, site: Pick<EngineSite, "packs" | "presets" | "accounts">): MachineManifest {
  try {
    return validate(input, site)
  } catch (error) {
    throw new Error(`machine.json: ${(error as Error).message}`, { cause: error })
  }
}

function validate(input: unknown, site: Pick<EngineSite, "packs" | "presets" | "accounts">): MachineManifest {
  const registry: PackRegistry = site.packs
  const root = objectFields(input, "the root", ["schemaVersion", "label", "platform", "arch", "surface", "checkoutDir", "homeDir", "xdg", "preset",
    "binaries", "accounts", "packs", "declinedPacks", "overrides", "mcpInventoryOverrides"])
  if (root.schemaVersion !== 1) fail("schemaVersion", "must be 1")
  const platform = oneOf(PLATFORMS)(root.platform, "platform")
  const absolute = absolutePath(platform)
  const has = (key: string) => Object.hasOwn(root, key)
  const known = (id: string, path: string) => {
    const pack = registry.get(id)
    return pack === undefined ? fail(path, `names an unknown pack: ${id}`) : pack
  }

  const packs = has("packs") ? objectFields(root.packs, "packs") : {}
  for (const [id, selection] of Object.entries(packs)) {
    const pack = known(id, "packs")
    if (selection === false && pack.activation === "required") fail(`packs.${id}`, "cannot be turned off")
    if (typeof selection === "boolean") continue
    objectFields(selection, `packs.${id}`)
    try { pack.validateOptions(selection, platform) } catch (error) { fail(`packs.${id}:`, (error as Error).message) }
  }
  const declinedPacks = has("declinedPacks") && !(Array.isArray(root.declinedPacks) && root.declinedPacks.length === 0)
    ? textList(root.declinedPacks, "declinedPacks") : []
  for (const id of declinedPacks) {
    if (known(id, "declinedPacks").activation === "required") fail("declinedPacks", `cannot include ${id}, which cannot be turned off`)
    if (Object.hasOwn(packs, id) && packs[id] !== false) fail(`packs.${id}`, "is turned on but also listed in declinedPacks; remove it from one of them")
  }

  const binaries = Object.fromEntries(Object.entries(has("binaries") ? objectFields(root.binaries, "binaries") : {}).map(([name, value]) => {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail("binaries", "may use only program names as keys")
    return [name, absolute(value, `binaries.${name}`)]
  }))
  if (has("overrides") && !Array.isArray(root.overrides)) fail("overrides", "must be a list")
  if (site.accounts === undefined) {
    if (has("accounts")) fail("accounts", "is not supported here, because this site defines no accounts")
  } else if (!has("accounts")) fail("accounts", "is required")
  if (has("preset") && site.presets === undefined) fail("preset", "is not supported here, because this site defines no presets")
  return {
    schemaVersion: 1,
    label: text(root.label, "label"),
    platform,
    arch: oneOf(ARCHITECTURES)(root.arch, "arch"),
    surface: oneOf(SURFACES)(root.surface, "surface"),
    checkoutDir: absolute(root.checkoutDir, "checkoutDir"),
    homeDir: absolute(root.homeDir, "homeDir"),
    ...(has("xdg") ? { xdg: xdgOverrides(root.xdg, platform) } : {}),
    ...(has("preset") && site.presets !== undefined ? { preset: oneOf(site.presets.ids)(root.preset, "preset") } : {}),
    binaries,
    ...(site.accounts === undefined ? {} : { accounts: site.accounts.validate(root.accounts, platform) }),
    packs: packs as Record<string, PackSelection>,
    declinedPacks,
    overrides: has("overrides") ? (root.overrides as unknown[]).map((item, index) => override(item, `overrides[${index}]`)) : [],
    ...(has("mcpInventoryOverrides") ? { mcpInventoryOverrides: mcpInventoryOverrides(root.mcpInventoryOverrides) } : {}),
  }
}

/** Where OpenCode keeps its files on the machine, from the manifest alone; this process's environment is ignored. */
export function machinePaths(machine: Pick<MachineManifest, "platform" | "homeDir" | "xdg">): XdgPaths {
  const { dirname } = pathsOf(machine.platform)
  const { configDir, dataDir, stateDir } = machine.xdg === undefined ? {} as XdgOverrides : machine.xdg
  return resolveXdgPaths({
    ...(configDir === undefined ? {} : { XDG_CONFIG_HOME: dirname(configDir) }),
    ...(dataDir === undefined ? {} : { XDG_DATA_HOME: dirname(dataDir) }),
    ...(stateDir === undefined ? {} : { XDG_STATE_HOME: dirname(stateDir) }),
  }, machine.platform, machine.homeDir)
}
