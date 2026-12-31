import type { BaseConfig } from "./base.ts"
import type { PackRegistry, Platform } from "./pack.ts"
import type { PresetSource } from "./presets.ts"

/** Checks and expands the `accounts` section of machine.json. The engine passes the results through without reading them. */
export type AccountsEngine = {
  /** Returns the resolved section, or throws. Validating the result again must return an equal one. */
  readonly validate: (input: unknown, platform: Platform) => unknown
  /** What packs receive as `context.accounts`. */
  readonly synthesize: (accounts: unknown, platform: Platform) => unknown
}

/** Everything the compiler takes from a site. */
export type EngineSite = {
  readonly baseConfig: BaseConfig
  readonly packs: PackRegistry
  readonly presets?: PresetSource
  readonly accounts?: AccountsEngine
  /** Additional site-private plugin ID -> relative package path entries beyond public core plugins. */
  readonly pluginPaths?: Readonly<Record<string, string>>
  /** Directory containing the public toolkit (`packages/`, `skills/`, `rules/core/`). Defaults to `checkoutDir`. */
  readonly toolkitDir?: (checkoutDir: string) => string
}
