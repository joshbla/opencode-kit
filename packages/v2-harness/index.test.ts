// Pure Tier 1 unit tests for `@opencode-kit/v2-harness`: zero external binaries, zero live V2 server.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, request as httpRequest, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { inspect } from "node:util"
import {
  basicAuthToken,
  createHarnessClient,
  filterFailureLogs,
  formatFailureReport,
  HarnessHttpError,
  isWarnOrErrorLogLine,
  openRouterProviderConfig,
  persistFailureLog,
  redactSecrets,
  resolveV2Binary,
  sandboxHostEnvironment,
  signalChild,
  SseParser,
  startMockProvider,
  type SseEvent,
} from "./index.ts"

test("SseParser handles partial chunks, CRLF, comments, multi-line data, and event names", () => {
  const events: SseEvent[] = []
  const parser = new SseParser(event => events.push(event))

  parser.feed(": heartbeat\r\n\r\n")
  parser.feed('data: {"type":"server.connected","data":{"stream":"s1"}}\n\n')
  parser.feed('id: evt_1\nevent: custom.ping\ndata: {"value":')
  parser.feed('42}\r\n\r\n')
  parser.feed('data: [DONE]\n\n')
  parser.feed('data: {"type":"session.idle",\ndata: "data":{"sessionID":"ses_1"}}')
  parser.flush()

  assert.deepEqual(events, [
    { type: "server.connected", data: { stream: "s1" } },
    { id: "evt_1", type: "custom.ping", value: 42 },
    { type: "session.idle", data: { sessionID: "ses_1" } },
  ])
})

