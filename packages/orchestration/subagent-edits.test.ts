import assert from "node:assert/strict"
import test from "node:test"
import { shownPaths } from "./subagent-edits.ts"

test("Windows paths that differ only in case or separators are listed once", () => {
  assert.deepEqual(
    shownPaths(["C:\\Work\\Repo\\src\\A.ts", "c:/work/repo/SRC/a.ts", "src/a.ts", "D:\\x.md", "d:/X.md"], "C:\\Work\\Repo", "win32"),
    ["src/A.ts", "D:/x.md"],
  )
})

test("other platforms keep paths that differ in case apart", () => {
  assert.deepEqual(shownPaths(["src/A.ts", "/work/repo/src/a.ts", "src/a.ts"], "/work/repo", "linux"), ["src/A.ts", "src/a.ts"])
})

test("only a real parent step counts as outside the folder", () => {
  assert.deepEqual(shownPaths(["..notes/a.md", "..env", "../other/b.md", ".."], "/work/repo", "linux"), ["..notes/a.md", "..env", "/work/other/b.md", "/work"])
  assert.deepEqual(shownPaths(["..notes\\a.md", "..\\other\\b.md"], "C:\\work\\repo", "win32"), ["..notes/a.md", "C:/work/other/b.md"])
})
