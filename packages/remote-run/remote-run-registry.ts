// Machine registry loader and strict schema validation for remote-run.

import { readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, posix } from "node:path"

/** A run is refused on a machine that is past any of these. */
export interface HeadroomLimits {
  /** Runs allowed at once, across all copies under workRoot. */
  maxActiveRuns: number
  /** Highest accepted 1-minute load average divided by cores. */
  maxLoadPerCore: number
  minAvailableMemMB: number
  /** On the volume holding workRoot. */
  minFreeDiskMB: number
}

/** Applied per field when a registry entry omits it, so every machine is protected. */
export const DEFAULT_HEADROOM_LIMITS: Readonly<HeadroomLimits> = {
  maxActiveRuns: 2,
  maxLoadPerCore: 1.5,
  minAvailableMemMB: 2048,
  minFreeDiskMB: 1024,
}

export interface RemoteMachineConfig extends HeadroomLimits {
  alias: string
  description: string
  tags: string[]
  path: string
  env: Record<string, string>
  workRoot: string
  sharesLocalHost: boolean
  allowedProjects: "all" | string[]
  sendSecretsByDefault: boolean
}

export type RegistryLoadResult =
  | { status: "missing"; path: string }
  | { status: "ok"; path: string; machines: Record<string, RemoteMachineConfig> }

const ALLOWED_TOP_LEVEL_KEYS = new Set(["version", "machines"])
const ALLOWED_MACHINE_KEYS = new Set([
  "description",
  "tags",
  "path",
  "env",
  "workRoot",
  "sharesLocalHost",
  "allowedProjects",
  "sendSecretsByDefault",
  ...Object.keys(DEFAULT_HEADROOM_LIMITS),
])
const RESERVED_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "REMOTE_RUN_ID",
  "USER",
  "LOGNAME",
])

const ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const TAG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export function isSafeAlias(alias: string): boolean {
  return ALIAS_PATTERN.test(alias) && alias !== "." && alias !== ".."
}

export function defaultRegistryPath(homeDir: string = homedir()): string {
  return join(homeDir, ".config", "opencode", "remote-machines.json")
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasControlChars(value: string): boolean {
  return /[\0\r\n]/.test(value)
}

export function validateWorkRoot(alias: string, raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(`Registry machine "${alias}": workRoot must be a non-empty absolute path.`)
  }
  if (hasControlChars(raw)) {
    throw new Error(`Registry machine "${alias}": workRoot must not contain NUL or newline characters.`)
  }
  if (!raw.startsWith("/")) {
    throw new Error(`Registry machine "${alias}": workRoot must be an absolute path (got "${raw}").`)
  }
  const rawSegments = raw.split("/").filter(segment => segment.length > 0)
  if (rawSegments.some(segment => segment === "." || segment === "..")) {
    throw new Error(`Registry machine "${alias}": workRoot must not contain "." or ".." segments.`)
  }
  const normalized = posix.normalize(raw).replace(/\/+$/, "")
  if (normalized === "" || normalized === "/") {
    throw new Error(`Registry machine "${alias}": workRoot must not be "/".`)
  }
  if (
    normalized === "/root" ||
    normalized === "/home" ||
    normalized === "/Users" ||
    /^\/home\/[^/]+$/.test(normalized) ||
    /^\/Users\/[^/]+$/.test(normalized)
  ) {
    throw new Error(
      `Registry machine "${alias}": workRoot must be a dedicated subdirectory, not a home directory ("${raw}").`,
    )
  }
  return normalized
}

function validateHeadroomLimits(alias: string, raw: Record<string, unknown>): HeadroomLimits {
  const limits: HeadroomLimits = { ...DEFAULT_HEADROOM_LIMITS }
  for (const key of ["maxActiveRuns", "maxLoadPerCore", "minAvailableMemMB", "minFreeDiskMB"] as const) {
    const value = raw[key]
    if (value === undefined) continue
    const fractional = key === "maxLoadPerCore"
    if (typeof value !== "number" || value <= 0 || !(fractional ? Number.isFinite(value) : Number.isSafeInteger(value))) {
      throw new Error(`Registry machine "${alias}": ${key} must be a positive ${fractional ? "number" : "integer"}.`)
    }
    limits[key] = value
  }
  return limits
}

