import { CompileError, validateMachineManifest, type MachineManifest, type PackRegistry } from "./engine/index.ts"
import type { SiteMigration, SyncSite } from "./site.ts"

export const EXIT_OK = 0 as const
export const EXIT_ERROR = 1 as const
export const EXIT_MIGRATION_REQUIRED = 2 as const

export type MigrationOutcome =
  | { readonly status: "current"; readonly manifest: MachineManifest; readonly changed: false; readonly notes: readonly string[]; readonly newOptionalPacks: readonly string[] }
  | {
    readonly status: "migrated"
    readonly manifest: MachineManifest
    readonly changed: true
    readonly fromVersion: number
    readonly toVersion: number
    readonly notes: readonly string[]
    readonly newOptionalPacks: readonly string[]
  }
  | { readonly status: "migration-required"; readonly exitCode: 2; readonly reasons: readonly string[]; readonly guidance: readonly string[] }
export type MigrateOptions = {
  readonly site: SyncSite
  /** `knownPacks` from the last sync. Without it, no pack can be called new. */
  readonly previousKnownPacks?: readonly string[]
}

const CURRENT_VERSION = 1

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

function required(reasons: readonly string[], guidance: readonly string[]): MigrationOutcome {
  return { status: "migration-required", exitCode: EXIT_MIGRATION_REQUIRED, reasons, guidance }
}

/** Pack names the manifest uses that this checkout does not have, with where each appears. */
function missingPacks(raw: Record<string, unknown>, registry: PackRegistry): Map<string, string[]> {
  const missing = new Map<string, string[]>()
  const note = (id: string, place: string) => {
    if (registry.has(id)) return
    const places = missing.get(id)
    if (places === undefined) missing.set(id, [place])
    else places.push(place)
  }
  if (isObject(raw.packs)) for (const id of Object.keys(raw.packs)) note(id, `packs.${id}`)
  if (Array.isArray(raw.declinedPacks)) for (const id of raw.declinedPacks) if (typeof id === "string") note(id, "declinedPacks")
  return missing
}

function newPacks(manifest: MachineManifest, site: SyncSite, previous: readonly string[] | undefined): string[] {
  if (previous === undefined) return []
  const chosen = new Set([
    ...Object.keys(manifest.packs),
    ...manifest.declinedPacks,
    ...(manifest.preset === undefined || site.presets === undefined ? [] : Object.keys(site.presets.load(manifest.preset).packs)),
  ])
  return [...site.packs.values()]
    .filter(pack => pack.activation === "optional" && pack.platforms.includes(manifest.platform) && pack.surfaces.includes(manifest.surface)
      && !previous.includes(pack.id) && !chosen.has(pack.id))
    .map(pack => pack.id)
}

/**
 * Brings a machine.json up to the current schema. What needs a person's choice comes back as `migration-required`;
 * an ordinary mistake in the file throws, naming the field.
 */
export function migrateMachineManifest(raw: unknown, options: MigrateOptions): MigrationOutcome {
  const { site, previousKnownPacks } = options
  const registry = site.packs
  if (!isObject(raw)) {
    return required(["machine.json is not a JSON object."], ["Restore machine.json from a backup, or create it again with `oc-sync init`."])
  }
  const { schemaVersion } = raw
  if (typeof schemaVersion !== "number" || !Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
    return required(
      [`machine.json has ${schemaVersion === undefined ? "no schemaVersion" : `an invalid schemaVersion: ${JSON.stringify(schemaVersion)}`}.`],
      [`Compare the file with the machine.json reference. If it follows that format, set schemaVersion to ${CURRENT_VERSION}; otherwise create it again with \`oc-sync init\`.`],
    )
  }
  if (schemaVersion !== CURRENT_VERSION) {
    return required(
      [`machine.json uses schemaVersion ${schemaVersion}, but this checkout supports only ${CURRENT_VERSION}.`],
      ["Update this checkout to the version that wrote the file, then run `oc-sync apply` again.", "Do not lower schemaVersion by hand: settings this checkout does not know would be lost."],
    )
  }

  const migrated: SiteMigration = site.migrate === undefined ? { raw, notes: [], reasons: [], guidance: [], handledPacks: [] } : site.migrate(raw)
  const { preset } = migrated.raw
  const missing = missingPacks(migrated.raw, registry)
  const reasons: string[] = [...migrated.reasons]
  const guidance: string[] = [...migrated.guidance]
  for (const [id, places] of missing) {
    if (migrated.handledPacks.includes(id)) continue
    const where = places.join(" and ")
    reasons.push(previousKnownPacks?.includes(id) === true
      ? `Pack ${id} was removed or renamed since the last sync, but machine.json still names it in ${where}.`
      : `machine.json names the pack ${id} in ${where}, which this checkout does not have. It may be removed, renamed or misspelled.`)
    guidance.push(`Remove ${id} from ${where}, or replace it with its new name. Current packs: ${[...registry.keys()].join(", ")}.`)
  }
  const presetIDs = site.presets === undefined ? [] : site.presets.ids
  if (typeof preset === "string" && !presetIDs.includes(preset)) {
    reasons.push(`machine.json uses the preset ${preset}, which this checkout does not have.`)
    guidance.push(presetIDs.length === 0 ? "Remove preset and list every wanted pack under packs." : `Set preset to one of: ${presetIDs.join(", ")}. Or remove it and list every wanted pack under packs.`)
  }
  if (reasons.length > 0) return required(reasons, guidance)

  const manifest = validateMachineManifest(migrated.raw, site)
  const newOptionalPacks = newPacks(manifest, site, previousKnownPacks)
  const optionalNotes = newOptionalPacks.map(id => `New optional pack: ${id}. ${registry.get(id)!.description} Turn it on under packs, or list it in declinedPacks.`)
  if (migrated.notes.length > 0) {
    return {
      status: "migrated",
      manifest,
      changed: true,
      fromVersion: CURRENT_VERSION,
      toVersion: CURRENT_VERSION,
      newOptionalPacks,
      notes: [...migrated.notes, ...optionalNotes],
    }
  }
  return {
    status: "current", manifest, changed: false, newOptionalPacks,
    notes: optionalNotes,
  }
}

const DRIFT = /^Override .+ (?:expected .+ but the compiled configuration has .+; review it|has nothing at .+ to change)$/s

/** Whether an upstream change invalidated one of the machine's overrides, which only its owner can settle. */
export function isOverrideDriftError(error: unknown): boolean {
  return error instanceof CompileError && error.problems.some(problem => DRIFT.test(problem))
}
