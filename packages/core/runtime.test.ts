import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { Plugin } from "@opencode/plugin"
import type { SessionMessage } from "@opencode/schema/session-message"
import {
  MediaProcessError,
  contextTokens,
  createMessageID,
  defaultDataPath,
  defaultStatePath,
  formatDuration,
  isInsideNodeModules,
  killWindowsProcessTree,
  latestTokens,
  mediaExitError,
  parseMessageID,
  publicServiceHttp,
  registrationServer,
  resolveHelperCacheDir,
  resolveServer,
  resolveXdgPaths,
  runMediaCommand,
  serverOptions,
  serviceConnection,
  spawnMediaProcess,
  streamMediaLines,
  type MessageID,
  type TokenHistoryEntry,
} from "./runtime.ts"

// ---- Host-independent MessageID ----

test("createMessageID matches OpenCode ascending format, monotonicity, and counter rollover", t => {
  const fixedNow = 1_760_000_000_000
  t.mock.timers.enable({ apis: ["Date"], now: fixedNow })

  const ids: MessageID[] = []
  // Exceed the 12-bit counter (0xfff = 4095) within a single millisecond to verify rollover.
  for (let i = 0; i < 4200; i++) {
    ids.push(createMessageID())
  }

  const pattern = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/
  const unique = new Set<string>()
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]
    assert.equal(id.length, 30)
    assert.match(id, pattern)
    unique.add(id)
    if (i > 0) {
      assert.ok(id > ids[i - 1], `expected ${id} > ${ids[i - 1]} at index ${i}`)
    }
  }
  assert.equal(unique.size, ids.length)

  // Verify the 48-bit big-endian (ms * 0x1000 + counter) & 0xffffffffffff hex prefix on the first and post-rollover IDs,
  // matching OpenCode's @opencode/schema/identifier 6-byte encoding.
  const mask48 = 0xffffffffffffn
  const firstExpectedHex = ((BigInt(fixedNow) * 0x1000n + 1n) & mask48).toString(16).padStart(12, "0")
  assert.equal(ids[0].slice(4, 16), firstExpectedHex)
  const rolloverExpectedHex = ((BigInt(fixedNow + 1) * 0x1000n + 1n) & mask48).toString(16).padStart(12, "0")
  assert.equal(ids[0xfff].slice(4, 16), rolloverExpectedHex)

  // Advancing the clock well past the rolled-over millisecond resets the counter to 1.
  t.mock.timers.setTime(fixedNow + 100)
  const later = createMessageID()
  const laterExpectedHex = ((BigInt(fixedNow + 100) * 0x1000n + 1n) & mask48).toString(16).padStart(12, "0")
  assert.equal(later.slice(4, 16), laterExpectedHex)
  assert.ok(later > ids.at(-1)!)

  // Compile-time type compatibility with SessionMessage.ID and ctx.session.synthetic.
  const asSchemaID: SessionMessage.ID = later
  const syntheticInput: Parameters<Plugin.Context["session"]["synthetic"]>[0] = {
    sessionID: "ses_test" as never,
    id: asSchemaID,
    text: "Synthetic note",
  }
  assert.equal(syntheticInput.id, later)
})

test("createMessageID stays strictly monotonic across independently imported copies", async t => {
  const copyUrl = new URL("./runtime.ts?copy=2", import.meta.url).href
  const copy = await import(/* workspace-dynamic: distinct module copy for monotonic ID registry test */ copyUrl) as typeof import("./runtime.ts")
  assert.notEqual(copy.createMessageID, createMessageID)

  const fixedNow = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now: fixedNow })

  const ids: MessageID[] = []
  // Interleave across both module copies past the 12-bit counter rollover (0xfff = 4095).
  for (let i = 0; i < 4200; i++) {
    ids.push(i % 2 === 0 ? createMessageID() : copy.createMessageID())
  }

  for (let i = 1; i < ids.length; i++) {
    const prevHex = BigInt(`0x${ids[i - 1].slice(4, 16)}`)
    const currHex = BigInt(`0x${ids[i].slice(4, 16)}`)
    assert.ok(currHex > prevHex, `expected time+counter prefix ${ids[i]} > ${ids[i - 1]} at index ${i}`)
    assert.ok(ids[i] > ids[i - 1], `expected ${ids[i]} > ${ids[i - 1]} at index ${i}`)
  }

  const registry = (globalThis as Record<symbol, unknown>)[Symbol.for("opencode-kit.message-id.v1")]
  assert.ok(registry !== undefined && typeof registry === "object")
})