function validateMachineEntry(alias: string, raw: unknown): RemoteMachineConfig {
  if (!ALIAS_PATTERN.test(alias)) {
    throw new Error(
      `Registry machine "${alias}": invalid SSH alias (expected letters, digits, ".", "_" or "-", not starting with "-").`,
    )
  }
  if (!isPlainObject(raw)) {
    throw new Error(`Registry machine "${alias}": entry must be a JSON object.`)
  }
  const unknownKeys = Object.keys(raw).filter(key => !ALLOWED_MACHINE_KEYS.has(key))
  if (unknownKeys.length > 0) {
    throw new Error(`Registry machine "${alias}": unknown field(s): ${unknownKeys.join(", ")}.`)
  }

  const description = raw.description
  if (typeof description !== "string" || description.trim().length === 0 || hasControlChars(description)) {
    throw new Error(`Registry machine "${alias}": description must be a non-empty single-line string.`)
  }

  const pathValue = raw.path
  if (typeof pathValue !== "string" || pathValue.trim().length === 0 || hasControlChars(pathValue)) {
    throw new Error(`Registry machine "${alias}": path must be a non-empty PATH string.`)
  }

  let tags: string[] = []
  if (raw.tags !== undefined) {
    if (!Array.isArray(raw.tags)) {
      throw new Error(`Registry machine "${alias}": tags must be an array of strings.`)
    }
    const seen = new Set<string>()
    tags = raw.tags.map((item, idx) => {
      if (typeof item !== "string" || !TAG_PATTERN.test(item)) {
        throw new Error(`Registry machine "${alias}": tags[${idx}] is invalid ("${String(item)}").`)
      }
      if (seen.has(item)) {
        throw new Error(`Registry machine "${alias}": duplicate tag "${item}".`)
      }
      seen.add(item)
      return item
    })
  }

  const env: Record<string, string> = {}
  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env)) {
      throw new Error(`Registry machine "${alias}": env must be an object mapping variable names to strings.`)
    }
    for (const [key, value] of Object.entries(raw.env)) {
      if (!ENV_KEY_PATTERN.test(key)) {
        throw new Error(`Registry machine "${alias}": invalid env variable name "${key}".`)
      }
      if (RESERVED_ENV_KEYS.has(key)) {
        throw new Error(
          `Registry machine "${alias}": env must not override supervisor-managed variable "${key}".`,
        )
      }
      if (typeof value !== "string" || hasControlChars(value)) {
        throw new Error(`Registry machine "${alias}": env.${key} must be a string without NUL or newline characters.`)
      }
      env[key] = value
    }
  }

  const workRoot = validateWorkRoot(alias, raw.workRoot)

  let sharesLocalHost = false
  if (raw.sharesLocalHost !== undefined) {
    if (typeof raw.sharesLocalHost !== "boolean") {
      throw new Error(`Registry machine "${alias}": sharesLocalHost must be a boolean.`)
    }
    sharesLocalHost = raw.sharesLocalHost
  }

  let allowedProjects: "all" | string[]
  if (raw.allowedProjects === "all") {
    allowedProjects = "all"
  } else if (Array.isArray(raw.allowedProjects)) {
    allowedProjects = raw.allowedProjects.map((item, idx) => {
      if (typeof item !== "string" || item.length === 0 || !item.startsWith("/") || hasControlChars(item)) {
        throw new Error(
          `Registry machine "${alias}": allowedProjects[${idx}] must be an absolute path.`,
        )
      }
      return item
    })
  } else {
    throw new Error(`Registry machine "${alias}": allowedProjects must be "all" or an array of absolute paths.`)
  }

  if (typeof raw.sendSecretsByDefault !== "boolean") {
    throw new Error(`Registry machine "${alias}": sendSecretsByDefault must be true or false.`)
  }

  return {
    alias,
    description: description.trim(),
    tags,
    path: pathValue,
    env,
    workRoot,
    sharesLocalHost,
    allowedProjects,
    sendSecretsByDefault: raw.sendSecretsByDefault,
    ...validateHeadroomLimits(alias, raw),
  }
}

export function parseRegistryText(text: string, sourcePath: string): Record<string, RemoteMachineConfig> {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Invalid JSON in ${sourcePath}: ${message}`)
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid registry in ${sourcePath}: top-level value must be a JSON object.`)
  }
  const unknownTopKeys = Object.keys(parsed).filter(key => !ALLOWED_TOP_LEVEL_KEYS.has(key))
  if (unknownTopKeys.length > 0) {
    throw new Error(`Invalid registry in ${sourcePath}: unknown top-level field(s): ${unknownTopKeys.join(", ")}.`)
  }
  if (parsed.version !== 1) {
    throw new Error(`Invalid registry in ${sourcePath}: version must be 1.`)
  }
  if (!isPlainObject(parsed.machines)) {
    throw new Error(`Invalid registry in ${sourcePath}: machines must be an object keyed by SSH alias.`)
  }

  const machines: Record<string, RemoteMachineConfig> = {}
  for (const [alias, entry] of Object.entries(parsed.machines)) {
    machines[alias] = validateMachineEntry(alias, entry)
  }
  return machines
}

export function loadRegistry(registryPath: string = defaultRegistryPath()): RegistryLoadResult {
  let text: string
  try {
    text = readFileSync(registryPath, "utf8")
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return { status: "missing", path: registryPath }
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not read registry ${registryPath}: ${message}`)
  }
  return {
    status: "ok",
    path: registryPath,
    machines: parseRegistryText(text, registryPath),
  }
}

export function canonicalizeExistingPath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath)
  } catch {
    return undefined
  }
}

export function isProjectAllowedOnMachine(
  canonicalOriginalCheckout: string,
  machine: RemoteMachineConfig,
): boolean {
  if (machine.allowedProjects === "all") return true
  for (const allowed of machine.allowedProjects) {
    const canonicalAllowed = canonicalizeExistingPath(allowed)
    if (canonicalAllowed !== undefined && canonicalAllowed === canonicalOriginalCheckout) {
      return true
    }
  }
  return false
}