test("HarnessClient speaks direct loopback HTTP, Basic auth, headers, and all typed routes", async () => {
  const seen: { method: string; url: string; auth?: string; dir?: string; body?: unknown }[] = []
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = raw === "" ? undefined : JSON.parse(raw)
    seen.push({
      method: req.method!,
      url: req.url!,
      auth: req.headers.authorization,
      dir: typeof req.headers["x-opencode-directory"] === "string" ? req.headers["x-opencode-directory"] : undefined,
      body,
    })

    if (req.url === "/api/session" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { id: "ses_abc", location: { directory: "/repo" }, time: {} } }))
      return
    }
    if (req.url === "/api/session/ses_abc/revert/stage" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { messageID: "msg_1" } }))
      return
    }
    if (req.url === "/api/debug/location" && req.method === "DELETE") {
      res.writeHead(204).end()
      return
    }
    if (req.url === "/api/location/reload" && req.method === "POST") {
      res.writeHead(204).end()
      return
    }
    if (req.url === "/api/rpc/demo/ping" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ output: { pong: true } }))
      return
    }
    if (req.url === "/api/session/ses_conflict/prompt" && req.method === "POST") {
      res.writeHead(409, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: "secret-pw leaked" }))
      return
    }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: [] }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const addr = server.address()
  assert.ok(addr !== null && typeof addr !== "string")

  const client = createHarnessClient({
    url: `http://127.0.0.1:${addr.port}`,
    directory: "/repo",
    password: "secret-pw",
    redact: text => text.replaceAll("secret-pw", "[redacted]"),
  })

  try {
    const created = await client.session.create({ title: "Demo" })
    assert.equal(created.id, "ses_abc")
    assert.deepEqual(await client.session.revert.stage("ses_abc", { messageID: "msg_1", files: false }), { messageID: "msg_1" })
    await client.debug.location.evict({ directory: "/other" })
    await client.config.reload()
    assert.deepEqual(await client.rpc.call("demo", "ping", { ok: 1 }), { pong: true })
    assert.deepEqual(await client.plugin.list(), [])
    assert.deepEqual(await client.model.list(), [])

    await assert.rejects(
      client.session.prompt("ses_conflict", { text: "x" }),
      (error: unknown) => {
        assert.ok(error instanceof HarnessHttpError)
        assert.equal(error.status, 409)
        assert.match(error.message, /HTTP 409/)
        assert.ok(!error.message.includes("secret-pw"))
        assert.ok(error.message.includes("[redacted]"))
        return true
      },
    )

    const expectedAuth = `Basic ${Buffer.from("opencode:secret-pw").toString("base64")}`
    assert.equal(seen[0].auth, expectedAuth)
    assert.equal(seen[0].dir, "/repo")
    assert.equal(seen[2].dir, "/other")
    assert.equal(seen[2].method, "DELETE")
    assert.equal(seen[2].url, "/api/debug/location")
    assert.equal(seen[3].url, "/api/location/reload")
    assert.deepEqual(seen[4].body, { input: { ok: 1 } })
  } finally {
    client.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("HarnessClient waitForEvent and event-driven waitForIdle wake immediately on SSE events and reconcile pre-settled state", async () => {
  let sseRes: ServerResponse | undefined
  let sessionState: Record<string, unknown> = {
    id: "ses_1",
    location: { directory: "/repo" },
    outcome: undefined,
    time: { idle: 100 },
  }
  let getCount = 0

  const server = createServer((req, res) => {
    if (req.url === "/api/event") {
      sseRes = res
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: { stream: "s1" } })}\n\n`)
      return
    }
    if (req.url === "/api/session/ses_1" && req.method === "GET") {
      getCount++
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: sessionState }))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const addr = server.address()
  assert.ok(addr !== null && typeof addr !== "string")

  const client = createHarnessClient({
    url: `http://127.0.0.1:${addr.port}`,
    directory: "/repo",
  })

  try {
    // 1. Event-driven waitForIdle wakes as soon as session.execution.succeeded arrives (no 100ms polling storm).
    const waiting = client.waitForIdle("ses_1", { since: 100, expectOutcome: "succeeded", timeoutMs: 5_000 })
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.ok(sseRes !== undefined, "SSE stream should have connected")
    const getsBeforeEvent = getCount
    sessionState = { id: "ses_1", location: { directory: "/repo" }, outcome: "succeeded", time: { idle: 200 } }
    sseRes.write(`data: ${JSON.stringify({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } })}\n\n`)
    const settled = await waiting
    assert.equal(settled.outcome, "succeeded")
    assert.equal(settled.time.idle, 200)
    assert.ok(getCount <= getsBeforeEvent + 2, `Expected event-driven settle, saw ${getCount} GET calls`)

    // 2. Pre-settled reconciliation: if idle already advanced before waitForIdle is called, resolves in 1 GET.
    const countBeforeReconcile = getCount
    const immediate = await client.waitForIdle("ses_1", { since: 100, expectOutcome: "succeeded", timeoutMs: 5_000 })
    assert.equal(immediate.time.idle, 200)
    assert.equal(getCount, countBeforeReconcile + 1)

    // 3. waitForEvent resolves for custom RPC events (and supports includeBuffered).
    sseRes.write(`data: ${JSON.stringify({ type: "rpc.session-handoff.opened", data: { sessionID: "ses_2" } })}\n\n`)
    const evt = await client.waitForEvent(e => e.type === "rpc.session-handoff.opened", { includeBuffered: true, timeoutMs: 2_000 })
    assert.equal(evt.data?.sessionID, "ses_2")
  } finally {
    client.close()
    sseRes?.end()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("failure-first WARN+ log formatter puts assertion first, strips INFO watcher noise, redacts secrets, and persists full log", async () => {
  const secret = "tok_super_secret_123"
  const rawLogs = [
    `INFO  2026-01-01 level=INFO message="watcher started" path=/tmp/a`,
    `INFO  2026-01-01 level=INFO message="watcher started" path=/tmp/b`,
    `WARN  2026-01-01 level=WARN plugin=demo message="retry token=${secret}"`,
    `ERROR 2026-01-01 level=ERROR plugin=demo message="boom"`,
  ].join("\n")

  assert.equal(isWarnOrErrorLogLine(rawLogs.split("\n")[0]), false)
  assert.equal(isWarnOrErrorLogLine(rawLogs.split("\n")[2]), true)
  assert.equal(isWarnOrErrorLogLine(rawLogs.split("\n")[3]), true)
  assert.equal(redactSecrets(`pw=${secret}`, [secret]), "pw=[redacted]")

  const filtered = filterFailureLogs(rawLogs, { secrets: [secret] })
  assert.ok(!filtered.includes("watcher started"))
  assert.ok(!filtered.includes(secret))
  assert.ok(filtered.includes("[redacted]"))
  assert.equal(filtered.split("\n").length, 2)

  const dir = await mkdtemp(join(tmpdir(), "harness-log-test-"))
  try {
    const logPath = await persistFailureLog(rawLogs, { label: "demo smoke", secrets: [secret], directory: dir })
    const persisted = await readFile(logPath, "utf8")
    assert.ok(persisted.includes("watcher started"), "Persisted log must retain full INFO lines")
    assert.ok(!persisted.includes(secret), "Persisted log must redact secrets")

    const error = new assert.AssertionError({ message: "Expected 2 requests, got 1" })
    const report = formatFailureReport(error, rawLogs, { label: "demo", logFile: logPath, secrets: [secret] })
    const assertionIndex = report.indexOf("Expected 2 requests, got 1")
    const logsIndex = report.indexOf("--- Filtered server logs [demo] (WARN/ERROR) ---")
    const pathIndex = report.indexOf(`Full server log saved to: ${logPath}`)
    assert.ok(assertionIndex >= 0 && assertionIndex < logsIndex, "Failing assertion must appear BEFORE filtered logs")
    assert.ok(logsIndex < pathIndex, "Persisted full log path must appear after filtered logs")
    assert.ok(!report.includes("watcher started"), "Formatted report must not dump INFO watcher chatter")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("startMockProvider streams text & tool calls, declines OpenRouter /models/user, and enforces request budget", async () => {
  const provider = await startMockProvider({
    name: "unit-mock",
    maxRequests: 2,
    handler: req => {
      if (req.text.includes("CALL_TOOL")) {
        return {
          toolCalls: [{ name: "read", arguments: { path: "/tmp/file.txt" } }],
          usage: { promptTokens: 500, cachedTokens: 250 },
        }
      }
      return { content: "HELLO_MOCK", usage: { promptTokens: 120, completionTokens: 8 } }
    },
  })

  try {
    const declined = await fetch(`${provider.url}/models/user`)
    assert.equal(declined.status, 404)

    const r1 = await fetch(`${provider.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "hi" }], tools: [{ name: "read" }] }),
    })
    assert.equal(r1.status, 200)
    const sse1 = await r1.text()
    assert.match(sse1, /"content":"HELLO_MOCK"/)
    assert.match(sse1, /"finish_reason":"stop"/)
    assert.match(sse1, /data: \[DONE\]/)

    const r2 = await fetch(`${provider.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "CALL_TOOL" }], tools: [{ name: "read" }] }),
    })
    assert.equal(r2.status, 200)
    const sse2 = await r2.text()
    assert.match(sse2, /"name":"read"/)
    assert.match(sse2, /"finish_reason":"tool_calls"/)
    assert.match(sse2, /"cached_tokens":250/)
    assert.equal(provider.requests.length, 2)
    provider.assertNoFailures()

    // Third request exceeds budget of 2.
    const r3 = await fetch(`${provider.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m1", messages: [{ role: "user", content: "overflow" }], tools: [] }),
    })
    assert.equal(r3.status, 500)
    assert.equal(provider.failures.length, 1)
    assert.match(provider.failures[0].message, /exceeded its request budget/)

    const cfg = openRouterProviderConfig(provider.url, "mock-id", { contextLimit: 50_000 })
    assert.equal((cfg.openrouter as { options: { baseURL: string } }).options.baseURL, provider.url)
  } finally {
    await provider.close()
  }
})

test("resolveV2Binary resolves across darwin, linux, win32, and fails closed on missing overrides", () => {
  // Explicit V2_TEST_BINARY_PATH
  assert.equal(
    resolveV2Binary({
      env: { V2_TEST_BINARY_PATH: "/custom/opencode-cli" },
      platform: "linux",
      isExecutable: p => p === "/custom/opencode-cli",
    }),
    "/custom/opencode-cli",
  )
  assert.throws(
    () => resolveV2Binary({
      env: { V2_TEST_BINARY_PATH: "/missing/opencode-cli", PATH: "/usr/bin" },
      platform: "linux",
      isExecutable: p => p === "/usr/bin/opencode-cli",
    }),
    /V2_TEST_BINARY_PATH/,
  )

  // Explicit V2_TEST_APP_PATH on macOS
  assert.equal(
    resolveV2Binary({
      env: { V2_TEST_APP_PATH: "/Users/test/Apps/OpenCode.app" },
      platform: "darwin",
      isExecutable: p => p === "/Users/test/Apps/OpenCode.app/Contents/Resources/opencode-cli",
    }),
    "/Users/test/Apps/OpenCode.app/Contents/Resources/opencode-cli",
  )
  assert.throws(
    () => resolveV2Binary({
      env: { V2_TEST_APP_PATH: "/Missing.app" },
      platform: "darwin",
      isExecutable: () => false,
    }),
    /V2_TEST_APP_PATH/,
  )

  // Default macOS .app bundle
  assert.equal(
    resolveV2Binary({
      env: {},
      platform: "darwin",
      isExecutable: p => p === "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
    }),
    "/Applications/OpenCode.app/Contents/Resources/opencode-cli",
  )

  // Linux PATH lookup
  assert.equal(
    resolveV2Binary({
      env: { PATH: "/opt/bin:/usr/local/bin" },
      platform: "linux",
      isExecutable: p => p === "/usr/local/bin/opencode-cli",
    }),
    "/usr/local/bin/opencode-cli",
  )

  // Windows PATH lookup (.exe) using win32 path joining and ";" delimiter regardless of host OS
  assert.equal(
    resolveV2Binary({
      env: { PATH: "C:\\Tools;C:\\OpenCode" },
      platform: "win32",
      isExecutable: p => p === "C:\\Tools\\opencode-cli.exe",
    }),
    "C:\\Tools\\opencode-cli.exe",
  )
  assert.equal(
    resolveV2Binary({
      env: { Path: "C:\\Tools;C:\\OpenCode" },
      platform: "win32",
      isExecutable: p => p === "C:\\OpenCode\\opencode.exe",
    }),
    "C:\\OpenCode\\opencode.exe",
  )
  // Windows prefers the bundled Desktop opencode-cli.exe under LOCALAPPDATA over PATH
  assert.equal(
    resolveV2Binary({
      env: {
        LocalAppData: "C:\\Users\\alice\\AppData\\Local",
        Path: "C:\\Tools",
      },
      platform: "win32",
      isExecutable: p =>
        p === "C:\\Users\\alice\\AppData\\Local\\Programs\\@opencode-aidesktop\\opencode-cli.exe"
        || p === "C:\\Tools\\opencode.exe",
    }),
    "C:\\Users\\alice\\AppData\\Local\\Programs\\@opencode-aidesktop\\opencode-cli.exe",
  )

  // Fail closed when nothing matches
  assert.throws(
    () => resolveV2Binary({ env: { PATH: "/empty" }, platform: "linux", isExecutable: () => false }),
    /Could not locate an OpenCode V2 binary/,
  )
})

test("HarnessHttpError recursively redacts json and util.inspect never leaks raw or base64 Basic credentials", async () => {
  const password = "super-secret-password-987"
  const basic = basicAuthToken(password)
  const extraSecret = "tok_nested_secret_456"

  const server = createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" })
    res.end(JSON.stringify({
      error: `Unauthorized for ${password}`,
      headers: { authorization: `Basic ${basic}` },
      nested: [{ token: extraSecret, detail: `Basic ${basic} / ${password}` }],
    }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const addr = server.address()
  assert.ok(addr !== null && typeof addr !== "string")

  const client = createHarnessClient({
    url: `http://127.0.0.1:${addr.port}`,
    directory: "/repo",
    password,
    redact: text => redactSecrets(text, [extraSecret]),
  })

  try {
    await assert.rejects(
      client.plugin.list(),
      (error: unknown) => {
        assert.ok(error instanceof HarnessHttpError)
        const inspected = inspect(error, { depth: 10 })
        assert.ok(!inspected.includes(password), `util.inspect leaked raw password: ${inspected}`)
        assert.ok(!inspected.includes(basic), `util.inspect leaked base64 Basic token: ${inspected}`)
        assert.ok(!inspected.includes(extraSecret), `util.inspect leaked nested secret: ${inspected}`)
        assert.ok(inspected.includes("[redacted]"))
        assert.deepEqual(error.json, {
          error: "Unauthorized for [redacted]",
          headers: { authorization: "Basic [redacted]" },
          nested: [{ token: "[redacted]", detail: "Basic [redacted] / [redacted]" }],
        })
        return true
      },
    )
  } finally {
    client.close()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("HarnessClient recovers from clean SSE EOF mid-wait, rejects on client.close(), and honors pre-aborted signals", async () => {
  let sseConnections = 0
  const openStreams = new Set<ServerResponse>()
  let sessionState: Record<string, unknown> = {
    id: "ses_eof",
    location: { directory: "/repo" },
    outcome: undefined,
    time: { idle: 10 },
  }

  const server = createServer((req, res) => {
    if (req.url === "/api/event") {
      sseConnections++
      const conn = sseConnections
      openStreams.add(res)
      res.once("close", () => openStreams.delete(res))
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write(`data: ${JSON.stringify({ type: "server.connected", data: { conn } })}\n\n`)
      if (conn === 1) {
        // Clean EOF mid-wait before the waited-for event arrives.
        setTimeout(() => res.end(), 30)
      } else if (conn === 2) {
        // Deliver the event after the client automatically reconnects.
        setTimeout(() => {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify({ type: "custom.after-eof", data: { conn } })}\n\n`)
          }
        }, 30)
      }
      return
    }
    if (req.url === "/api/session/ses_eof" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: sessionState }))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const addr = server.address()
  assert.ok(addr !== null && typeof addr !== "string")

  const client = createHarnessClient({
    url: `http://127.0.0.1:${addr.port}`,
    directory: "/repo",
  })

  try {
    // 1. Pre-aborted AbortSignal rejects immediately without connecting.
    const aborted = new AbortController()
    aborted.abort(new Error("already cancelled"))
    await assert.rejects(
      client.waitForEvent(() => true, { signal: aborted.signal, timeoutMs: 5_000 }),
      /already cancelled/,
    )
    await assert.rejects(
      client.waitForIdle("ses_eof", { since: 10, signal: aborted.signal, timeoutMs: 5_000 }),
      /already cancelled/,
    )
    assert.equal(sseConnections, 0, "Pre-aborted waits must not open an SSE stream")

    // 2. Clean SSE EOF mid-wait automatically reconnects and delivers the event.
    const received = await client.waitForEvent(
      event => event.type === "custom.after-eof",
      { timeoutMs: 3_000, label: "post-EOF event" },
    )
    assert.equal(received.data?.conn, 2)
    assert.equal(sseConnections, 2)

    // 3. client.close() rejects pending waitForEvent and waitForIdle immediately.
    const pendingEvent = client.waitForEvent(event => event.type === "never.arrives", { timeoutMs: 10_000 })
    const pendingIdle = client.waitForIdle("ses_eof", { since: 10, timeoutMs: 10_000 })
    await new Promise(resolve => setTimeout(resolve, 30))
    const closedAt = Date.now()
    client.close()
    await assert.rejects(pendingEvent, /HarnessClient closed/)
    await assert.rejects(pendingIdle, /HarnessClient closed/)
    assert.ok(Date.now() - closedAt < 1_000, "client.close() must reject pending waits immediately")
  } finally {
    client.close()
    for (const stream of openStreams) {
      if (!stream.writableEnded) stream.end()
    }
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("startMockProvider assigns unique IDs and indices to concurrent chunked requests", async () => {
  const provider = await startMockProvider({
    name: "concurrent-mock",
    maxRequests: 20,
    handler: req => ({ content: `reply:${req.id}:${req.index}` }),
  })

  try {
    const sendChunked = (tag: string, delayMs: number) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          `${provider.url}/chat/completions`,
          { method: "POST", headers: { "content-type": "application/json" } },
          res => {
            let body = ""
            res.setEncoding("utf8")
            res.on("data", chunk => { body += chunk })
            res.once("end", () => resolve({ status: res.statusCode ?? 0, body }))
            res.once("error", reject)
          },
        )
        req.once("error", reject)
        const payload = JSON.stringify({ model: "m1", messages: [{ role: "user", content: tag }], tools: [{ name: "read" }] })
        const split = Math.floor(payload.length / 2)
        req.write(payload.slice(0, split))
        setTimeout(() => req.end(payload.slice(split)), delayMs)
      })

    // First request finishes its body LAST so mutable sequence would collide without synchronous capture.
    const responses = await Promise.all([
      sendChunked("req-a", 60),
      sendChunked("req-b", 40),
      sendChunked("req-c", 20),
      sendChunked("req-d", 10),
      sendChunked("req-e", 0),
    ])

    for (const res of responses) assert.equal(res.status, 200)
    provider.assertNoFailures()
    assert.equal(provider.requests.length, 5)
    const ids = provider.requests.map(r => r.id)
    const indices = provider.requests.map(r => r.index)
    assert.equal(new Set(ids).size, 5, `Duplicate mock request IDs: ${JSON.stringify(ids)}`)
    assert.deepEqual([...indices].sort((a, b) => a - b), [0, 1, 2, 3, 4])
  } finally {
    await provider.close()
  }
})

test("sandboxHostEnvironment keeps Windows profile and temporary folders inside the sandbox", () => {
  const temp = "C:\\Temp\\v2-x"
  const home = `${temp}\\home`
  const env = sandboxHostEnvironment({
    temp, home, managed: false, platform: "win32",
    env: {
      Path: "C:\\Tools", SystemRoot: "C:\\Windows", windir: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".EXE;.CMD",
      USERPROFILE: "C:\\Users\\alice", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\alice", LocalAppData: "C:\\Users\\alice\\AppData\\Local", SECRET: "x",
    },
  })
  assert.deepEqual(env, {
    PATH: "C:\\Tools", SYSTEMROOT: "C:\\Windows", WINDIR: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", PATHEXT: ".EXE;.CMD",
    HOME: home, USERPROFILE: home, APPDATA: `${home}\\AppData\\Roaming`, LOCALAPPDATA: `${home}\\AppData\\Local`,
    TEMP: `${temp}\\tmp`, TMP: `${temp}\\tmp`, TMPDIR: `${temp}\\tmp`, HOMEDRIVE: "", HOMEPATH: "",
  })
  assert.deepEqual(sandboxHostEnvironment({ temp: "/t", home: "/t/home", managed: true, platform: "linux", env: { PATH: "/bin", SECRET: "x" } }),
    { PATH: "/bin", HOME: "/t/home", TMPDIR: "/t/tmp" })
})

test("signalChild reports whether the process was killed rather than asked to exit", async () => {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    const exited = once(child, "exit")
    await once(child, "spawn")
    assert.equal(signalChild(child, signal), signal === "SIGKILL" || process.platform === "win32")
    await exited
  }
})
