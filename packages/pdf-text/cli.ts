#!/usr/bin/env node
// Page-bounded PDF metadata and text for agents.

import { realpathSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { currentEnvironment, PdfTextError, pdfText, USAGE, UsageError } from "./index.ts"

export async function runPdfTextCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  try {
    process.stdout.write(`${await pdfText(argv, currentEnvironment())}\n`)
  } catch (error) {
    if (!(error instanceof PdfTextError)) throw error
    const usage = error instanceof UsageError ? `\n\n${USAGE}` : ""
    process.stderr.write(`pdf-text: ${error.message}${usage}\n`)
    process.exitCode = error instanceof UsageError ? 2 : 1
  }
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
  await runPdfTextCli()
}
