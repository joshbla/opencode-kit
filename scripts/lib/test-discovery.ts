import { readdirSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join, relative, sep } from "node:path"
import { parseArgs } from "node:util"

export type Tier = "unit" | "system" | "all"
export type TestRun = { tier: Tier; filters: string[]; concurrency: number; timeoutMs: number; list: boolean }

/** Folders searched for tests. Every `*.test.ts` below them belongs to exactly one tier. */
export const TEST_ROOTS = ["packages", "scripts"] as const

export const TEST_USAGE = `Usage: node scripts/run-tests.ts --tier unit|system|all [--concurrency N] [--timeout ms] [--list] [path prefix...]
  unit    *.test.ts: no external programs, installed patches or network
  system  *.system.test.ts: external programs, native helpers, installed packages, real process trees`

export function tierOf(file: string): "unit" | "system" | undefined {
  if (file.endsWith(".system.test.ts")) return "system"
  return file.endsWith(".test.ts") ? "unit" : undefined
}

/** Repository-relative test files with forward slashes, sorted, so every platform runs the same list. */
export function discoverTests(root: string, tier: Tier, filters: readonly string[] = []): string[] {
  const files: string[] = []
  const visit = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else {
        const found = tierOf(entry.name)
        if (found !== undefined && (tier === "all" || tier === found)) files.push(relative(root, path).split(sep).join("/"))
      }
    }
  }
  const present = new Set(readdirSync(root))
  for (const name of TEST_ROOTS) if (present.has(name)) visit(join(root, name))
  const prefixes = filters.map(filter => filter.replaceAll("\\", "/").replace(/^\.\//, ""))
  const unmatched = prefixes.filter(prefix => !files.some(file => file.startsWith(prefix)))
  if (unmatched.length > 0) throw new Error(`No ${tier} tests start with: ${unmatched.join(", ")}`)
  const selected = prefixes.length === 0 ? files : files.filter(file => prefixes.some(prefix => file.startsWith(prefix)))
  if (selected.length === 0) throw new Error(`No ${tier} tests found in ${root}`)
  return selected.sort()
}

function positiveInteger(flag: string, value: string): number {
  if (!/^[1-9]\d*$/.test(value)) throw new Error(`${flag} needs a positive whole number, got ${value}`)
  return Number(value)
}

export function parseTestArgs(argv: readonly string[], cores = availableParallelism()): TestRun {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { tier: { type: "string" }, concurrency: { type: "string" }, timeout: { type: "string" }, list: { type: "boolean" } },
  })
  const { tier } = values
  if (tier !== "unit" && tier !== "system" && tier !== "all") throw new Error(`--tier must be unit, system or all, got ${tier === undefined ? "nothing" : tier}`)
  // System tests start process trees of their own, so fewer files run at once.
  const limit = tier === "unit" ? 8 : 4
  return {
    tier,
    filters: positionals,
    concurrency: values.concurrency === undefined ? Math.min(limit, Math.max(1, cores - 1)) : positiveInteger("--concurrency", values.concurrency),
    timeoutMs: values.timeout === undefined ? (tier === "unit" ? 60_000 : 120_000) : positiveInteger("--timeout", values.timeout),
    list: values.list === true,
  }
}
