import test from "node:test"
import assert from "node:assert/strict"
import { win32 } from "node:path"
import { isSnapshotPathWithinRoot } from "./remote-run-snapshot.ts"

test("snapshot cache containment works with Windows drive-letter paths", () => {
  const root = win32.resolve("C:\\cache\\snapshots")
  const candidate = win32.resolve(root, "machine", "copy-key")
  const sibling = win32.resolve("C:\\cache\\snapshots-elsewhere", "machine", "copy-key")

  assert.equal(isSnapshotPathWithinRoot(root, candidate, win32), true)
  assert.equal(isSnapshotPathWithinRoot(root, root, win32), false)
  assert.equal(isSnapshotPathWithinRoot(root, sibling, win32), false)
})
