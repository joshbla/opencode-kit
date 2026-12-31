import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix, win32 } from "node:path"
import { test } from "node:test"
import {
  REQUIRED_COMPAT_PACKAGES,
  compareSemver,
  compatOverride,
  compatPackage,
  detectHost,
  evaluateCompatibility,
  loadCompatManifest,
  parseCompatManifest,
  parseSemver,
  resolveCompatManifestPath,
  resolveInstalledPackageDir,
  satisfiesRange,
  type CompatFs,
  type CompatManifest,
  type DetectHostOptions,
  type HostInfo,
} from "./compat.ts"

const publicManifest: CompatManifest = {
  schemaVersion: 1,
  pinnedVersion: "2.7.0",
  effectAbi: "4.1.0",
  supportedHostRange: ">=2.7.0 <2.8.0",
  guiContract: "1.23",
  compactionCapsVersion: "2.7.0",
  overrides: { "context-gauge": { pinnedVersion: "2.7.0", guiContract: "1.23" } },
  packages: { "@opencode/plugin": "2.7.0", "@opencode/schema": "2.7.0", effect: "4.1.0" },
}

const manifest: CompatManifest = {
  ...publicManifest,
  packages: { ...publicManifest.packages, "@example/parent-pkg": "1.4.0", "@example/nested-dep": "2.3.0" },
}

const exampleNestedParents: Readonly<Record<string, readonly string[]>> = {
  "@example/nested-dep": ["@example/parent-pkg"],
}

const parse = (change: Record<string, unknown>) => parseCompatManifest(JSON.stringify({ ...manifest, ...change }))

test("versions are strict releases compared numerically", () => {
  assert.deepEqual(parseSemver("2.10.3"), { major: 2, minor: 10, patch: 3 })
  for (const bad of ["", "2.7", "v2.7.0", "2.7.0-beta.1", "2.7.0+build", "02.7.0", "2.7.00", " 2.7.0", "2.7.0\n", "2.7.x", "2.7.99999999999999999999"]) {
    assert.throws(() => parseSemver(bad), /Invalid version/, JSON.stringify(bad))
  }
  assert.ok(compareSemver("2.10.0", "2.9.9") > 0)
  assert.ok(compareSemver("1.99.99", "2.0.0") < 0)
  assert.ok(compareSemver("2.7.1", "2.7.10") < 0)
  assert.equal(compareSemver("2.7.0", "2.7.0"), 0)
})

test("ranges honor their bounds and reject every other form", () => {
  const cases: [string, string, boolean][] = [
    ["2.7.0", ">=2.7.0 <2.8.0", true], ["2.7.99", ">=2.7.0 <2.8.0", true], ["2.8.0", ">=2.7.0 <2.8.0", false], ["2.6.9", ">=2.7.0 <2.8.0", false],
    ["2.8.0", ">=2.7.0 <=2.8.0", true], ["2.8.1", ">=2.7.0 <=2.8.0", false], ["2.7.0", ">=2.7.0 <=2.7.0", true],
    ["2.7.0", "2.7.0", true], ["2.7.1", "2.7.0", false],
  ]
  for (const [version, range, expected] of cases) assert.equal(satisfiesRange(version, range), expected, `${version} in ${range}`)
  for (const bad of ["", "*", "^2.7.0", "~2.7.0", ">=2.7.0", "<2.8.0", ">2.7.0 <2.8.0", ">=2.7.0  <2.8.0", ">=2.7.0 <2.8", ">=2.8.0 <2.7.0", ">=2.7.0 <2.7.0", ">=2.7.0 <2.8.0 || 3.0.0"]) {
    assert.throws(() => satisfiesRange("2.7.0", bad), /Invalid version/, bad)
  }
})