test("createMessageID stays strictly monotonic across backward clock jumps", t => {
  const startNow = Date.now()
  t.mock.timers.enable({ apis: ["Date"], now: startNow })

  const beforeJump = createMessageID()
  const beforePrefix = BigInt(`0x${beforeJump.slice(4, 16)}`)

  // Move wall clock backward by 60 seconds and mint past a full 12-bit rollover.
  t.mock.timers.setTime(startNow - 60_000)
  const ids: MessageID[] = [beforeJump]
  for (let i = 0; i < 4200; i++) {
    ids.push(createMessageID())
  }

  // Move wall clock backward even further (to epoch + 1s).
  t.mock.timers.setTime(1_000)
  for (let i = 0; i < 10; i++) {
    ids.push(createMessageID())
  }

  assert.ok(BigInt(`0x${ids[1].slice(4, 16)}`) > beforePrefix)
  for (let i = 1; i < ids.length; i++) {
    const prevHex = BigInt(`0x${ids[i - 1].slice(4, 16)}`)
    const currHex = BigInt(`0x${ids[i].slice(4, 16)}`)
    assert.ok(currHex > prevHex, `expected prefix ${ids[i]} > ${ids[i - 1]} at index ${i}`)
    assert.ok(ids[i] > ids[i - 1], `expected ${ids[i]} > ${ids[i - 1]} at index ${i}`)
  }
})

test("parseMessageID accepts valid msg_* IDs and fails closed on invalid inputs", () => {
  const created = createMessageID()
  assert.equal(parseMessageID(created), created)
  assert.equal(parseMessageID("msg_1"), "msg_1")
  assert.equal(parseMessageID("msg_custom_id"), "msg_custom_id")

  for (const invalid of ["", "msg_", "ses_1234", "evt_1234", "MSG_1234", " msg_1234", null, undefined, 42, {}, []]) {
    assert.throws(() => parseMessageID(invalid), /Invalid session message ID/)
  }
})

// ---- Token accounting ----

function assistantEntry(
  tokens: unknown,
  overrides: Partial<TokenHistoryEntry> = {},
): TokenHistoryEntry {
  return {
    type: "assistant",
    finish: "stop",
    time: { completed: 100 },
    tokens,
    ...overrides,
  }
}

test("contextTokens sums input + cache.read + cache.write and rejects invalid/zero/overflow values", () => {
  assert.equal(contextTokens({ input: 10_000, cache: { read: 230_000, write: 10_000 }, output: 900_000 }), 250_000)
  assert.equal(contextTokens({ input: 1, cache: { read: 0, write: 0 } }), 1)
  assert.equal(contextTokens({ input: 0, cache: { read: 5, write: 0 } }), 5)

  for (const invalid of [
    undefined,
    null,
    "100",
    {},
    { input: 10 },
    { input: 10, cache: null },
    { input: 0, cache: { read: 0, write: 0 } },
    { input: -1, cache: { read: 10, write: 0 } },
    { input: 1.5, cache: { read: 0, write: 0 } },
    { input: Number.NaN, cache: { read: 1, write: 1 } },
    { input: Number.POSITIVE_INFINITY, cache: { read: 0, write: 0 } },
    { input: Number.MAX_SAFE_INTEGER, cache: { read: 1, write: 0 } },
  ]) {
    assert.equal(contextTokens(invalid), undefined)
  }
})

