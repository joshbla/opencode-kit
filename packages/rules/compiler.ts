// Pure four-layer instruction compiler and plain-markdown renderer.

import { createHash } from "node:crypto"
import { join } from "node:path"
import {
  projectGeneratedInstructions,
  renderPlainInstructions,
  serializeGeneratedInstructions,
  validateInstructionFragment,
  type InstructionFragment,
} from "@opencode-kit/core/instruction-fragments"
import { pathsOf, type CompiledMcpInventoryEntry, type MachineInventory } from "@opencode-kit/core/inventory"
import { loadRuleLayers, resolveLocalMachineRules } from "./sources.ts"

export type CompileInstructionsInput = {
  readonly coreFragments: readonly InstructionFragment[]
  readonly personalFragments: readonly InstructionFragment[]
  readonly compiledMachine: MachineInventory
  /** Contents of `machine-local.md`, or `null`/`undefined` when no `machine-local.md` exists. */
  readonly machineLocal?: string | null
  /** Contents of legacy `machine-rules.md` when no `machine-local.md` exists. */
  readonly legacyMachineRules?: string | null
  /** Source file paths that contributed to Layers 1 and 2 (for receipts/diagnostics). */
  readonly sources?: readonly string[]
  /** Local or legacy machine instruction file path, or `null` when none exists. */
  readonly machineSource?: string | null
}

export type InstructionBuild = {
  /** Full fenced generated `AGENTS.md` (LF-only, single trailing newline). */
  readonly text: string
  /** Canonical unfenced shared layers (Layers 1 + 2 + 3) for hashing and protocol-v1 export. */
  readonly sharedText: string
  /** Canonical unfenced machine layer (Layer 4) for hashing and protocol-v1 export. */
  readonly machineText: string
  readonly sharedSHA256: string
  readonly machineSHA256: string
  readonly installedSHA256: string
  readonly sources: readonly string[]
  readonly machineSource: string | null
  readonly legacyMode: boolean
  readonly bytes: { readonly full: number; readonly primary: number; readonly subagent: number }
  readonly fragments: readonly InstructionFragment[]
}

export type LoadAndCompileInstructionsOptions = {
  readonly rulesDir?: string
  readonly coreRulesDir?: string
  readonly personalRulesDir?: string
  readonly configDir: string
  readonly checkoutDir: string
  readonly compiledMachine: MachineInventory
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

function validateLayerFragments(
  fragments: readonly InstructionFragment[],
  expectedPrefix: string,
  layerName: string,
): InstructionFragment[] {
  return fragments.map(fragment => {
    const validated = validateInstructionFragment(fragment)
    if (!validated.id.startsWith(expectedPrefix)) {
      throw new Error(`${layerName} fragment "${validated.id}" must start with "${expectedPrefix}"`)
    }
    return validated
  })
}

function synthesizeEnvironmentFragment(compiledMachine: MachineInventory): InstructionFragment {
  const { target, requiredCliShims } = compiledMachine
  const native = pathsOf(target.platform)
  const lines: string[] = [
    "# Machine Environment",
    "",
    `- Platform: \`${target.platform}\` (\`${target.arch}\`, \`${target.surface}\`)`,
    `- Checkout directory: \`${target.checkoutDir}\``,
    `- OpenCode config directory: \`${target.paths.config}\``,
    `- OpenCode data directory: \`${target.paths.data}\``,
    `- OpenCode state directory: \`${target.paths.state}\``,
    `- Active CLI shims: ${requiredCliShims.length > 0 ? requiredCliShims.map(shim => `\`${shim}\``).join(", ") : "none"}`,
  ]
  if (requiredCliShims.includes("playwright-cli")) {
    const outputDir = native.join(target.paths.data, "browser-output", "playwright-cli", "<session>")
    lines.push(`- \`playwright-cli\` output directory: \`${outputDir}\``)
  }
  return validateInstructionFragment({
    id: "machine.environment",
    scope: "all",
    text: lines.join("\n"),
  })
}

function formatMcpInventoryLine(entry: CompiledMcpInventoryEntry): string {
  if (entry.prohibited) {
    const detail = entry.note !== undefined ? `${entry.text} ${entry.note}` : entry.text
    return `- \`${entry.id}\` — ${detail}`
  }
  const startupStatus = entry.startEnabled ? "enabled by default" : "disabled by default"
  const suffix = entry.note !== undefined ? ` ${entry.note}` : ""
  return `- \`${entry.id}\` (${startupStatus}) — ${entry.text}${suffix}`
}

function synthesizeMcpInventoryFragment(compiledMachine: MachineInventory): InstructionFragment {
  const { mcpInventory } = compiledMachine
  const lines: string[] = ["## Configured MCPs", ""]
  if (mcpInventory.length === 0) {
    lines.push("No MCP servers are configured on this machine.")
  } else {
    lines.push(
      "Entries below are configured on this machine. Startup status (`enabled by default` vs `disabled by default`) indicates whether a server connects automatically at launch; actual availability in a turn still depends on current connectivity and the active agent's permissions.",
      "",
      ...mcpInventory.map(formatMcpInventoryLine),
    )
  }
  return validateInstructionFragment({
    id: "machine.mcps",
    scope: "all",
    text: lines.join("\n"),
  })
}

