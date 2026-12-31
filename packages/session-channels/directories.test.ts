import assert from "node:assert/strict"
import test from "node:test"
import { sameDirectory } from "./directories.ts"

test("folders are compared as the platform compares them", () => {
  assert.equal(sameDirectory("C:\\Work\\Repo", "c:/work/repo/", "win32"), true)
  assert.equal(sameDirectory("C:\\Work\\Repo", "D:\\Work\\Repo", "win32"), false)
  assert.equal(sameDirectory("/work/Repo", "/work/repo", "linux"), false)
  assert.equal(sameDirectory("/work/repo", "/work/repo", "darwin"), true)
})