test("latestTokens handles compaction boundaries, requestless steps, and failed latest steps", () => {
  const realTokens = (input: number) => ({ input, output: 100, reasoning: 0, cache: { read: 0, write: 0 } })
  const zeroTokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

  // Empty or no assistant steps.
  assert.equal(latestTokens([]), undefined)
  assert.equal(latestTokens([{ type: "user" }]), undefined)

  // Latest successful assistant after completed compaction boundary.
  assert.equal(
    latestTokens([
      assistantEntry(realTokens(300_000)),
      { type: "compaction", status: "completed" },
      assistantEntry(realTokens(40_000)),
    ]),
    40_000,
  )

  // Compaction with no subsequent assistant returns undefined.
  assert.equal(
    latestTokens([
      assistantEntry(realTokens(300_000)),
      { type: "compaction", status: "completed" },
      { type: "user" },
    ]),
    undefined,
  )

  // Non-completed compaction (running or failed) does NOT reset the boundary.
  assert.equal(
    latestTokens([
      assistantEntry(realTokens(180_000)),
      { type: "compaction", status: "failed" },
      { type: "compaction", status: "running" },
    ]),
    180_000,
  )

  // Completed all-zero requestless assistant step is skipped.
  assert.equal(
    latestTokens([
      assistantEntry(realTokens(95_000)),
      assistantEntry(zeroTokens),
    ]),
    95_000,
  )

  // Incomplete or errored all-zero assistant step is NOT skipped and invalidates latestTokens.
  assert.equal(
    latestTokens([
      assistantEntry(realTokens(95_000)),
      assistantEntry(zeroTokens, { time: {} }),
    ]),
    undefined,
  )
  assert.equal(
    latestTokens([
      assistantEntry(realTokens(95_000)),
      assistantEntry(zeroTokens, { error: { type: "failed", message: "boom" } }),
    ]),
    undefined,
  )

  // Failed / error-finish / unknown-finish / content-filter / incomplete latest assistant returns undefined.
  for (const broken of [
    assistantEntry(realTokens(120_000), { error: { type: "provider", message: "err" } }),
    assistantEntry(realTokens(120_000), { finish: "error" }),
    assistantEntry(realTokens(120_000), { finish: "unknown" }),
    assistantEntry(realTokens(120_000), { finish: "content-filter" }),
    assistantEntry(realTokens(120_000), { time: {} }),
    assistantEntry(undefined),
  ]) {
    assert.equal(latestTokens([assistantEntry(realTokens(50_000)), broken]), undefined)
  }

  // Compile-time check: native Plugin.Context["session"]["context"] history is assignable to latestTokens.
  type NativeHistory = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
  const checkNative = (history: NativeHistory): number | undefined => latestTokens(history)
  assert.equal(checkNative([] as NativeHistory), undefined)
})

// ---- Duration formatting ----

test("formatDuration supports all three explicit styles and fails closed on invalid inputs", () => {
  const minute = 60_000

  // compact-hm (elapsed-time / cache-miss)
  assert.equal(formatDuration(-5000, "compact-hm"), "0 minutes")
  assert.equal(formatDuration(59_000, "compact-hm"), "0 minutes")
  assert.equal(formatDuration(minute, "compact-hm"), "1 minute")
  assert.equal(formatDuration(45 * minute, "compact-hm"), "45 minutes")
  assert.equal(formatDuration(60 * minute, "compact-hm"), "1 hour")
  assert.equal(formatDuration(135 * minute, "compact-hm"), "2 hours 15 minutes")
  assert.equal(formatDuration(24 * 60 * minute, "compact-hm"), "1 day")
  assert.equal(formatDuration((3 * 24 + 4) * 60 * minute + 59 * minute, "compact-hm"), "3 days 4 hours")

  // decimal-minutes (cache-expiry-alarm)
  assert.equal(formatDuration(-5000, "decimal-minutes"), "0.0 minutes")
  assert.equal(formatDuration(0, "decimal-minutes"), "0.0 minutes")
  assert.equal(formatDuration(25_000, "decimal-minutes"), "0.4 minutes")
  assert.equal(formatDuration(90_000, "decimal-minutes"), "1.5 minutes")
  assert.equal(formatDuration(600_000, "decimal-minutes"), "10.0 minutes")

  // seconds-or-minutes (machine-load)
  assert.equal(formatDuration(-1000, "seconds-or-minutes"), "0 seconds")
  assert.equal(formatDuration(31_000, "seconds-or-minutes"), "31 seconds")
  assert.equal(formatDuration(119_400, "seconds-or-minutes"), "119 seconds")
  assert.equal(formatDuration(120_000, "seconds-or-minutes"), "2 minutes")
  assert.equal(formatDuration(43 * minute, "seconds-or-minutes"), "43 minutes")

  // Fail closed on invalid ms or unknown style.
  for (const badMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(() => formatDuration(badMs, "compact-hm"), RangeError)
  }
  assert.throws(() => formatDuration(1000, "unknown" as never), /Unknown duration style/)
})

