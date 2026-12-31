import test from "node:test"
import assert from "node:assert/strict"
import { trackedSpawnOptions } from "./index.ts"

test("tracked process probes hide Windows console windows", () => {
  const options = trackedSpawnOptions({})
  assert.equal(options.windowsHide, true)
  assert.deepEqual(options.stdio, ["ignore", "pipe", "ignore"])
})
