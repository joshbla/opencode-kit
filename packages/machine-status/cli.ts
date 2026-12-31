#!/usr/bin/env node
// Fresh, service-independent machine load and process memory snapshot for agent
// coordination.

import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import {
  collectMachineStatus,
  formatMachineStatus,
  type MachineStatusDeps,
} from "./index.ts"

export const MACHINE_STATUS_USAGE = `Usage: machine-status [options]

Print a fresh, service-independent snapshot of machine memory, CPU load, and per-session process memory.

Options:
  -h, --help    Show this help message`

export async function runMachineStatusCli(
  deps?: MachineStatusDeps,
  argv: readonly string[] = process.argv.slice(2),
): Promise<never> {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write(`${MACHINE_STATUS_USAGE}\n`)
    process.exit(0)
  }
  const report = await collectMachineStatus(deps)
  const output = `${formatMachineStatus(report)}\n`
  await new Promise<void>(resolve => {
    const fallback = setTimeout(resolve, 250)
    process.stdout.write(output, () => {
      clearTimeout(fallback)
      resolve()
    })
  })
  process.exit(0)
}

function isMainModule(): boolean {
  const invoked = process.argv[1]
  if (invoked === undefined || invoked === "") return false
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMainModule()) {
  await runMachineStatusCli()
}