// ---- Cross-platform XDG paths ----

test("resolveXdgPaths resolves macOS, Linux, and Windows defaults and env overrides", () => {
  // macOS defaults
  assert.deepEqual(resolveXdgPaths({}, "darwin", "/Users/alice"), {
    config: "/Users/alice/.config/opencode",
    data: "/Users/alice/.local/share/opencode",
    state: "/Users/alice/.local/state/opencode",
    cache: "/Users/alice/.cache/opencode",
    database: "/Users/alice/.local/share/opencode/opencode.db",
  })

  // Linux defaults + XDG overrides
  assert.deepEqual(
    resolveXdgPaths(
      {
        XDG_CONFIG_HOME: "/srv/cfg",
        XDG_DATA_HOME: "/srv/data",
        XDG_STATE_HOME: "/srv/state",
        XDG_CACHE_HOME: "/srv/cache",
      },
      "linux",
      "/home/alice",
    ),
    {
      config: "/srv/cfg/opencode",
      data: "/srv/data/opencode",
      state: "/srv/state/opencode",
      cache: "/srv/cache/opencode",
      database: "/srv/data/opencode/opencode.db",
    },
  )

  // Windows defaults (matches `opencode debug paths`: <home>\.config, .local\share, .local\state, .cache)
  assert.deepEqual(resolveXdgPaths({}, "win32", "C:\\Users\\alice"), {
    config: "C:\\Users\\alice\\.config\\opencode",
    data: "C:\\Users\\alice\\.local\\share\\opencode",
    state: "C:\\Users\\alice\\.local\\state\\opencode",
    cache: "C:\\Users\\alice\\.cache\\opencode",
    database: "C:\\Users\\alice\\.local\\share\\opencode\\opencode.db",
  })

  // Windows ignores APPDATA / LOCALAPPDATA for OpenCode XDG paths
  assert.deepEqual(
    resolveXdgPaths(
      {
        APPDATA: "D:\\Roaming",
        LOCALAPPDATA: "D:\\Local",
      },
      "win32",
      "C:\\Users\\alice",
    ),
    {
      config: "C:\\Users\\alice\\.config\\opencode",
      data: "C:\\Users\\alice\\.local\\share\\opencode",
      state: "C:\\Users\\alice\\.local\\state\\opencode",
      cache: "C:\\Users\\alice\\.cache\\opencode",
      database: "C:\\Users\\alice\\.local\\share\\opencode\\opencode.db",
    },
  )

  // Windows explicit XDG overrides
  assert.deepEqual(
    resolveXdgPaths(
      {
        APPDATA: "D:\\Roaming",
        LOCALAPPDATA: "D:\\Local",
        XDG_CONFIG_HOME: "E:\\xdg-cfg",
        XDG_DATA_HOME: "E:\\xdg-data",
        XDG_STATE_HOME: "E:\\xdg-state",
        XDG_CACHE_HOME: "E:\\xdg-cache",
      },
      "win32",
      "C:\\Users\\alice",
    ),
    {
      config: "E:\\xdg-cfg\\opencode",
      data: "E:\\xdg-data\\opencode",
      state: "E:\\xdg-state\\opencode",
      cache: "E:\\xdg-cache\\opencode",
      database: "E:\\xdg-data\\opencode\\opencode.db",
    },
  )

  // Fail closed on non-absolute home or env paths
  assert.throws(() => resolveXdgPaths({}, "linux", "relative/home"), /absolute home/)
  assert.throws(() => resolveXdgPaths({ XDG_DATA_HOME: "relative" }, "darwin", "/Users/alice"), /XDG_DATA_HOME must be an absolute path/)
  assert.throws(() => resolveXdgPaths({ XDG_CONFIG_HOME: "" }, "linux", "/home/alice"), /XDG_CONFIG_HOME must be an absolute path/)
  assert.throws(() => resolveXdgPaths({ XDG_STATE_HOME: "relative\\state" }, "win32", "C:\\Users\\alice"), /XDG_STATE_HOME must be an absolute path/)
})

