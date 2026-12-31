import type { InstructionScope } from "@opencode-kit/core/instruction-fragments"
import { pathsOf, PLATFORMS, SURFACES, type Platform, type Surface } from "@opencode-kit/core/inventory"
import type { XdgPaths } from "@opencode-kit/core/runtime"
import type { AgentConfig, ProviderPolicy } from "./base.ts"

export { pathsOf, PLATFORMS, SURFACES, type Platform, type Surface }
/** What must restart before a change to the pack takes effect. */
export type RestartClass = "reload" | "service" | "desktop"
/** Plugins load in this order, then by `order`, then by name. */
export const PLUGIN_SLOTS = ["00-dedup", "10-accounts", "20-providers", "30-lifecycle", "40-tools", "50-guards"] as const
export type PluginSlot = (typeof PLUGIN_SLOTS)[number]

export type PluginEntry = {
  /** Logical plugin ID registered in `@opencode-kit/core/plugin-paths`. */
  readonly plugin: string
  readonly slot: PluginSlot
  readonly order: number
  readonly options?: Readonly<Record<string, unknown>>
}
export type McpEntry = {
  readonly id: string
  /** Every tool of the server starts with this; agents barred from MCP servers are denied `<toolPrefix>*`. */
  readonly toolPrefix: string
  /** Also allows the tools globally, without permission prompts. */
  readonly globalAllow?: boolean
  /** Written under `mcp.servers`, whose format accepts `protocol` and uses `disabled` instead of `enabled`. */
  readonly serversFormat?: boolean
  /** Whether it connects without being switched on. */
  readonly startEnabled: boolean
  readonly definition: Readonly<Record<string, unknown>>
}
/** A program found by name, or one its plugin only looks for at a fixed path. */
export type BinaryRequirement = string | { readonly name: string; readonly path: string }
/** Built by the helper builder, on the listed platforms only. */
export type NativeHelper = { readonly id: string; readonly platforms: readonly Platform[] }
export type Skill = { readonly id: string; /** Repository folder. */ readonly source: string }
export type PackRequirements = {
  readonly binaries?: readonly BinaryRequirement[]
  /** Absolute, or relative to OpenCode's configuration directory. */
  readonly secrets?: readonly string[]
  readonly nativeHelpers?: readonly NativeHelper[]
  /** Needs the site's local patches in `node_modules`. */
  readonly patches?: boolean
  /** IDs from the shim installer, which knows the script behind each. */
  readonly cliShims?: readonly string[]
  /** Checkout-relative regular files (e.g. `.env.local`) that must exist when this pack is active. */
  readonly checkoutFiles?: readonly string[]
}

/** `Accounts` is whatever the site's accounts hook synthesizes. */
export type PackContext<Options, Accounts = unknown> = {
  readonly options: Options
  readonly platform: Platform
  readonly surface: Surface
  readonly accounts: Accounts
  readonly paths: XdgPaths
  isActive(pack: string): boolean
  /** Paths in the target machine's own format. */
  checkout(...parts: string[]): string
  home(...parts: string[]): string
  data(...parts: string[]): string
  state(...parts: string[]): string
  secret(file: string): string
  /** The `{file:...}` reference OpenCode replaces with the secret's contents. */
  secretRef(file: string): string
  /** The absolute path of a binary the pack requires. */
  binary(name: string): string
}

export type PackFragment = {
  readonly id: string
  readonly scope: InstructionScope
  /** At most 150 whitespace-separated words. */
  readonly text: string
}
export type PackInstructions = {
  readonly fragments?: readonly PackFragment[]
  readonly mcpInventoryLine?: string
}

export type PackDefinition<Options, Accounts = unknown> = {
  readonly id: string
  readonly description: string
  /** `required` cannot be turned off, `default` is on unless turned off, `optional` is on only when selected. */
  readonly activation: "required" | "default" | "optional"
  readonly platforms: readonly Platform[]
  readonly surfaces: readonly Surface[]
  /** Only one active pack may hold a given slot. */
  readonly slot?: string
  readonly restartClass: RestartClass
  /** Every option is optional; an unknown or malformed one throws. */
  validateOptions(input: unknown, platform: Platform): Options
  readonly requires?: PackRequirements
  /** Requirements that depend on the options, accounts or platform, added to `requires`. */
  resolveRequires?(context: PackContext<Options, Accounts>): PackRequirements
  /** Conflicts with the rest of the machine, as complete sentences. */
  check?(context: PackContext<Options, Accounts>): readonly string[]
  plugins?(context: PackContext<Options, Accounts>): readonly PluginEntry[]
  mcp?(context: PackContext<Options, Accounts>): readonly McpEntry[]
  policies?(context: PackContext<Options, Accounts>): readonly ProviderPolicy[]
  agents?(context: PackContext<Options, Accounts>): Readonly<Record<string, AgentConfig>>
  /** Local overrides installed into Desktop itself, which must then restart. */
  desktopOverrides?(context: PackContext<Options, Accounts>): readonly string[]
  skills?(context: PackContext<Options, Accounts>): readonly Skill[]
  readonly instructions?: PackInstructions
  /** Instructions that depend on the pack's options, platform or surface, added to `instructions`. */
  resolveInstructions?(context: PackContext<Options, Accounts>): PackInstructions
}
export type Pack = PackDefinition<unknown>
export type PackRegistry = ReadonlyMap<string, Pack>

