import { parseJsonc } from "./jsonc.ts"
import { fail, objectFields, oneOf, PLATFORMS, SURFACES, text, type Platform, type Surface } from "./pack.ts"

export type Preset = {
  readonly description: string
  readonly platforms: readonly Platform[]
  readonly surface: Surface
  /** `true` takes a pack's defaults; an object sets options, which the compiler checks. */
  readonly packs: Readonly<Record<string, true | Readonly<Record<string, unknown>>>>
}
/** The presets a site offers. Without one, a machine.json may not name a preset. */
export type PresetSource = {
  readonly ids: readonly string[]
  readonly load: (id: string) => Preset
}

export function parsePreset(source: string, id: string): Preset {
  const at = `Preset ${id}`
  const input = objectFields(parseJsonc(source), at, ["description", "platforms", "surface", "packs"])
  const { platforms } = input
  if (!Array.isArray(platforms) || platforms.length === 0) fail(`${at}: platforms`, "must be a nonempty list")
  const packs = Object.entries(objectFields(input.packs, `${at}: packs`)).map(([pack, value]) =>
    [pack, value === true ? value : objectFields(value, `${at}: packs.${pack}`)] as const)
  return {
    description: text(input.description, `${at}: description`),
    platforms: platforms.map((item, index) => oneOf(PLATFORMS)(item, `${at}: platforms[${index}]`)),
    surface: oneOf(SURFACES)(input.surface, `${at}: surface`),
    packs: Object.fromEntries(packs),
  }
}
