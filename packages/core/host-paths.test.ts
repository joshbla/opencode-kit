import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  isInsideDirectory,
  isStrictAbsolutePath,
  removeLinkOrJunctionSync,
  renameWithRetrySync,
  sameHostPath,
} from "./runtime.ts"

const failure = (code: string) => Object.assign(new Error(code), { code })

function withTempDir(run: (dir: string) => void): void {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "core-host-paths-")))
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test("sameHostPath resolves links and ignores case only on Windows", () => {
  withTempDir(dir => {
    const real = join(dir, "real")
    const link = join(dir, "link")
    mkdirSync(real)
    symlinkSync(real, link, "junction")
    assert.equal(sameHostPath(real, link), true)
    assert.equal(sameHostPath(real, dir), false)
  })
  assert.equal(sameHostPath("C:\\Missing\\App", "c:/missing/x/../app", "win32"), true)
  assert.equal(sameHostPath("C:\\Missing\\App", "D:\\Missing\\App", "win32"), false)
  assert.equal(sameHostPath("/missing/App", "/missing/x/../App", "linux"), true)
  assert.equal(sameHostPath("/missing/App", "/missing/app", "linux"), false)
})

test("isInsideDirectory accepts the directory and its contents, including names that start with two dots", () => {
  const cases: [string, string, NodeJS.Platform, boolean][] = [
    ["/a", "/a", "linux", true],
    ["/a", "/a/b/c", "linux", true],
    ["/a", "/a/..foo", "linux", true],
    ["/a", "/", "linux", false],
    ["/a", "/ab", "linux", false],
    ["/a", "/A/b", "linux", false],
    ["C:\\Repo", "c:\\repo\\src", "win32", true],
    ["C:\\Repo", "C:\\Repo\\..foo", "win32", true],
    ["C:\\Repo", "C:\\Repo2", "win32", false],
    ["C:\\Repo", "D:\\Repo\\src", "win32", false],
    ["\\\\Server\\Share\\a", "\\\\server\\share\\A\\b", "win32", true],
  ]
  for (const [parent, child, platform, expected] of cases) {
    assert.equal(isInsideDirectory(parent, child, platform), expected, `${parent} > ${child}`)
  }
})

test("isStrictAbsolutePath requires a drive or share root on Windows", () => {
  for (const path of ["C:\\x", "c:/x", "\\\\server\\share", "\\\\server\\share\\x"]) assert.equal(isStrictAbsolutePath(path, "win32"), true, path)
  for (const path of ["/opt/x", "\\x", "C:x", "x", "", "\\\\server"]) assert.equal(isStrictAbsolutePath(path, "win32"), false, path)
  assert.equal(isStrictAbsolutePath("/opt/x", "darwin"), true)
  assert.equal(isStrictAbsolutePath("C:\\x", "linux"), false)
})

test("renameWithRetrySync retries transient Windows failures a bounded number of times", () => {
  const attempt = (platform: NodeJS.Platform, code: string, failures: number) => {
    let calls = 0
    let slept = 0
    const run = () => renameWithRetrySync("a", "b", platform, {
      rename: () => { calls += 1; if (calls <= failures) throw failure(code) },
      sleep: ms => { slept += ms },
    })
    return { run, calls: () => calls, slept: () => slept }
  }
  for (const code of ["EPERM", "EBUSY", "EACCES"]) {
    const transient = attempt("win32", code, 3)
    transient.run()
    assert.equal(transient.calls(), 4)
  }
  const permanent = attempt("win32", "EPERM", Infinity)
  assert.throws(permanent.run, { code: "EPERM" })
  assert.equal(permanent.calls(), 10)
  assert.ok(permanent.slept() < 2000)
  for (const [platform, code] of [["linux", "EPERM"], ["win32", "ENOENT"]] as const) {
    const once = attempt(platform, code, Infinity)
    assert.throws(once.run, { code })
    assert.equal(once.calls(), 1)
  }
  withTempDir(dir => {
    writeFileSync(join(dir, "a"), "content")
    renameWithRetrySync(join(dir, "a"), join(dir, "b"))
    assert.equal(readFileSync(join(dir, "b"), "utf8"), "content")
  })
})

test("removeLinkOrJunctionSync removes only the link and never its target", () => {
  withTempDir(dir => {
    const target = join(dir, "target")
    const link = join(dir, "link")
    mkdirSync(target)
    writeFileSync(join(target, "keep.txt"), "keep")
    symlinkSync(target, link, "junction")

    const calls: string[] = []
    const rmdir = (path: string) => { calls.push(path) }
    for (const code of ["EPERM", "EISDIR"]) removeLinkOrJunctionSync(link, "win32", { unlink: () => { throw failure(code) }, rmdir })
    assert.deepEqual(calls, [link, link])
    assert.throws(() => removeLinkOrJunctionSync(link, "linux", { unlink: () => { throw failure("EPERM") }, rmdir }), { code: "EPERM" })

    removeLinkOrJunctionSync(link)
    assert.equal(existsSync(link), false)
    assert.equal(readFileSync(join(target, "keep.txt"), "utf8"), "keep")
    assert.throws(() => removeLinkOrJunctionSync(target), /not a symbolic link or junction/)
    assert.throws(() => removeLinkOrJunctionSync(link), { code: "ENOENT" })
  })
})
