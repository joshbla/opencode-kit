import test from "node:test"
import assert from "node:assert/strict"
import { pureWait } from "./cache-expiry-alarm.ts"

test("pureWait recognizes conservative Windows CMD clock-only waits", () => {
  assert.equal(pureWait("timeout /t 61", 60), true)
  assert.equal(pureWait("TIMEOUT /T 61 /NOBREAK", 60), true)
  assert.equal(pureWait("ping -n 62 127.0.0.1", 60), true)
  assert.equal(pureWait("PING -N 62 localhost > NUL", 60), true)
  assert.equal(pureWait("ping -n 62 ::1 > nul", 60), true)
  assert.equal(pureWait("timeout /t 60 /nobreak", 60), false)
  assert.equal(pureWait("ping -n 61 localhost", 60), false)
})

test("pureWait rejects CMD commands with non-clock work or shell syntax", () => {
  for (const command of [
    "timeout /t 100 & echo done",
    "timeout /t 100 | more",
    "timeout /t 100; echo done",
    "timeout /t 100 /nobreak & whoami",
    "ping -n 100 example.com",
    "ping -n 100 localhost & echo done",
    "ping -n 100 localhost > nul 2>&1",
    "ping -n 100 localhost ^& echo done",
  ]) {
    assert.equal(pureWait(command, 10), false, command)
  }
})
