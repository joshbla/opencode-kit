import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { type TestContext } from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import {
  antigravityAuthSignalPaths,
  createAntigravityAccountMonitor,
  parseAgyLoginStatus,
  readAuthSignalFingerprint,
  type AccountState,
} from "./account-watch.ts"

function tempHome(t: TestContext): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gemini-lead-account-watch-")))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Condition not met within ${timeoutMs}ms`)
    await delay(15, undefined, { ref: false })
  }
}

test("parseAgyLoginStatus parses signed-in formats, signed-out, and unknown outputs", () => {
  assert.deepEqual(
    parseAgyLoginStatus(0, "Signed in as Alice@Example.COM (Google OAuth).\n"),
    { kind: "signed-in", account: "alice@example.com" },
  )
  assert.deepEqual(
    parseAgyLoginStatus(0, "Signed in as alice.smith+tag@example.org."),
    { kind: "signed-in", account: "alice.smith+tag@example.org" },
  )
  assert.deepEqual(
    parseAgyLoginStatus(0, "Signed in as:   Bob@Example.Net\r\n"),
    { kind: "signed-in", account: "bob@example.net" },
  )
  assert.deepEqual(
    parseAgyLoginStatus(0, "Notice: checking status\nSigned in as user@example.com (Google OAuth).\n"),
    { kind: "signed-in", account: "user@example.com" },
  )
  assert.deepEqual(parseAgyLoginStatus(0, ""), { kind: "unknown" })
  assert.deepEqual(parseAgyLoginStatus(0, "Signed in as (Google OAuth)."), { kind: "unknown" })
  assert.deepEqual(parseAgyLoginStatus(0, "Signed in as not-an-email."), { kind: "unknown" })
  assert.deepEqual(parseAgyLoginStatus(1, "", "Not signed in."), { kind: "signed-out" })
  assert.deepEqual(parseAgyLoginStatus(2, "error"), { kind: "unknown" })
  assert.deepEqual(parseAgyLoginStatus(null, "Signed in as alice@example.com."), { kind: "unknown" })
})

test("antigravityAuthSignalPaths resolves all 4 signal paths across darwin, win32, and linux", () => {
  assert.deepEqual(antigravityAuthSignalPaths("/Users/alice", "darwin", {}), {
    unifiedSession: "/Users/alice/.gemini/antigravity-unified-session",
    oauthToken: "/Users/alice/.gemini/antigravity-cli/antigravity-oauth-token",
    unifiedOauthToken: "/Users/alice/.gemini/antigravity-cli/antigravity-oauth-token-unified",
    credentialUserScope: "/Users/alice/Library/Application Support/Antigravity/credential-user-scope",
  })

  assert.deepEqual(
    antigravityAuthSignalPaths("C:\\Users\\alice", "win32", { appdata: "C:\\Users\\alice\\AppData\\Roaming" }),
    {
      unifiedSession: "C:\\Users\\alice\\.gemini\\antigravity-unified-session",
      oauthToken: "C:\\Users\\alice\\.gemini\\antigravity-cli\\antigravity-oauth-token",
      unifiedOauthToken: "C:\\Users\\alice\\.gemini\\antigravity-cli\\antigravity-oauth-token-unified",
      credentialUserScope: "C:\\Users\\alice\\AppData\\Roaming\\Antigravity\\credential-user-scope",
    },
  )

  assert.equal(
    antigravityAuthSignalPaths("C:\\Users\\alice", "win32", {}).credentialUserScope,
    "C:\\Users\\alice\\AppData\\Roaming\\Antigravity\\credential-user-scope",
  )

  assert.deepEqual(antigravityAuthSignalPaths("/home/alice", "linux", {}), {
    unifiedSession: "/home/alice/.gemini/antigravity-unified-session",
    oauthToken: "/home/alice/.gemini/antigravity-cli/antigravity-oauth-token",
    unifiedOauthToken: "/home/alice/.gemini/antigravity-cli/antigravity-oauth-token-unified",
    credentialUserScope: "/home/alice/.config/Antigravity/credential-user-scope",
  })

  assert.equal(
    antigravityAuthSignalPaths("/home/alice", "linux", { XDG_CONFIG_HOME: "/home/alice/.xdg-config" }).credentialUserScope,
    "/home/alice/.xdg-config/Antigravity/credential-user-scope",
  )
})

