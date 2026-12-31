// Pure structural machine/MCP inventory contracts shared by `@opencode-kit/config` and `@opencode-kit/rules`.
import { posix, win32 } from "node:path"
import type { InstructionFragment } from "./instruction-fragments.ts"
import type { XdgPaths } from "./runtime.ts"

export const PLATFORMS = ["darwin", "linux", "win32"] as const
export type Platform = (typeof PLATFORMS)[number]

export const ARCHITECTURES = ["arm64", "x64"] as const
export type Architecture = (typeof ARCHITECTURES)[number]

export const SURFACES = ["desktop", "headless"] as const
export type Surface = (typeof SURFACES)[number]

/** Path module matching a target operating system rather than the current host. */
export const pathsOf = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix)

export type CompiledMachineTarget = {
  readonly label: string
  readonly platform: Platform
  readonly arch: Architecture
  readonly surface: Surface
  readonly checkoutDir: string
  readonly homeDir: string
  readonly paths: XdgPaths
}

export type CompiledMcpInventoryEntry = {
  readonly id: string
  readonly pack: string
  readonly startEnabled: boolean
  readonly text: string
  readonly prohibited: boolean
  readonly note?: string
}

/** Structural slice of a compiled machine required by the instruction compiler. */
export type MachineInventory = {
  readonly target: CompiledMachineTarget
  readonly requiredCliShims: readonly string[]
  readonly instructionFragments: readonly InstructionFragment[]
  readonly mcpInventory: readonly CompiledMcpInventoryEntry[]
}