test("defaultStatePath and defaultDataPath derive safe subpaths and reject escapes", () => {
  assert.equal(
    defaultStatePath("machine-load.jsonl", {}, "darwin", "/Users/alice"),
    "/Users/alice/.local/state/opencode/machine-load.jsonl",
  )
  assert.equal(
    defaultDataPath("media-prep/out", { XDG_DATA_HOME: "/tmp/custom" }, "linux", "/home/alice"),
    "/tmp/custom/opencode/media-prep/out",
  )
  assert.equal(
    defaultStatePath("logs/machine-load.jsonl", {}, "win32", "C:\\Users\\alice"),
    "C:\\Users\\alice\\.local\\state\\opencode\\logs\\machine-load.jsonl",
  )
  assert.equal(
    defaultStatePath("logs/machine-load.jsonl", { XDG_STATE_HOME: "D:\\State" }, "win32", "C:\\Users\\alice"),
    "D:\\State\\opencode\\logs\\machine-load.jsonl",
  )
  assert.equal(
    defaultDataPath("..literal-prefix", {}, "linux", "/home/alice"),
    "/home/alice/.local/share/opencode/..literal-prefix",
  )

  for (const bad of ["", "   ", ".", "..", "../escape", "a/../../escape", "/abs/path", "C:\\abs\\path"]) {
    assert.throws(() => defaultStatePath(bad, {}, "linux", "/home/alice"))
    assert.throws(() => defaultDataPath(bad, {}, "win32", "C:\\Users\\alice"))
  }
})

test("isInsideNodeModules and resolveHelperCacheDir preserve git checkouts and redirect installed packages", () => {
  // Exact segment matching on POSIX and Windows without false positives on lookalike folder names.
  assert.equal(isInsideNodeModules("/app/node_modules/@opencode-kit/media"), true)
  assert.equal(isInsideNodeModules("C:\\app\\node_modules\\@opencode-kit\\media"), true)
  assert.equal(isInsideNodeModules("node_modules/@opencode-kit/core"), true)
  assert.equal(isInsideNodeModules("/repo/.local/window-capture"), false)
  assert.equal(isInsideNodeModules("/repo/my_node_modules/.local/window-capture"), false)
  assert.equal(isInsideNodeModules("/repo/node_modules_backup/.local/window-capture"), false)

  // Local git checkout paths pass through unchanged.
  assert.equal(
    resolveHelperCacheDir("window-capture", "/repo/.local/window-capture", {}, "darwin", "/Users/alice"),
    "/repo/.local/window-capture",
  )
  assert.equal(
    resolveHelperCacheDir("agy-acp", "C:\\repo\\.local\\agy-acp", {}, "win32", "C:\\Users\\alice"),
    "C:\\repo\\.local\\agy-acp",
  )

  // Installed node_modules paths redirect to <xdgCache>/opencode-kit/<subdir>.
  assert.equal(
    resolveHelperCacheDir("window-capture", "/app/node_modules/@opencode-kit/.local/window-capture", {}, "darwin", "/Users/alice"),
    "/Users/alice/.cache/opencode/opencode-kit/window-capture",
  )
  assert.equal(
    resolveHelperCacheDir(
      "process-ownership",
      "/app/node_modules/.local/process-ownership",
      { XDG_CACHE_HOME: "/srv/cache" },
      "linux",
      "/home/alice",
    ),
    "/srv/cache/opencode/opencode-kit/process-ownership",
  )
  assert.equal(
    resolveHelperCacheDir(
      "agy-acp",
      "C:\\app\\node_modules\\.local\\agy-acp",
      {},
      "win32",
      "C:\\Users\\alice",
    ),
    "C:\\Users\\alice\\.cache\\opencode\\opencode-kit\\agy-acp",
  )
  assert.equal(
    resolveHelperCacheDir(
      "agy-acp",
      "C:\\app\\node_modules\\.local\\agy-acp",
      { XDG_CACHE_HOME: "D:\\Cache" },
      "win32",
      "C:\\Users\\alice",
    ),
    "D:\\Cache\\opencode\\opencode-kit\\agy-acp",
  )

  // Reject invalid subdir or empty repoLocalDir.
  assert.throws(() => resolveHelperCacheDir("window-capture", "", {}, "linux", "/home/alice"), /non-empty repoLocalDir/)
  for (const bad of ["", "   ", ".", "..", "../escape", "/abs/path", "C:\\abs\\path"]) {
    assert.throws(() => resolveHelperCacheDir(bad, "/repo/.local/x", {}, "linux", "/home/alice"))
    assert.throws(() => resolveHelperCacheDir(bad, "/app/node_modules/.local/x", {}, "linux", "/home/alice"))
  }
})

