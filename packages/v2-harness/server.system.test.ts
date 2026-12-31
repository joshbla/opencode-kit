// Tier 2 POSIX process-group and shell-stub integration test for `@opencode-kit/v2-harness`.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { basicAuthToken, startV2Server } from "./index.ts"

test("startV2Server keeps disposable server in the probe's process group on POSIX and redacts Basic auth tokens in logs", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-stub-bin-"))
  const jsStub = join(dir, "stub.mjs")
  const binStub = join(dir, "opencode-cli")
  await writeFile(
    jsStub,
    `import { createServer } from "node:http"
if (process.argv.includes("--version")) {
  console.log("opencode v2.7.0")
  process.exit(0)
}
const pw = process.env.OPENCODE_PASSWORD || ""
const basic = Buffer.from("opencode:" + pw).toString("base64")
const srv = createServer((req, res) => {
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify({ data: [] }))
})
srv.listen(0, "127.0.0.1", () => {
  const addr = srv.address()
  console.log("listening on http://127.0.0.1:" + addr.port)
  console.error("WARN level=WARN auth=Basic " + basic + " raw=" + pw)
})
process.on("SIGTERM", () => srv.close(() => process.exit(0)))
`,
    "utf8",
  )
  await writeFile(binStub, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(jsStub)} "$@"\n`, "utf8")
  await chmod(binStub, 0o755)

  const server = await startV2Server({
    name: "stub-pgid",
    binaryPath: binStub,
    failureLogDir: dir,
  })
  try {
    assert.ok(server.pid !== undefined)
    const ownPgid = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim()
    const childPgid = execFileSync("ps", ["-o", "pgid=", "-p", String(server.pid)], { encoding: "utf8" }).trim()
    assert.equal(childPgid, ownPgid, "Disposable server must stay in the probe's process group so group SIGKILL cleans it up")

    const basic = basicAuthToken(server.password)
    const logPath = await server.persistLog("stub-redaction")
    const persisted = await readFile(logPath, "utf8")
    assert.ok(!persisted.includes(server.password), "Persisted log leaked raw password")
    assert.ok(!persisted.includes(basic), "Persisted log leaked base64 Basic token")
    assert.ok(persisted.includes("[redacted]"))
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test("stop reports a graceful exit and a forced kill", { skip: process.platform === "win32" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "harness-stop-"))
  const binary = join(dir, "opencode-cli")
  await writeFile(binary, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("2.7.0"); process.exit(0) }
if (process.env.PATH.includes("ignore-sigterm")) process.on("SIGTERM", () => {})
const server = require("node:http").createServer()
server.listen(0, "127.0.0.1", () => console.log("http://127.0.0.1:" + server.address().port))
`, "utf8")
  await chmod(binary, 0o755)
  const server = await startV2Server({ name: "stub-stop", binaryPath: binary, terminateGraceMs: 200, failureLogDir: dir })
  try {
    assert.equal(await server.stop(), true)
    await server.start()
    assert.equal(await server.stop({ force: true }), false)
    server.env.PATH += ":/ignore-sigterm"
    await server.start()
    assert.equal(await server.stop(), false)
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