test("readAuthSignalFingerprint never reads oauth token contents and detects credential-user-scope content changes", t => {
  const home = tempHome(t)
  const paths = antigravityAuthSignalPaths(home, process.platform, { XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData") })

  const emptyFp = readAuthSignalFingerprint(paths)
  assert.equal(readAuthSignalFingerprint(paths), emptyFp)

  for (const filePath of [paths.unifiedSession, paths.oauthToken, paths.unifiedOauthToken, paths.credentialUserScope]) {
    mkdirSync(dirname(filePath), { recursive: true })
  }
  const secretToken = "SECRET_OAUTH_TOKEN_NEVER_LEAK_999"
  writeFileSync(paths.unifiedSession, "")
  writeFileSync(paths.oauthToken, secretToken)
  writeFileSync(paths.unifiedOauthToken, `${secretToken}_UNIFIED`)
  writeFileSync(paths.credentialUserScope, "u1111111111111111")

  const fp1 = readAuthSignalFingerprint(paths)
  assert.notEqual(fp1, emptyFp)
  assert.ok(!fp1.includes(secretToken), "OAuth token contents must never appear in fingerprint")
  assert.ok(fp1.includes("u1111111111111111"), "credential-user-scope token should be captured")

  // Changing credential-user-scope content (even with identical size and restored mtime) changes the fingerprint.
  const fixedTime = new Date(1_700_000_000_000)
  utimesSync(paths.credentialUserScope, fixedTime, fixedTime)
  const fpBeforeScope = readAuthSignalFingerprint(paths)
  writeFileSync(paths.credentialUserScope, "u2222222222222222")
  utimesSync(paths.credentialUserScope, fixedTime, fixedTime)
  const fpAfterScope = readAuthSignalFingerprint(paths)
  assert.notEqual(fpAfterScope, fpBeforeScope)

  // Oversized credential-user-scope (>128 bytes) and symlinks are not read.
  const huge = "x".repeat(200)
  writeFileSync(paths.credentialUserScope, huge)
  assert.ok(!readAuthSignalFingerprint(paths).includes(huge))

  rmSync(paths.credentialUserScope)
  const target = join(home, "elsewhere")
  writeFileSync(target, "u9999999999999999")
  symlinkSync(target, paths.credentialUserScope)
  assert.ok(!readAuthSignalFingerprint(paths).includes("u9999999999999999"))

  // On POSIX without root, removing read permissions from oauth token files still succeeds because they are lstat-only.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(paths.oauthToken, 0o000)
    chmodSync(paths.unifiedOauthToken, 0o000)
    try {
      const fpUnreadable = readAuthSignalFingerprint(paths)
      assert.ok(!fpUnreadable.includes(secretToken))
    } finally {
      chmodSync(paths.oauthToken, 0o600)
      chmodSync(paths.unifiedOauthToken, 0o600)
    }
  }
})

test("createAntigravityAccountMonitor caches probes, ignores same-account refreshes, and notifies on confirmed switches and sign-out", async t => {
  const home = tempHome(t)
  const env = { XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData") }
  const paths = antigravityAuthSignalPaths(home, process.platform, env)
  mkdirSync(dirname(paths.unifiedSession), { recursive: true })
  mkdirSync(dirname(paths.credentialUserScope), { recursive: true })
  writeFileSync(paths.unifiedSession, "")
  writeFileSync(paths.credentialUserScope, "u1111111111111111")

  let probeCount = 0
  let nextState: AccountState = { kind: "signed-in", account: "alice@example.com" }
  const events: AccountState[] = []

  const monitor = createAntigravityAccountMonitor({
    home,
    platform: process.platform,
    env,
    debounceMs: 30,
    probe: async () => {
      probeCount++
      return nextState
    },
  })
  t.after(() => monitor.close())
  monitor.subscribe(state => { events.push(state) })

  // Initial probe caches result and does not emit a switch event.
  assert.deepEqual(await monitor.current(), { kind: "signed-in", account: "alice@example.com" })
  assert.equal(probeCount, 1)
  assert.deepEqual(events, [])

  // Cached current() without file changes does not re-probe.
  assert.deepEqual(await monitor.current(), { kind: "signed-in", account: "alice@example.com" })
  assert.equal(probeCount, 1)

  // Same-account OAuth refresh changes signal file and triggers re-probe, but MUST NOT notify subscribers.
  writeFileSync(paths.unifiedSession, "")
  utimesSync(paths.unifiedSession, new Date(Date.now() + 2000), new Date(Date.now() + 2000))
  await waitFor(() => probeCount >= 2)
  assert.deepEqual(events, [])

  // Account switch A -> B notifies subscribers once.
  nextState = { kind: "signed-in", account: "bob@example.com" }
  writeFileSync(paths.credentialUserScope, "u2222222222222222")
  await waitFor(() => events.length === 1)
  assert.deepEqual(events, [{ kind: "signed-in", account: "bob@example.com" }])

  // Sign-out notifies subscribers once.
  nextState = { kind: "signed-out" }
  rmSync(paths.unifiedSession)
  await waitFor(() => events.length === 2)
  assert.deepEqual(events, [
    { kind: "signed-in", account: "bob@example.com" },
    { kind: "signed-out" },
  ])

  // Signing back in notifies subscribers once.
  nextState = { kind: "signed-in", account: "alice@example.com" }
  writeFileSync(paths.unifiedSession, "")
  await waitFor(() => events.length === 3)
  assert.deepEqual(events.at(-1), { kind: "signed-in", account: "alice@example.com" })
})

test("createAntigravityAccountMonitor deduplicates concurrent probes (singleflight)", async t => {
  const home = tempHome(t)
  let probeCalls = 0
  let release!: (state: AccountState) => void
  const pending = new Promise<AccountState>(resolve => { release = resolve })

  const monitor = createAntigravityAccountMonitor({
    home,
    platform: process.platform,
    env: {},
    probe: async () => {
      probeCalls++
      return pending
    },
  })
  t.after(() => monitor.close())

  const p1 = monitor.current()
  const p2 = monitor.current()
  const p3 = monitor.current()
  assert.equal(probeCalls, 1)

  release({ kind: "signed-in", account: "alice@example.com" })
  const results = await Promise.all([p1, p2, p3])
  assert.equal(probeCalls, 1)
  assert.deepEqual(results, [
    { kind: "signed-in", account: "alice@example.com" },
    { kind: "signed-in", account: "alice@example.com" },
    { kind: "signed-in", account: "alice@example.com" },
  ])
})

test("createAntigravityAccountMonitor ignores unknown probes for notifications and retries after unknownRetryMs", async t => {
  const home = tempHome(t)
  const env = { XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData") }
  const paths = antigravityAuthSignalPaths(home, process.platform, env)
  mkdirSync(dirname(paths.unifiedSession), { recursive: true })
  writeFileSync(paths.unifiedSession, "")

  let clock = 1_000
  let probeCount = 0
  let nextState: AccountState = { kind: "signed-in", account: "alice@example.com" }
  const events: AccountState[] = []

  const monitor = createAntigravityAccountMonitor({
    home,
    platform: process.platform,
    env,
    debounceMs: 20,
    unknownRetryMs: 30_000,
    now: () => clock,
    probe: async () => {
      probeCount++
      return nextState
    },
  })
  t.after(() => monitor.close())
  monitor.subscribe(state => { events.push(state) })

  assert.deepEqual(await monitor.current(), { kind: "signed-in", account: "alice@example.com" })
  assert.equal(probeCount, 1)

  // Signal changes while probe transiently returns unknown -> no notification.
  nextState = { kind: "unknown" }
  utimesSync(paths.unifiedSession, new Date(1_700_000_010_000), new Date(1_700_000_010_000))
  assert.deepEqual(await monitor.current(), { kind: "unknown" })
  assert.equal(probeCount, 2)
  assert.deepEqual(events, [])

  // Before unknownRetryMs elapses, cached unknown is returned without re-probing.
  clock += 10_000
  assert.deepEqual(await monitor.current(), { kind: "unknown" })
  assert.equal(probeCount, 2)

  // After unknownRetryMs elapses, re-probes. Returning same confirmed account A does not notify.
  clock += 20_000
  nextState = { kind: "signed-in", account: "alice@example.com" }
  assert.deepEqual(await monitor.current(), { kind: "signed-in", account: "alice@example.com" })
  assert.equal(probeCount, 3)
  assert.deepEqual(events, [])
})

test("createAntigravityAccountMonitor close() is idempotent and stops watchers and notifications", async t => {
  const home = tempHome(t)
  const env = { XDG_CONFIG_HOME: join(home, ".config"), APPDATA: join(home, "AppData") }
  const paths = antigravityAuthSignalPaths(home, process.platform, env)
  mkdirSync(dirname(paths.credentialUserScope), { recursive: true })
  writeFileSync(paths.credentialUserScope, "u1111111111111111")

  let probeCount = 0
  const events: AccountState[] = []
  const monitor = createAntigravityAccountMonitor({
    home,
    platform: process.platform,
    env,
    debounceMs: 20,
    probe: async () => {
      probeCount++
      return { kind: "signed-in", account: probeCount === 1 ? "alice@example.com" : "bob@example.com" }
    },
  })
  monitor.subscribe(state => { events.push(state) })
  assert.deepEqual(await monitor.current(), { kind: "signed-in", account: "alice@example.com" })
  assert.equal(probeCount, 1)

  monitor.close()
  monitor.close()

  writeFileSync(paths.credentialUserScope, "u2222222222222222")
  await delay(100, undefined, { ref: false })
  assert.equal(probeCount, 1)
  assert.deepEqual(events, [])
  assert.deepEqual(await monitor.current(), { kind: "signed-in", account: "alice@example.com" })
  assert.equal(probeCount, 1)
})