// ---- service-http ----

test("service-http validates explicit endpoints, registration files, and loopback HTTP requests", async () => {
  // serverOptions validation
  assert.deepEqual(serverOptions({ server: { url: "http://127.0.0.1:43210/", auth: { type: "none" } } }, "/move"), {
    url: "http://127.0.0.1:43210",
    auth: { type: "none" },
  })
  assert.deepEqual(
    serverOptions({ server: { url: "http://localhost:43210", auth: { type: "basic", username: "opencode", password: "secret" } } }, "/move"),
    { url: "http://localhost:43210", auth: { type: "basic", username: "opencode", password: "secret" } },
  )
  assert.throws(() => serverOptions({}, "/move"), /explicit server/)
  assert.throws(() => serverOptions({ server: { url: "not-a-url", auth: { type: "none" } } }, "/move"), /local V2/)
  assert.throws(() => serverOptions({ server: { url: "https://127.0.0.1:43210", auth: { type: "none" } } }, "/move"), /local V2/)
  assert.throws(() => serverOptions({ server: { url: "http://example.com:43210", auth: { type: "none" } } }, "/move"), /local V2/)
  assert.throws(() => serverOptions({ server: { url: "http://127.0.0.1:43210/api", auth: { type: "none" } } }, "/move"), /local V2/)
  assert.throws(() => serverOptions({ server: { url: "http://127.0.0.1:43210", auth: { type: "basic", username: "", password: "x" } } }, "/move"), /username\/password/)

  // serviceConnection & registrationServer validation
  assert.deepEqual(serviceConnection({ server: { registrationFile: "/var/tmp/service.json" } }, "/move"), {
    registrationFile: "/var/tmp/service.json",
  })
  assert.throws(() => serviceConnection({ server: { registrationFile: "relative.json" } }, "/move"), /absolute V2/)
  assert.throws(
    () => serviceConnection({ server: { registrationFile: "/var/tmp/service.json", url: "http://127.0.0.1:43210" } }, "/move"),
    /without endpoint/,
  )
  assert.deepEqual(
    registrationServer({ version: "2.7.0", pid: 42, url: "http://127.0.0.1:43210", password: "pw" }, "2.7.0", 42, "/move"),
    { url: "http://127.0.0.1:43210", auth: { type: "basic", username: "opencode", password: "pw" } },
  )
  assert.deepEqual(
    registrationServer({ version: "2.7.0", pid: 42, url: "http://127.0.0.1:43210" }, "2.7.0", 42, "/move"),
    { url: "http://127.0.0.1:43210", auth: { type: "none" } },
  )
  assert.throws(() => registrationServer({ version: "2.6.0", pid: 42, url: "http://127.0.0.1:43210" }, "2.7.0", 42, "/move"), /exact V2 version/)
  assert.throws(() => registrationServer({ version: "2.7.0", pid: 99, url: "http://127.0.0.1:43210" }, "2.7.0", 42, "/move"), /exact V2 version and service/)
  assert.throws(() => registrationServer({ version: "2.7.0", pid: 42, url: "http://127.0.0.1:43210", password: "" }, "2.7.0", 42, "/move"), /password is invalid/)

  // resolveServer + publicServiceHttp end-to-end against a loopback server
  const tempDir = await mkdtemp(join(tmpdir(), "core-service-http-"))
  const seen: { method?: string; url?: string; auth?: string; dir?: string; body: string }[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", chunk => chunks.push(chunk))
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        dir: req.headers["x-opencode-directory"] as string | undefined,
        body: Buffer.concat(chunks).toString("utf8"),
      })
      if (req.url === "/api/ok") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      if (req.url === "/api/empty") {
        res.writeHead(204)
        res.end()
        return
      }
      res.writeHead(409, { "content-type": "text/plain" })
      res.end("conflict details")
    })
  })
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()))
    const address = server.address()
    assert.ok(address !== null && typeof address === "object")
    const regFile = join(tempDir, "service.json")
    await writeFile(regFile, JSON.stringify({ version: "2.7.0", pid: process.pid, url: `http://127.0.0.1:${address.port}`, password: "pw" }))

    const resolved = await resolveServer({ registrationFile: regFile }, "2.7.0", "/test")
    const http = publicServiceHttp(resolved, "/Workspace/Dir", new AbortController().signal)
    const ok = await http.request<{ ok: boolean }>("POST", "/api/ok", { hello: "world" })
    assert.deepEqual(ok, { ok: true })
    assert.equal(await http.request<void>("DELETE", "/api/empty"), undefined)
    await assert.rejects(http.request("GET", "/api/fail"), /V2 GET \/api\/fail failed \(HTTP 409\): conflict details/)

    assert.equal(seen[0].auth, `Basic ${Buffer.from("opencode:pw").toString("base64")}`)
    assert.equal(seen[0].dir, "/Workspace/Dir")
    assert.equal(seen[0].body, JSON.stringify({ hello: "world" }))
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(tempDir, { recursive: true, force: true })
  }
})

