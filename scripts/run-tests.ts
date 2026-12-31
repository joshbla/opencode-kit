import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { discoverTests, parseTestArgs, TEST_USAGE, type TestRun } from "./lib/test-discovery.ts"

const root = fileURLToPath(new URL("../", import.meta.url))
let options: TestRun
let files: string[]
try {
  options = parseTestArgs(process.argv.slice(2))
  files = discoverTests(root, options.tier, options.filters)
} catch (error) {
  console.error(`${error instanceof Error ? error.message : String(error)}\n\n${TEST_USAGE}`)
  process.exit(2)
}

if (options.list) console.log(files.join("\n"))
else {
  const child = spawn(process.execPath, ["--test", `--test-concurrency=${options.concurrency}`, `--test-timeout=${options.timeoutMs}`, ...files], { cwd: root, stdio: "inherit" })
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { child.kill(signal) })
  child.on("error", error => { console.error(error.message); process.exitCode = 1 })
  child.on("close", code => { process.exitCode = code === null ? 1 : code })
}