/** Checks a definition's option types, then forgets them so packs can share one registry. */
export function definePack<Options, Accounts = unknown>(definition: PackDefinition<Options, Accounts>): Pack {
  return definition as unknown as Pack
}

export function createPackRegistry(packs: readonly Pack[]): PackRegistry {
  const registry = new Map<string, Pack>()
  for (const pack of packs) {
    if (registry.has(pack.id)) throw new Error(`Pack ${pack.id} is defined twice`)
    registry.set(pack.id, pack)
  }
  return registry
}

export const ANY_PLATFORM = PLATFORMS
export const ANY_SURFACE = SURFACES

// ---- Validation shared by pack options and machine.json ----

export type Field<T> = (value: unknown, path: string) => T
type Shape = Readonly<Record<string, Field<unknown>>>
type Parsed<S extends Shape> = { readonly [K in keyof S]?: ReturnType<S[K]> }

export function fail(path: string, problem: string): never {
  throw new Error(`${path} ${problem}`)
}

/** A plain object with only the listed keys. */
export function objectFields(value: unknown, path: string, allowed?: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(path, "must be an object")
  const unknown = allowed === undefined ? [] : Object.keys(value).filter(key => !allowed.includes(key))
  if (unknown.length > 0) fail(path, `has unknown fields: ${unknown.join(", ")}`)
  return value as Record<string, unknown>
}

export function parseOptions<const S extends Shape>(input: unknown, shape: S): Parsed<S> {
  const value = objectFields(input, "options", Object.keys(shape))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape[key](item, `options.${key}`)])) as Parsed<S>
}
export const noOptions = (input: unknown) => parseOptions(input, {})

export const flag: Field<boolean> = (value, path) => typeof value === "boolean" ? value : fail(path, "must be true or false")
export const text: Field<string> = (value, path) => typeof value === "string" && value.trim() !== "" ? value : fail(path, "must be a nonempty string")
export const positive: Field<number> = (value, path) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fail(path, "must be a positive number")
export const between = (minimum: number, maximum: number, whole = true): Field<number> => (value, path) =>
  typeof value === "number" && value >= minimum && value <= maximum && (!whole || Number.isSafeInteger(value))
    ? value : fail(path, `must be a ${whole ? "whole " : ""}number from ${minimum} to ${maximum}`)
export const oneOf = <const T extends string>(choices: readonly T[]): Field<T> => (value, path) => {
  const found = choices.find(choice => choice === value)
  return found === undefined ? fail(path, `must be one of: ${choices.join(", ")}`) : found
}
export const textList: Field<string[]> = (value, path) => {
  if (!Array.isArray(value) || value.length === 0) fail(path, "must be a nonempty list")
  const items = value.map((item, index) => text(item, `${path}[${index}]`))
  if (new Set(items).size !== items.length) fail(path, "repeats an entry")
  return items
}

/** OpenCode expands neither `~` nor variables in most settings, and braces could form a `{file:...}` reference. */
export const absolutePath = (platform: Platform): Field<string> => (value, path) => {
  const location = text(value, path)
  const native = pathsOf(platform)
  if (!native.isAbsolute(location) || (platform === "win32" && !/^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(location))) {
    fail(path, `must be an absolute ${platform} path (~ is not expanded)`)
  }
  if (location.split(platform === "win32" ? /[\\/]/ : "/").includes("..")) fail(path, "must not contain ..")
  if (/[\x00-\x1f\x7f{}]/.test(location)) fail(path, "must not contain control characters or braces")
  return location
}

export const secretFile = (platform: Platform): Field<string> => (value, path) => {
  const location = text(value, path)
  if (pathsOf(platform).isAbsolute(location)) return absolutePath(platform)(location, path)
  if (!location.split("/").every(part => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part))) {
    fail(path, "must be an absolute path, or a file inside OpenCode's configuration directory such as secrets/example-api-key")
  }
  return location
}

/** Where a secret named in machine.json is: absolute as given, otherwise inside the configuration directory. */
export function resolveSecretPath(file: string, configDir: string, platform: Platform): string {
  const native = pathsOf(platform)
  return native.isAbsolute(file) ? file : native.join(configDir, file)
}