test("the manifest parser accepts both minimal core manifests and extended manifests with extra packages", () => {
  assert.deepEqual(parse({}), manifest)
  assert.deepEqual(parseCompatManifest(JSON.stringify(publicManifest)), publicManifest)
  assert.deepEqual(REQUIRED_COMPAT_PACKAGES, ["@opencode/plugin", "@opencode/schema", "effect"])
  assert.throws(() => parseCompatManifest("{"), /Invalid opencode-compat\.json/)
  assert.throws(() => parseCompatManifest("[]"), /must be an object/)
  assert.throws(() => parse({ schemaVersion: 2 }), /Unsupported schemaVersion 2/)
  assert.throws(() => parse({ effectAbi: undefined }), /missing effectAbi/)
  assert.throws(() => parse({ extra: true }), /unknown keys: extra/)
  assert.throws(() => parse({ pinnedVersion: "2.7" }), /pinnedVersion: Invalid version/)
  assert.throws(() => parse({ guiContract: "1.23.0" }), /invalid GUI contract/)
  assert.throws(() => parse({ supportedHostRange: ">=2.8.0 <2.9.0" }), /outside supportedHostRange/)
  assert.throws(() => parse({ supportedHostRange: "^2.7.0" }), /Invalid version range/)
  assert.throws(() => parse({ packages: { ...manifest.packages, "@opencode/schema": "2.6.7" } }), /@opencode\/schema must equal pinnedVersion/)
  assert.throws(() => parse({ packages: { ...manifest.packages, effect: "4.0.6" } }), /effect must equal effectAbi/)
  assert.throws(() => parse({ packages: { effect: "4.1.0" } }), /packages is missing/)
  assert.throws(() => parse({ packages: { ...publicManifest.packages, "@example/parent-pkg": "not-semver" } }), /packages\.@example\/parent-pkg: Invalid version/)
  for (const badName of ["", " ", "../escape", "@scope/a/b", "UPPERCASE", "@scope/.."]) {
    assert.throws(() => parse({ packages: { ...publicManifest.packages, [badName]: "1.0.0" } }), /invalid package name/, JSON.stringify(badName))
  }
  assert.throws(() => parse({ overrides: { "context-gauge": { pinnedVersion: "2.7.0" } } }), /missing guiContract/)
  assert.equal(compatOverride(manifest, "context-gauge").pinnedVersion, "2.7.0")
  assert.throws(() => compatOverride(manifest, "toString"), /no override named toString/)
  assert.equal(compatPackage(manifest, "@example/nested-dep"), "2.3.0")
  assert.equal(compatPackage(manifest, "@example/parent-pkg"), "1.4.0")
  assert.throws(() => compatPackage(publicManifest, "@example/nested-dep"), /no pinned package named @example\/nested-dep/)
  assert.throws(() => compatPackage(publicManifest, "toString"), /no pinned package named toString/)
})