// ---- core/ffmpeg.ts ----

test("runMediaCommand captures output, formats exit failures, and enforces maxBufferBytes", async () => {
  const result = await runMediaCommand(process.execPath, ["-e", "process.stdout.write('hello'); process.stderr.write('warn')"])
  assert.deepEqual(result, { stdout: "hello", stderr: "warn" })

  await assert.rejects(
    runMediaCommand(process.execPath, ["-e", "console.error('l1\\nl2\\nl3\\nl4\\nl5'); process.exit(7)"]),
    (error: unknown) =>
      error instanceof MediaProcessError &&
      error.kind === "exit" &&
      error.exitCode === 7 &&
      error.message.includes("failed: l2\nl3\nl4\nl5") &&
      !error.message.includes("l1"),
  )

  await assert.rejects(
    runMediaCommand(process.execPath, ["-e", "process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000)"], {
      maxBufferBytes: 512,
    }),
    (error: unknown) => error instanceof MediaProcessError && error.kind === "max-buffer" && /more than 512 bytes/.test(error.message),
  )

  await assert.rejects(
    runMediaCommand("/missing/media-binary", []),
    (error: unknown) => error instanceof MediaProcessError && error.kind === "spawn" && error.code === "ENOENT" && /ENOENT/.test(error.message),
  )
})

test("runMediaCommand handles AbortSignal, timeoutMs, SIGTERM -> SIGKILL escalation, and close-only settlement", async () => {
  // Pre-aborted signal rejects without spawning.
  const preAborted = new AbortController()
  preAborted.abort(new Error("already cancelled"))
  await assert.rejects(
    runMediaCommand(process.execPath, ["-e", "process.exit(0)"], { signal: preAborted.signal }),
    { name: "AbortError" },
  )

  // In-flight abort terminates child.
  await assert.rejects(
    runMediaCommand(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { signal: AbortSignal.timeout(80) }),
    { name: "AbortError" },
  )

  // Timeout escalates SIGTERM -> SIGKILL when child ignores SIGTERM, and settles only after close.
  const tempDir = await mkdtemp(join(tmpdir(), "core-ffmpeg-"))
  const pidFile = join(tempDir, "child.pid")
  try {
    await assert.rejects(
      runMediaCommand(
        process.execPath,
        [
          "-e",
          `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)`,
        ],
        { timeoutMs: 120, killGraceMs: 100 },
      ),
      (error: unknown) => error instanceof MediaProcessError && error.kind === "timeout" && /timed out after 120 ms/.test(error.message),
    )

    // Verify the child process is already dead by the time the promise settled.
    const { readFileSync } = await import("node:fs")
    const pid = Number(readFileSync(pidFile, "utf8").trim())
    assert.ok(Number.isInteger(pid) && pid > 0)
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
  } finally {
    await rm(tempDir, { recursive: true, force: true })
  }
})

