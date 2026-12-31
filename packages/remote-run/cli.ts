#!/usr/bin/env node
// Run commands in a synced repository copy on another machine over SSH.

import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { runRemoteRun, type RemoteRunDeps } from "./index.ts"

async function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  await new Promise<void>(resolve => {
    const fallback = setTimeout(resolve, 250)
    stream.write("", () => {
      clearTimeout(fallback)
      resolve()
    })
  })
}

export async function runRemoteRunCli(
  argv: string[] = process.argv.slice(2),
  deps?: RemoteRunDeps,
): Promise<never> {
  const exitCode = await runRemoteRun(argv, deps)
  await flushStream(process.stdout)
  await flushStream(process.stderr)
  process.exit(exitCode)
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
  await runRemoteRunCli()
}