test("the repository's manifest is valid and bundled node_modules manifests resolve cleanly", () => {
  assert.equal(loadCompatManifest().schemaVersion, 1)

  const tempRoot = mkdtempSync(join(tmpdir(), "compat-manifest-resolve-"))
  try {
    const repoDir = join(tempRoot, "repo")
    const repoPkgDir = join(repoDir, "packages", "core")
    const installedPkgDir = join(tempRoot, "app", "node_modules", "@opencode-kit", "core")
    const explicitDir = join(tempRoot, "explicit")
    mkdirSync(repoPkgDir, { recursive: true })
    mkdirSync(installedPkgDir, { recursive: true })
    mkdirSync(explicitDir, { recursive: true })

    writeFileSync(join(repoDir, "opencode-compat.json"), JSON.stringify(manifest), "utf8")
    writeFileSync(join(explicitDir, "opencode-compat.json"), JSON.stringify(manifest), "utf8")

    // Explicit directory always wins.
    assert.equal(resolveCompatManifestPath(explicitDir, installedPkgDir, repoDir), join(explicitDir, "opencode-compat.json"))
    assert.equal(loadCompatManifest(explicitDir).pinnedVersion, manifest.pinnedVersion)

    // Repo checkout resolves ../../opencode-compat.json when no bundled copy exists inside packages/core.
    assert.equal(resolveCompatManifestPath(undefined, repoPkgDir, repoDir), join(repoDir, "opencode-compat.json"))

    // Installed node_modules package resolves bundled opencode-compat.json and never reads ../../opencode-compat.json.
    assert.equal(resolveCompatManifestPath(undefined, installedPkgDir, repoDir), join(installedPkgDir, "opencode-compat.json"))
    writeFileSync(join(installedPkgDir, "opencode-compat.json"), JSON.stringify(manifest), "utf8")
    assert.equal(resolveCompatManifestPath(undefined, installedPkgDir, repoDir), join(installedPkgDir, "opencode-compat.json"))
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

type Fake = { executables?: string[]; files?: Record<string, string>; directories?: string[] }

function fakeFs({ executables = [], files = {}, directories = [] }: Fake): CompatFs {
  return {
    isExecutable: path => executables.includes(path),
    isFile: path => executables.includes(path) || Object.hasOwn(files, path),
    isDirectory: path => directories.includes(path) || Object.keys(files).some(file => file.startsWith(`${path}/`) || file.startsWith(`${path}\\`)),
    readText: path => Object.hasOwn(files, path) ? files[path] : undefined,
  }
}

function packageFiles(
  platform: NodeJS.Platform,
  root: string,
  targetManifest: CompatManifest = manifest,
): Record<string, string> {
  const { join } = platform === "win32" ? win32 : posix
  return Object.fromEntries(Object.entries(targetManifest.packages).map(([name, version]) => [
    join(root, "node_modules", name, "package.json"),
    JSON.stringify({ version, ...(name === "@opencode/plugin" ? { dependencies: { effect: "4.1.0" } } : {}) }),
  ]))
}

function detect(platform: NodeJS.Platform, fake: Fake, options: Omit<DetectHostOptions, "fs" | "platform"> = {}): HostInfo {
  const root = platform === "win32" ? "C:\\repo" : "/repo"
  const { join } = platform === "win32" ? win32 : posix
  return detectHost({
    platform, root, env: {}, exec: () => "opencode v2.7.0\n", ...options,
    fs: fakeFs({
      ...fake,
      files: {
        [join(root, "opencode-compat.json")]: JSON.stringify(manifest),
        ...packageFiles(platform, root),
        ...fake.files,
      },
    }),
  })
}

const appBinary = "/Applications/OpenCode.app/Contents/Resources/opencode-cli"

test("macOS finds the app's CLI first, then PATH", () => {
  const desktop = detect("darwin", { executables: [appBinary, "/usr/local/bin/opencode"], directories: ["/Applications/OpenCode.app"] }, { env: { PATH: "/usr/local/bin" } })
  assert.equal(desktop.surface, "desktop")
  assert.deepEqual(desktop.binary, { status: "found", path: appBinary, version: "2.7.0" })
  assert.equal(desktop.repoEffectAbi, "4.1.0")
  assert.equal(desktop.hostEffectAbi, undefined)
  assert.equal(evaluateCompatibility(manifest, desktop).status, "ok")

  const headless = detect("darwin", { executables: ["/usr/local/bin/opencode"] }, { env: { PATH: "/usr/bin:/usr/local/bin" } })
  assert.equal(headless.surface, "headless")
  assert.deepEqual(headless.binary, { status: "found", path: "/usr/local/bin/opencode", version: "2.7.0" })
})

test("Linux searches PATH with POSIX rules and skips package-local bins and relative entries", () => {
  const PATH = "/repo/node_modules/.bin:bin::/opt/my tools:/usr/bin"
  const host = detect("linux", { executables: ["/repo/node_modules/.bin/opencode", "bin/opencode", "/opt/my tools/opencode-cli", "/usr/bin/opencode"] }, { env: { PATH } })
  assert.equal(host.surface, "headless")
  assert.deepEqual(host.binary, { status: "found", path: "/opt/my tools/opencode-cli", version: "2.7.0" })
  const entry = "/home/alice/.local/share/applications/ai.opencode.desktop.desktop"
  assert.equal(detect("linux", { files: { [entry]: "" } }, { env: { HOME: "/home/alice" } }).surface, "desktop")
})

test("Windows searches PATH with Windows rules and ignores variable-name case", () => {
  const binary = "C:\\Tools\\opencode.exe"
  const env = { Path: "C:\\Windows;\"C:\\Tools\"", LocalAppData: "C:\\Users\\alice\\AppData\\Local" }
  const host = detect("win32", { executables: [binary] }, { env })
  assert.deepEqual(host.binary, { status: "found", path: binary, version: "2.7.0" })
  assert.equal(host.surface, "headless")
  assert.equal(evaluateCompatibility(manifest, host).status, "ok")
  const app = "C:\\Users\\alice\\AppData\\Local\\Programs\\@opencode-aidesktop\\OpenCode.exe"
  assert.equal(detect("win32", { files: { [app]: "" } }, { env }).surface, "desktop")
  const desktopExe = "C:\\Users\\alice\\AppData\\Local\\Programs\\@opencode-aidesktop\\opencode-desktop.exe"
  const bundledCli = "C:\\Users\\alice\\AppData\\Local\\Programs\\@opencode-aidesktop\\opencode-cli.exe"
  const desktopHost = detect("win32", { files: { [desktopExe]: "" }, executables: [bundledCli, binary] }, { env })
  assert.equal(desktopHost.surface, "desktop")
  assert.deepEqual(desktopHost.binary, { status: "found", path: bundledCli, version: "2.7.0" })
})

test("explicit binaries take precedence and never give way to another one", () => {
  const executables = ["/a/cli", "/b/cli", "/c/OpenCode.app/Contents/Resources/opencode-cli", appBinary]
  const env = { V2_TEST_BINARY_PATH: "/b/cli", V2_TEST_APP_PATH: "/c/OpenCode.app" }
  const path = (options: Omit<DetectHostOptions, "fs" | "platform">) => {
    const { binary } = detect("darwin", { executables }, options)
    return binary.status === "found" ? binary.path : binary.status
  }
  assert.equal(path({ binaryPath: "/a/cli", env }), "/a/cli")
  assert.equal(path({ env }), "/b/cli")
  assert.equal(path({ env: { V2_TEST_APP_PATH: env.V2_TEST_APP_PATH } }), executables[2])
  for (const missing of [{ binaryPath: "/none" }, { env: { V2_TEST_BINARY_PATH: "/none" } }, { env: { V2_TEST_APP_PATH: "/none.app" } }]) assert.equal(path(missing), "missing")
})

test("only a 2.x.y answer counts as a version, asked with a minimal environment", () => {
  const read = (exec: DetectHostOptions["exec"], env: NodeJS.ProcessEnv = {}) => detect("darwin", { executables: [appBinary] }, { exec, env }).binary
  assert.equal(read(() => "2.7.4\n").status, "found")
  for (const output of ["1.18.7", "opencode v3.0.0", "2.7", "2.7.0-beta.1", "warning\n2.7.0", ""]) assert.equal(read(() => output).status, "unreadable", output)
  const failed = read(() => { throw new Error("spawn EACCES") })
  assert.ok(failed.status === "unreadable" && failed.reason.includes("EACCES"))
  read((binary, args, env) => {
    assert.equal(binary, appBinary)
    assert.deepEqual(args, ["--version"])
    assert.deepEqual(env, { PATH: "/usr/bin", HOME: "/home/alice" })
    return "2.7.0"
  }, { PATH: "/usr/bin", HOME: "/home/alice", OPENCODE_CONFIG: "/x", NODE_OPTIONS: "--inspect" })
})

test("package detection honors nestedParents before hoisted copies and reports damaged packages", () => {
  const host = detect("linux", { files: {
    "/repo/node_modules/@example/parent-pkg/node_modules/@example/nested-dep/package.json": '{"version":"2.2.0"}',
    "/repo/node_modules/@opencode/schema/package.json": "{",
    "/repo/node_modules/@opencode/plugin/package.json": '{"version":"2.7.0","dependencies":{"effect":"4.1.0"},"peerDependencies":{"effect":"4.2.0"}}',
  } }, { nestedParents: exampleNestedParents })
  assert.deepEqual(host.packages["@example/nested-dep"], { status: "found", version: "2.2.0" })
  assert.equal(host.packages["@opencode/schema"].status, "unreadable")
  assert.equal(host.repoEffectAbi, undefined)

  // Without nestedParents, detectHost reads only the hoisted copy.
  const hoistedOnly = detect("linux", { files: {
    "/repo/node_modules/@example/parent-pkg/node_modules/@example/nested-dep/package.json": '{"version":"2.2.0"}',
  } })
  assert.deepEqual(hoistedOnly.packages["@example/nested-dep"], { status: "found", version: "2.3.0" })

  const empty = detectHost({ platform: "linux", root: "/empty", env: {}, fs: fakeFs({}), exec: () => assert.fail("nothing to run") })
  assert.ok(Object.values(empty.packages).every(item => item?.status === "missing"))
})

test("packages resolve to nested parents in order when configured, otherwise hoisted", () => {
  const root = mkdtempSync(join(tmpdir(), "compat-resolve-"))
  try {
    const modules = join(root, "node_modules")
    const hoisted = join(modules, "@example", "nested-dep")
    const nestedFirst = join(modules, "@example", "parent-pkg", "node_modules", "@example", "nested-dep")
    const nestedSecond = join(modules, "@example", "fallback-parent", "node_modules", "@example", "nested-dep")
    const parents = { "@example/nested-dep": ["@example/parent-pkg", "@example/fallback-parent"] }

    assert.equal(resolveInstalledPackageDir(root, "@example/nested-dep", { nestedParents: parents }), undefined)
    mkdirSync(hoisted, { recursive: true })
    assert.equal(resolveInstalledPackageDir(root, "@example/nested-dep"), hoisted)
    assert.equal(resolveInstalledPackageDir(root, "@example/nested-dep", { nestedParents: parents }), hoisted)

    mkdirSync(nestedSecond, { recursive: true })
    // Without nestedParents, nested copies are ignored in favor of hoisted.
    assert.equal(resolveInstalledPackageDir(root, "@example/nested-dep"), hoisted)
    assert.equal(resolveInstalledPackageDir(root, "@example/nested-dep", { nestedParents: parents }), nestedSecond)

    mkdirSync(nestedFirst, { recursive: true })
    assert.equal(resolveInstalledPackageDir(root, "@example/nested-dep", { nestedParents: parents }), nestedFirst)

    mkdirSync(join(modules, "@example", "parent-pkg", "node_modules", "effect"), { recursive: true })
    assert.equal(resolveInstalledPackageDir(root, "effect", { nestedParents: parents }), undefined)
    mkdirSync(join(modules, "effect"))
    assert.equal(resolveInstalledPackageDir(root, "effect", { nestedParents: parents }), join(modules, "effect"))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test("the host's effect version comes only from a probe of the found binary", () => {
  const probed: string[] = []
  const probeEffectAbi = (binary: string) => { probed.push(binary); return "4.2.0" }
  const host = detect("darwin", { executables: [appBinary] }, { probeEffectAbi })
  assert.deepEqual([host.repoEffectAbi, host.hostEffectAbi], ["4.1.0", "4.2.0"])
  assert.equal(detect("darwin", {}, { probeEffectAbi }).hostEffectAbi, undefined)
  assert.deepEqual(probed, [appBinary])
})

const healthy: HostInfo = detect("darwin", { executables: [appBinary], directories: ["/Applications/OpenCode.app"] })
const running = (version: string, hostEffectAbi?: string): HostInfo => ({ ...healthy, hostEffectAbi, binary: { status: "found", path: appBinary, version } })
const codes = (host: HostInfo) => {
  const { status, warnings, errors } = evaluateCompatibility(manifest, host)
  return { status, warnings: warnings.map(issue => issue.code), errors: errors.map(issue => issue.code) }
}

test("drift inside the range warns only with a matching host effect version, and drift outside it fails", () => {
  assert.deepEqual(evaluateCompatibility(manifest, healthy), { status: "ok", warnings: [], errors: [] })
  assert.equal(codes(running("2.7.0", "4.1.0")).status, "ok")
  assert.deepEqual(codes(running("2.7.0", "4.2.0")), { status: "fail", warnings: [], errors: ["host-abi-mismatch"] })

  const drifted = evaluateCompatibility(manifest, running("2.7.3", "4.1.0"))
  assert.equal(drifted.status, "warn")
  assert.deepEqual([drifted.warnings[0].code, drifted.warnings[0].expected, drifted.warnings[0].actual], ["host-drift", "2.7.0", "2.7.3"])

  // The repository's own packages all match here, which must not count as evidence about the host.
  const unverified = evaluateCompatibility(manifest, running("2.7.3"))
  assert.deepEqual([unverified.status, unverified.warnings, unverified.errors.map(issue => issue.code)], ["fail", [], ["host-abi-unverified"]])
  assert.match(unverified.errors[0].message, /npm run opencode:bump -- 2\.7\.3/)
  const mismatched = evaluateCompatibility(manifest, running("2.7.3", "4.2.0"))
  assert.deepEqual([mismatched.status, mismatched.warnings, mismatched.errors.map(issue => issue.code)], ["fail", [], ["host-abi-mismatch"]])
  assert.match(mismatched.errors[0].message, /npm run opencode:bump -- 2\.7\.3 --effect 4\.2\.0/)

  for (const version of ["2.8.0", "2.6.7"]) assert.deepEqual(codes(running(version, "4.1.0")), { status: "fail", warnings: [], errors: ["host-out-of-range"] })
})

test("a missing or unreadable binary, ABI mismatch or package mismatch fails", () => {
  const fail = (...errors: string[]) => ({ status: "fail", warnings: [], errors })
  assert.deepEqual(codes({ ...healthy, binary: { status: "missing", reason: "none" } }), fail("host-missing"))
  assert.deepEqual(codes({ ...healthy, binary: { status: "unreadable", path: "/x", reason: "bad" } }), fail("host-unreadable"))
  assert.deepEqual(codes({ ...healthy, repoEffectAbi: "4.2.0" }), fail("effect-abi-mismatch"))
  assert.deepEqual(codes({ ...healthy, repoEffectAbi: undefined }), fail("effect-abi-mismatch"))
  for (const name of Object.keys(manifest.packages)) {
    const result = evaluateCompatibility(manifest, { ...healthy, packages: { ...healthy.packages, [name]: { status: "found", version: "9.9.9" } } })
    assert.deepEqual(result.errors.map(issue => [issue.code, issue.package, issue.actual]), [["package-mismatch", name, "9.9.9"]])
  }
  assert.deepEqual(codes({ ...running("2.7.3", "4.1.0"), packages: { ...healthy.packages, effect: { status: "missing" } } }), { status: "fail", warnings: ["host-drift"], errors: ["package-missing"] })
  assert.deepEqual(codes({ ...healthy, repoEffectAbi: undefined, packages: { ...healthy.packages, "@opencode/plugin": { status: "missing" } } }), fail("package-missing"))
})

test("core-only manifests pass with zero extra packages while extended manifests fail closed when extras are missing", () => {
  const root = "/public-repo"
  const publicHost = detectHost({
    platform: "darwin",
    root,
    env: {},
    exec: () => "opencode v2.7.0\n",
    fs: fakeFs({
      executables: [appBinary],
      directories: ["/Applications/OpenCode.app"],
      files: {
        [`${root}/opencode-compat.json`]: JSON.stringify(publicManifest),
        ...packageFiles("darwin", root, publicManifest),
      },
    }),
  })
  assert.deepEqual(Object.keys(publicHost.packages).sort(), [...REQUIRED_COMPAT_PACKAGES].sort())
  assert.deepEqual(evaluateCompatibility(publicManifest, publicHost), { status: "ok", warnings: [], errors: [] })

  // Evaluating the extended manifest against the core-only host fails closed for both missing extra packages.
  const extendedResult = evaluateCompatibility(manifest, publicHost)
  assert.equal(extendedResult.status, "fail")
  assert.deepEqual(
    extendedResult.errors.map(issue => [issue.code, issue.package]),
    [["package-missing", "@example/parent-pkg"], ["package-missing", "@example/nested-dep"]],
  )

  // detectHost without opencode-compat.json defaults to REQUIRED_COMPAT_PACKAGES; explicit packages/manifest overrides work.
  const noManifestHost = detectHost({
    platform: "linux",
    root: "/bare",
    env: {},
    fs: fakeFs({ files: packageFiles("linux", "/bare", publicManifest) }),
    exec: () => "2.7.0",
  })
  assert.deepEqual(Object.keys(noManifestHost.packages).sort(), [...REQUIRED_COMPAT_PACKAGES].sort())

  const explicitPackagesHost = detectHost({
    platform: "linux",
    root: "/bare",
    env: {},
    packages: ["@example/extra-pkg"],
    fs: fakeFs({ files: packageFiles("linux", "/bare", publicManifest) }),
    exec: () => "2.7.0",
  })
  assert.deepEqual(explicitPackagesHost.packages["@example/extra-pkg"], { status: "missing" })

  // Malformed opencode-compat.json at root fails closed rather than silently falling back.
  assert.throws(
    () =>
      detectHost({
        platform: "linux",
        root: "/corrupt",
        env: {},
        fs: fakeFs({ files: { "/corrupt/opencode-compat.json": "{bad-json" } }),
        exec: () => "2.7.0",
      }),
    /Invalid opencode-compat\.json/,
  )
})