function synthesizeMcpProhibitionsFragment(compiledMachine: MachineInventory): InstructionFragment | null {
  const prohibited = compiledMachine.mcpInventory.filter(entry => entry.prohibited)
  if (prohibited.length === 0) return null
  const lines: string[] = [
    "## Prohibited MCPs",
    "",
    ...prohibited.map(formatMcpInventoryLine),
  ]
  return validateInstructionFragment({
    id: "machine.prohibitions",
    scope: "all",
    text: lines.join("\n"),
  })
}

/**
 * Pure four-layer instruction compiler:
 * - Layer 1: `core.*`
 * - Layer 2: `personal.*`
 * - Layer 3: enabled pack fragments (`pack.<pack>.<fragment>`)
 * - Layer 4: `machine.legacy` (transitional mode when legacy `machine-rules.md` is present and no `machine-local.md`,
 *   plus `machine.prohibitions` if any configured MCP is explicitly marked `prohibited: true`)
 *   OR synthesized `machine.environment`, `machine.mcps`, and optional `machine.local`.
 */
export function compileInstructions(input: CompileInstructionsInput): InstructionBuild {
  const core = validateLayerFragments(input.coreFragments, "core.", "Layer 1 (core)")
  const personal = validateLayerFragments(input.personalFragments, "personal.", "Layer 2 (personal)")
  const packs = validateLayerFragments(input.compiledMachine.instructionFragments, "pack.", "Layer 3 (pack)")
  const sharedFragments: readonly InstructionFragment[] = [...core, ...personal, ...packs]

  const hasLocalFile = typeof input.machineLocal === "string"
  const hasLegacyRules = typeof input.legacyMachineRules === "string" && input.legacyMachineRules.trim() !== ""
  const legacyMode = !hasLocalFile && hasLegacyRules

  const machineFragments: InstructionFragment[] = []
  if (legacyMode) {
    machineFragments.push(validateInstructionFragment({
      id: "machine.legacy",
      scope: "all",
      text: input.legacyMachineRules!,
    }))
    const prohibitions = synthesizeMcpProhibitionsFragment(input.compiledMachine)
    if (prohibitions !== null) {
      machineFragments.push(prohibitions)
    }
  } else {
    machineFragments.push(synthesizeEnvironmentFragment(input.compiledMachine))
    machineFragments.push(synthesizeMcpInventoryFragment(input.compiledMachine))
    if (hasLocalFile && input.machineLocal.trim() !== "") {
      machineFragments.push(validateInstructionFragment({
        id: "machine.local",
        scope: "all",
        text: input.machineLocal,
      }))
    }
  }

  const fragments: readonly InstructionFragment[] = [...sharedFragments, ...machineFragments]
  const text = serializeGeneratedInstructions(fragments)
  const sharedText = renderPlainInstructions(sharedFragments, "full")
  const machineText = renderPlainInstructions(machineFragments, "full")

  const primaryText = projectGeneratedInstructions(text, "primary").text
  const subagentText = projectGeneratedInstructions(text, "subagent").text

  return {
    text,
    sharedText,
    machineText,
    sharedSHA256: sha256Text(sharedText),
    machineSHA256: sha256Text(machineText),
    installedSHA256: sha256Text(text),
    sources: input.sources === undefined ? [] : [...input.sources],
    machineSource: input.machineSource ?? null,
    legacyMode,
    bytes: {
      full: Buffer.byteLength(text, "utf8"),
      primary: Buffer.byteLength(primaryText, "utf8"),
      subagent: Buffer.byteLength(subagentText, "utf8"),
    },
    fragments,
  }
}

/**
 * Renders clean, unfenced plain Markdown from an `InstructionBuild` or fragment list for
 * Antigravity protocol-v1 export, stripping all fragment comment fences while preserving
 * all behavioral content (all scopes).
 */
export function renderUnfencedInstructions(
  source: Pick<InstructionBuild, "fragments"> | readonly InstructionFragment[],
): string {
  const fragments = Array.isArray(source) ? source : (source as Pick<InstructionBuild, "fragments">).fragments
  return renderPlainInstructions(fragments, "full")
}

/** Loads Layer 1/2 rules and local/legacy machine rules from disk and compiles the four-layer instruction build. */
export function loadAndCompileInstructions(options: LoadAndCompileInstructionsOptions): InstructionBuild {
  const rulesDir = options.rulesDir !== undefined ? options.rulesDir : join(options.checkoutDir, "rules")
  const coreRulesDir = options.coreRulesDir !== undefined ? options.coreRulesDir : join(rulesDir, "core")
  const personalRulesDir = options.personalRulesDir !== undefined ? options.personalRulesDir : join(rulesDir, "personal")
  const layers = loadRuleLayers({ coreRulesDir, personalRulesDir })
  const local = resolveLocalMachineRules(options.configDir, options.checkoutDir)
  return compileInstructions({
    coreFragments: layers.coreFragments,
    personalFragments: layers.personalFragments,
    compiledMachine: options.compiledMachine,
    machineLocal: local.kind === "local" ? local.text : null,
    legacyMachineRules: local.kind === "legacy" ? local.text : null,
    sources: [...layers.coreSources, ...layers.personalSources],
    machineSource: local.path,
  })
}