test("streamMediaLines delivers stdout/stderr lines, enforces caps, and cleans up on callback error or abort", async () => {
  const outLines: string[] = []
  await streamMediaLines(process.execPath, ["-e", "process.stdout.write('a\\nb\\nlast')"], line => outLines.push(line))
  assert.deepEqual(outLines, ["a", "b", "last"])

  const errLines: string[] = []
  await streamMediaLines(
    process.execPath,
    ["-e", "process.stdout.write('ignored'); process.stderr.write('e1\\ne2')"],
    line => errLines.push(line),
    { stream: "stderr" },
  )
  assert.deepEqual(errLines, ["e1", "e2"])

  await assert.rejects(
    streamMediaLines(process.execPath, ["-e", "console.error('broken'); process.exit(3)"], () => {}),
    (error: unknown) => error instanceof MediaProcessError && error.kind === "exit" && /failed: broken/.test(error.message),
  )

  await assert.rejects(
    streamMediaLines(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(2048)); setInterval(() => {}, 1000)"],
      () => {},
      { maxLineChars: 256 },
    ),
    (error: unknown) => error instanceof MediaProcessError && error.kind === "stream-limit" && /too much output/.test(error.message),
  )

  await assert.rejects(
    streamMediaLines(
      process.execPath,
      ["-e", "for (let i = 0; i < 200; i++) console.log('1234567890'); setInterval(() => {}, 1000)"],
      () => {},
      { maxStreamedBytes: 512 },
    ),
    (error: unknown) => error instanceof MediaProcessError && error.kind === "stream-limit" && /too much output/.test(error.message),
  )

  await assert.rejects(
    streamMediaLines(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)"], () => {
      throw new Error("stop here")
    }),
    /stop here/,
  )

  await assert.rejects(
    streamMediaLines(process.execPath, ["-e", "setInterval(() => {}, 1000)"], () => {}, { signal: AbortSignal.timeout(80) }),
    { name: "AbortError" },
  )
})

test("spawnMediaProcess supports custom binary consumers, paused-pipe failure teardown, and option validation", async () => {
  // Custom consumer reading binary stdout and text stderr while delegating lifecycle to spawnMediaProcess.
  const proc = spawnMediaProcess(process.execPath, [
    "-e",
    "process.stdout.write(Buffer.from([1, 2, 3])); process.stderr.write('meta\\n')",
  ])
  const bytes: Buffer[] = []
  let meta = ""
  proc.stdout.on("data", (chunk: Buffer) => bytes.push(chunk))
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => { meta += chunk })
  const exit = await proc.done
  assert.deepEqual(exit, { code: 0, signal: null })
  assert.deepEqual(Buffer.concat(bytes), Buffer.from([1, 2, 3]))
  assert.equal(meta, "meta\n")

  // Calling fail() while stdout is paused drains and terminates cleanly after close.
  const paused = spawnMediaProcess(
    process.execPath,
    ["-e", "const send = () => process.stdout.write(Buffer.alloc(65536), send); send()"],
    { killGraceMs: 50 },
  )
  paused.stdout.once("data", () => {
    paused.stdout.pause()
    paused.fail(new Error("frame without timestamp"))
  })
  await assert.rejects(paused.done, /frame without timestamp/)
  assert.equal(paused.isFailed(), true)

  // mediaExitError formatting helper
  const exitErr = mediaExitError("/usr/bin/ffmpeg", "", { code: null, signal: "SIGKILL" })
  assert.equal(exitErr.message, "ffmpeg failed: exit SIGKILL")
  assert.equal(exitErr.exitSignal, "SIGKILL")

  // Fail closed on invalid options
  assert.throws(() => spawnMediaProcess("", []), /non-empty binary/)
  assert.throws(() => spawnMediaProcess(process.execPath, [], { timeoutMs: 0 }), RangeError)
  assert.throws(() => spawnMediaProcess(process.execPath, [], { killGraceMs: -1 }), RangeError)
})

test("streamMediaLines strips the carriage return of CRLF output", async () => {
  const lines: string[] = []
  await streamMediaLines(process.execPath, ["-e", "process.stdout.write('a\\r\\n\\r\\nb\\rc\\r\\nlast\\r')"], line => lines.push(line))
  assert.deepEqual(lines, ["a", "", "b\rc", "last"])
})

test("killWindowsProcessTree ends the tree and kills only the child when taskkill fails", () => {
  const attempt = (error: unknown) => {
    const calls: unknown[] = []
    const child = { pid: 42, kill: (signal?: NodeJS.Signals | number) => { calls.push(signal); return true } }
    killWindowsProcessTree(child, (args, done) => { calls.push(args); done(error) })
    return calls
  }
  assert.deepEqual(attempt(null), [["/PID", "42", "/T", "/F"]])
  assert.deepEqual(attempt(new Error("missing")), [["/PID", "42", "/T", "/F"], "SIGKILL"])
})
