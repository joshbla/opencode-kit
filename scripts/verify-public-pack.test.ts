// Unit tests for building and verifying packages. They use temporary fixtures only: no network and no OpenCode binary.
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import {
  buildPublicPackages,
  resolveStageDirectory,
  STAGE_MARKER_FILE,
  verifyBuiltStage,
  rewriteNestedPluginManifest,
  rewriteTopLevelManifest,
  topologicalSortWorkspaces,
} from "./build-public-packages.ts"
import { MIT_LICENSE_TEXT } from "./check-public-readiness.ts"
import {
  auditExtractedPackage,
  auditPackedFiles,
  auditTarballContent,
  blankHomeEnv,
  buildDisposableServerConfig,
  buildTarballInstallManifest,
  collectImportableSpecifiers,
  discoverPublicWorkspaces,
  evaluateImportProbe,
  findUndeclaredImports,
  matchForbiddenPackedFile,
  parseVerifyArgs,
  verifyInstalledBins,
  verifyInstalledPackages,
  type WorkspaceManifest,
} from "./verify-public-pack.ts"

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function writeJson(filePath: string, data: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8")
}

describe("parseVerifyArgs", () => {
  it("parses defaults and flags cleanly", () => {
    const defaults = parseVerifyArgs([], "/fake/repo")
    assert.deepEqual(defaults, {
      root: resolve("/fake/repo"),
      skipServer: false,
      concurrency: 4,
      json: false,
      keepTemp: false,
      help: false,
    })

    const custom = parseVerifyArgs(
      ["--root", "/custom/root", "--concurrency", "2", "--skip-server", "--json", "--keep-temp"],
      "/fake/repo",
    )
    assert.deepEqual(custom, {
      root: resolve("/custom/root"),
      skipServer: true,
      concurrency: 2,
      json: true,
      keepTemp: true,
      help: false,
    })

    assert.equal(parseVerifyArgs(["--stage-dir", "/built/stage"], "/fake/repo").stageDir, resolve("/built/stage"))
    assert.equal(parseVerifyArgs(["--help"], "/fake/repo").help, true)
    assert.equal(parseVerifyArgs(["-h"], "/fake/repo").help, true)
  })

  it("rejects invalid concurrency, unknown flags, and positional arguments", () => {
    assert.throws(() => parseVerifyArgs(["--concurrency", "0"]), /positive integer/)
    assert.throws(() => parseVerifyArgs(["--concurrency=-3"]), /positive integer/)
    assert.throws(() => parseVerifyArgs(["--concurrency", "abc"]), /positive integer/)
    assert.throws(() => parseVerifyArgs(["--unknown-flag"]))
    assert.throws(() => parseVerifyArgs(["extra-arg"]))
  })
})

describe("discoverPublicWorkspaces", () => {
  it("discovers only non-private packages sorted by package name", () => {
    withTempDir("verify-public-pack-discover-", root => {
      const packages = join(root, "packages")
      mkdirSync(join(packages, "zeta"), { recursive: true })
      mkdirSync(join(packages, "alpha"), { recursive: true })
      mkdirSync(join(packages, "secret-pkg"), { recursive: true })
      mkdirSync(join(packages, "no-manifest"), { recursive: true })
      mkdirSync(join(packages, ".hidden"), { recursive: true })

      writeJson(join(packages, "zeta", "package.json"), {
        name: "@opencode-kit/zeta",
        version: "0.1.0",
        license: "MIT",
        exports: { ".": "./index.ts" },
      })
      writeJson(join(packages, "alpha", "package.json"), {
        name: "@opencode-kit/alpha",
        version: "0.1.0",
        private: false,
        license: "MIT",
        exports: { ".": "./index.ts" },
      })
      writeJson(join(packages, "secret-pkg", "package.json"), {
        name: "@opencode-kit/secret-pkg",
        version: "0.0.0",
        private: true,
      })
      writeJson(join(packages, ".hidden", "package.json"), {
        name: "@opencode-kit/hidden",
        version: "0.1.0",
      })

      const discovered = discoverPublicWorkspaces(root)
      assert.deepEqual(
        discovered.map(item => ({ name: item.name, relDir: item.relDir })),
        [
          { name: "@opencode-kit/alpha", relDir: "packages/alpha" },
          { name: "@opencode-kit/zeta", relDir: "packages/zeta" },
        ],
      )
    })
  })

  it("rejects duplicate public package names and missing packages directory", () => {
    withTempDir("verify-public-pack-dup-", root => {
      assert.throws(() => discoverPublicWorkspaces(root), /Packages directory not found/)

      const packages = join(root, "packages")
      mkdirSync(join(packages, "one"), { recursive: true })
      mkdirSync(join(packages, "two"), { recursive: true })
      writeJson(join(packages, "one", "package.json"), { name: "@opencode-kit/same", version: "0.1.0" })
      writeJson(join(packages, "two", "package.json"), { name: "@opencode-kit/same", version: "0.1.0" })

      assert.throws(() => discoverPublicWorkspaces(root), /Duplicate public workspace name/)
    })
  })
})

describe("auditPackedFiles", () => {
  const baseManifest: WorkspaceManifest = {
    name: "@opencode-kit/sample",
    version: "0.1.0",
    license: "MIT",
    type: "module",
    exports: {
      ".": { types: "./index.d.ts", default: "./index.js" },
      "./sub": { types: "./sub/entry.d.ts", default: "./sub/entry.js" },
    },
    bin: {
      "sample-cli": "./cli.js",
    },
  }

  it("passes a valid compiled tarball with all exports, declarations, bins, LICENSE, README, and MIT license", () => {
    const result = auditPackedFiles(baseManifest, [
      "package/package.json",
      "package/README.md",
      "package/LICENSE",
      "package/index.js",
      "package/index.d.ts",
      "package/sub/entry.js",
      "package/sub/entry.d.ts",
      "package/cli.js",
      "package/cli.d.ts",
    ])
    assert.equal(result.ok, true)
    assert.deepEqual(result.errors, [])
    assert.equal(result.fileCount, 9)
  })

  it("accepts package-relative file entries from npm pack --json", () => {
    const result = auditPackedFiles(baseManifest, [
      "package.json",
      "README.md",
      "LICENSE",
      "index.js",
      "index.d.ts",
      "sub/entry.js",
      "sub/entry.d.ts",
      "cli.js",
    ])
    assert.equal(result.ok, true)
    assert.deepEqual(result.errors, [])
  })

  it("detects missing required files (package.json, README, LICENSE, core compat manifest), exports, and bins", () => {
    const result = auditPackedFiles(baseManifest, [
      "package/index.js",
    ])
    assert.equal(result.ok, false)
    assert.ok(result.errors.some(err => err.includes("package/package.json")))
    assert.ok(result.errors.some(err => err.includes("package/README.md")))
    assert.ok(result.errors.some(err => err.includes("package/LICENSE")))
    assert.ok(result.errors.some(err => err.includes("./index.d.ts")))
    assert.ok(result.errors.some(err => err.includes("./sub/entry.js")))
    assert.ok(result.errors.some(err => err.includes("sample-cli") && err.includes("./cli.js")))

    const coreResult = auditPackedFiles(
      { ...baseManifest, name: "@opencode-kit/core", exports: { ".": { types: "./index.d.ts", default: "./index.js" } }, bin: undefined },
      ["package/package.json", "package/README.md", "package/LICENSE", "package/index.js", "package/index.d.ts"],
    )
    assert.equal(coreResult.ok, false)
    assert.ok(coreResult.errors.some(err => err.includes("package/opencode-compat.json")))
  })

  it("rejects raw .ts files and every forbidden file pattern at root and nested depths", () => {
    const forbidden = [
      "package/raw.ts",
      "package/sub/raw.ts",
      "package/index.test.ts",
      "package/index.test.js",
      "package/sub/nested.test.d.ts",
      "package/server.system.test.js",
      "package/tsconfig.json",
      "package/gui/tsconfig.json",
      "package/.tsbuild/index.d.ts",
      "package/.env",
      "package/.env.local",
      "package/synthetic-site.ts",
      "package/synthetic-site.js",
    ]
    for (const file of forbidden) {
      assert.notEqual(matchForbiddenPackedFile(file), null, `Expected ${file} to be flagged as forbidden`)
    }
    assert.equal(matchForbiddenPackedFile("package/index.d.ts"), null)

    const result = auditPackedFiles(baseManifest, [
      "package/package.json",
      "package/README.md",
      "package/LICENSE",
      "package/index.js",
      "package/index.d.ts",
      "package/sub/entry.js",
      "package/sub/entry.d.ts",
      "package/cli.js",
      ...forbidden,
    ])
    assert.equal(result.ok, false)
    assert.equal(result.errors.length, forbidden.length)
  })

  it("rejects private: true and non-MIT licenses in packed manifests", () => {
    const result = auditPackedFiles(
      { ...baseManifest, private: true, license: "UNLICENSED" },
      [
        "package/package.json",
        "package/README.md",
        "package/LICENSE",
        "package/index.js",
        "package/index.d.ts",
        "package/sub/entry.js",
        "package/sub/entry.d.ts",
        "package/cli.js",
      ],
    )
    assert.equal(result.ok, false)
    assert.ok(result.errors.some(err => err.includes("private === true")))
    assert.ok(result.errors.some(err => err.includes('license === "MIT"')))
  })
})

describe("buildTarballInstallManifest", () => {
  it("maps packed tarballs to file: specs in dependencies and overrides plus external runtime deps", () => {
    const manifest = buildTarballInstallManifest([
      {
        name: "@opencode-kit/core",
        tgzPath: "/tmp/tarballs/opencode-kit-core-0.0.0.tgz",
        dependencies: { "@opencode/plugin": "2.7.0", "@opencode/schema": "2.7.0" },
      },
      {
        name: "@opencode-kit/afk",
        tgzPath: "/tmp/tarballs/opencode-kit-afk-0.0.0.tgz",
        dependencies: { "@opencode-kit/core": "0.0.0", "@opencode/plugin": "2.7.0", effect: "4.1.0" },
      },
    ])

    assert.equal(manifest.private, true)
    assert.equal(manifest.type, "module")
    assert.deepEqual(manifest.overrides, {
      "@opencode-kit/afk": "file:/tmp/tarballs/opencode-kit-afk-0.0.0.tgz",
      "@opencode-kit/core": "file:/tmp/tarballs/opencode-kit-core-0.0.0.tgz",
    })
    assert.deepEqual(manifest.dependencies, {
      "@opencode-kit/afk": "file:/tmp/tarballs/opencode-kit-afk-0.0.0.tgz",
      "@opencode-kit/core": "file:/tmp/tarballs/opencode-kit-core-0.0.0.tgz",
      "@opencode/plugin": "2.7.0",
      "@opencode/schema": "2.7.0",
      effect: "4.1.0",
    })
  })

  it("refuses public packages that depend on a non-public @opencode-kit/* workspace", () => {
    assert.throws(
      () =>
        buildTarballInstallManifest([
          {
            name: "@opencode-kit/sync",
            tgzPath: "/tmp/tarballs/opencode-kit-sync-0.0.0.tgz",
            dependencies: { "@opencode-kit/unlisted": "0.0.0" },
          },
        ]),
      /depends on non-public workspace @opencode-kit\/unlisted/,
    )
  })

  it("refuses conflicting external dependency versions and non-absolute tarball paths", () => {
    assert.throws(
      () =>
        buildTarballInstallManifest([
          { name: "@opencode-kit/a", tgzPath: "/tmp/a.tgz", dependencies: { effect: "4.0.0" } },
          { name: "@opencode-kit/b", tgzPath: "/tmp/b.tgz", dependencies: { effect: "4.1.0" } },
        ]),
      /Conflicting external dependency version for effect/,
    )

    assert.throws(
      () =>
        buildTarballInstallManifest([
          { name: "@opencode-kit/a", tgzPath: "relative/a.tgz" },
        ]),
      /must be absolute/,
    )
  })
})

describe("verifyInstalledPackages", () => {
  it("accepts real extracted directories outside the repository checkout", () => {
    withTempDir("verify-public-pack-install-", base => {
      const repoRoot = join(base, "repo")
      const installDir = join(base, "blank-install")
      mkdirSync(join(repoRoot, "packages", "core"), { recursive: true })
      const pkgDir = join(installDir, "node_modules", "@opencode-kit", "core")
      mkdirSync(pkgDir, { recursive: true })
      writeJson(join(pkgDir, "package.json"), { name: "@opencode-kit/core", version: "0.0.0" })
      writeFileSync(join(pkgDir, "index.ts"), "export const ok = true\n", "utf8")

      const result = verifyInstalledPackages({
        installDir,
        repoRoot,
        expectedPackages: ["@opencode-kit/core"],
      })
      assert.equal(result.ok, true)
      assert.deepEqual(result.verified, ["@opencode-kit/core"])
      assert.deepEqual(result.errors, [])
    })
  })

  it("rejects workspace symlinks pointing back into the repository checkout", () => {
    withTempDir("verify-public-pack-symlink-", base => {
      const repoRoot = join(base, "repo")
      const installDir = join(base, "blank-install")
      const repoPkg = join(repoRoot, "packages", "core")
      mkdirSync(repoPkg, { recursive: true })
      writeJson(join(repoPkg, "package.json"), { name: "@opencode-kit/core", version: "0.0.0" })

      const scopeDir = join(installDir, "node_modules", "@opencode-kit")
      mkdirSync(scopeDir, { recursive: true })
      symlinkSync(repoPkg, join(scopeDir, "core"), "dir")

      const result = verifyInstalledPackages({
        installDir,
        repoRoot,
        expectedPackages: ["@opencode-kit/core"],
      })
      assert.equal(result.ok, false)
      assert.ok(result.errors.some(err => err.includes("is a symlink")))
    })
  })

  it("rejects nested file symlinks escaping into the repository checkout", () => {
    withTempDir("verify-public-pack-nested-symlink-", base => {
      const repoRoot = join(base, "repo")
      const installDir = join(base, "blank-install")
      const repoFile = join(repoRoot, "packages", "core", "secret.ts")
      mkdirSync(join(repoRoot, "packages", "core"), { recursive: true })
      writeFileSync(repoFile, "export const leaked = true\n", "utf8")

      const pkgDir = join(installDir, "node_modules", "@opencode-kit", "core")
      mkdirSync(pkgDir, { recursive: true })
      writeJson(join(pkgDir, "package.json"), { name: "@opencode-kit/core", version: "0.0.0" })
      symlinkSync(repoFile, join(pkgDir, "index.ts"), "file")

      const result = verifyInstalledPackages({
        installDir,
        repoRoot,
        expectedPackages: ["@opencode-kit/core"],
      })
      assert.equal(result.ok, false)
      assert.ok(result.errors.some(err => err.includes("escapes into repository checkout")))
    })
  })

  it("rejects an install directory located inside the repository checkout", () => {
    withTempDir("verify-public-pack-inside-repo-", repoRoot => {
      const installDir = join(repoRoot, "nested-install")
      const pkgDir = join(installDir, "node_modules", "@opencode-kit", "core")
      mkdirSync(pkgDir, { recursive: true })
      writeJson(join(pkgDir, "package.json"), { name: "@opencode-kit/core", version: "0.0.0" })

      const result = verifyInstalledPackages({
        installDir,
        repoRoot,
        expectedPackages: ["@opencode-kit/core"],
      })
      assert.equal(result.ok, false)
      assert.ok(result.errors.some(err => err.includes("must lie outside repository checkout")))
    })
  })
})

describe("collectImportableSpecifiers & buildDisposableServerConfig", () => {
  it("skips GUI-only and non-JS exports when collecting importable specifiers", () => {
    const specifiers = collectImportableSpecifiers([
      {
        dir: "/repo/packages/session-channels",
        relDir: "packages/session-channels",
        slug: "session-channels",
        name: "@opencode-kit/session-channels",
        version: "0.0.0",
        manifest: {
          name: "@opencode-kit/session-channels",
          version: "0.0.0",
          exports: {
            ".": "./index.ts",
            "./rpc": "./rpc.ts",
            "./gui-experimental": "./gui/plugin.toml",
            "./gui/app": "./gui/app.ts",
          },
        },
      },
    ])
    assert.deepEqual(specifiers, [
      "@opencode-kit/session-channels",
      "@opencode-kit/session-channels/rpc",
    ])
  })

  it("builds file:// plugin entries for packed plugin directories and fails if a directory is missing", () => {
    withTempDir("verify-public-pack-server-cfg-", base => {
      const installDir = join(base, "install")
      const doneDir = join(installDir, "node_modules", "@opencode-kit", "done")
      const afkDir = join(installDir, "node_modules", "@opencode-kit", "afk")
      mkdirSync(doneDir, { recursive: true })
      mkdirSync(afkDir, { recursive: true })

      const layout = {
        workspace: join(base, "workspace"),
        stateDir: join(base, "state"),
        dataDir: join(base, "data"),
        binDir: join(base, "bin"),
      }

      const built = buildDisposableServerConfig({
        installDir,
        layout,
        specs: [
          { key: "done", packageName: "@opencode-kit/done", expectedPluginId: "local.done" },
          {
            key: "afk",
            packageName: "@opencode-kit/afk",
            expectedPluginId: "local.afk",
            buildOptions: paths => ({ stateFile: join(paths.stateDir, "afk.json") }),
          },
        ],
      })

      assert.deepEqual(built.expectedPluginIds, ["local.done", "local.afk"])
      const plugins = built.config.plugin as unknown[]
      assert.equal(plugins.length, 2)
      assert.equal(typeof plugins[0], "string")
      assert.ok((plugins[0] as string).startsWith("file://"))
      assert.ok(Array.isArray(plugins[1]))
      assert.deepEqual((plugins[1] as [string, unknown])[1], { stateFile: join(layout.stateDir, "afk.json") })

      assert.throws(
        () =>
          buildDisposableServerConfig({
            installDir,
            layout,
            specs: [{ key: "missing", packageName: "@opencode-kit/missing", expectedPluginId: "local.missing" }],
          }),
        /Packed plugin directory missing/,
      )
    })
  })
})

describe("build-public-packages", () => {
  it("topologically sorts internal dependencies and rejects cycles or non-public deps", () => {
    const ordered = topologicalSortWorkspaces([
      { name: "@opencode-kit/app", manifest: { dependencies: { "@opencode-kit/mid": "0.0.0" } } },
      { name: "@opencode-kit/mid", manifest: { dependencies: { "@opencode-kit/core": "0.0.0" } } },
      { name: "@opencode-kit/core", manifest: { dependencies: {} } },
    ])
    assert.deepEqual(ordered.map(w => w.name), ["@opencode-kit/core", "@opencode-kit/mid", "@opencode-kit/app"])

    assert.throws(
      () =>
        topologicalSortWorkspaces([
          { name: "@opencode-kit/a", manifest: { dependencies: { "@opencode-kit/b": "0.0.0" } } },
          { name: "@opencode-kit/b", manifest: { dependencies: { "@opencode-kit/a": "0.0.0" } } },
        ]),
      /Dependency cycle/,
    )

    assert.throws(
      () =>
        topologicalSortWorkspaces([
          { name: "@opencode-kit/a", manifest: { dependencies: { "@opencode-kit/private-only": "0.0.0" } } },
        ]),
      /non-public workspace/,
    )
  })

  it("rewrites top-level and nested manifests for compiled ESM + types output", () => {
    const top = rewriteTopLevelManifest(
      {
        name: "@opencode-kit/core",
        exports: {
          ".": "./index.ts",
          "./gui-experimental": "./gui/plugin.toml",
        },
        bin: { tool: "./cli.ts" },
        files: ["*.ts", "gui/", "!*.test.ts", "!**/*.test.ts", "!**/*.system.test.ts", "!gui/tsconfig.json", "README.md"],
      },
      { includeCompatManifest: true },
    )
    assert.deepEqual(top.exports, {
      ".": { types: "./index.d.ts", default: "./index.js" },
      "./gui-experimental": "./gui/plugin.toml",
    })
    assert.deepEqual(top.bin, { tool: "./cli.js" })
    assert.ok((top.files as string[]).includes("*.js"))
    assert.ok((top.files as string[]).includes("*.d.ts"))
    assert.ok((top.files as string[]).includes("opencode-compat.json"))
    assert.ok((top.files as string[]).includes("LICENSE"))

    const nested = rewriteNestedPluginManifest({
      name: "local-v2-sample",
      private: true,
      type: "module",
      main: "./index.ts",
      exports: { ".": "./index.ts", "./rpc": "./rpc.ts" },
    })
    assert.equal(nested.main, "./index.js")
    assert.deepEqual(nested.exports, { ".": "./index.js", "./rpc": "./rpc.js" })
  })

  it("compiles interdependent synthetic packages in topological order without leaving raw .ts files", async () => {
    const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "build-public-pkgs-repo-")))
    const stageDir = join(repoRoot, ".local", "public-stage")
    try {
      const worktreeNodeModules = resolve(import.meta.dirname, "..", "node_modules")
      symlinkSync(worktreeNodeModules, join(repoRoot, "node_modules"), process.platform === "win32" ? "junction" : "dir")
      writeFileSync(join(repoRoot, "LICENSE"), "MIT License\n", "utf8")
      writeFileSync(join(repoRoot, "opencode-compat.json"), '{"schemaVersion":1}\n', "utf8")

      // Synthetic @opencode-kit/core
      const coreDir = join(repoRoot, "packages", "core")
      mkdirSync(coreDir, { recursive: true })
      writeJson(join(coreDir, "package.json"), {
        name: "@opencode-kit/core",
        version: "0.0.0",
        license: "MIT",
        type: "module",
        exports: { ".": "./index.ts" },
        files: ["*.ts", "!*.test.ts", "README.md"],
      })
      writeFileSync(join(coreDir, "README.md"), "# core\n", "utf8")
      writeFileSync(join(coreDir, "helper.ts"), "export const ANSWER: number = 42\n", "utf8")
      writeFileSync(join(coreDir, "index.ts"), 'export { ANSWER } from "./helper.ts"\n', "utf8")
      writeFileSync(join(coreDir, "index.test.ts"), "export const skipped = true\n", "utf8")

      // Synthetic consumer with bin + nested plugin manifest
      const toolDir = join(repoRoot, "packages", "tool")
      mkdirSync(join(toolDir, "sub"), { recursive: true })
      writeJson(join(toolDir, "package.json"), {
        name: "@opencode-kit/tool",
        version: "0.0.0",
        license: "MIT",
        type: "module",
        exports: { ".": "./index.ts", "./sub": "./sub/index.ts" },
        bin: { "sample-tool": "./cli.ts" },
        files: ["*.ts", "sub/", "!*.test.ts", "!**/*.test.ts", "!**/*.system.test.ts", "README.md"],
        dependencies: { "@opencode-kit/core": "0.0.0" },
      })
      writeFileSync(join(toolDir, "README.md"), "# tool\n", "utf8")
      writeFileSync(join(toolDir, "index.ts"), 'import { ANSWER } from "@opencode-kit/core"\nexport const value = (): number => ANSWER\n', "utf8")
      writeFileSync(join(toolDir, "cli.ts"), '#!/usr/bin/env node\nimport { value } from "./index.ts"\nconsole.log(value())\n', "utf8")
      writeJson(join(toolDir, "sub", "package.json"), {
        name: "local-v2-sub",
        private: true,
        type: "module",
        exports: { ".": "./index.ts" },
      })
      writeFileSync(join(toolDir, "sub", "index.ts"), 'export const sub = true\n', "utf8")
      writeFileSync(join(toolDir, "sub", "nested.test.ts"), "export const bad = true\n", "utf8")

      const result = await buildPublicPackages(repoRoot, stageDir)
      assert.deepEqual(result.packages.map(pkg => pkg.name), ["@opencode-kit/core", "@opencode-kit/tool"])

      const stagedCore = join(stageDir, "packages", "core")
      const stagedTool = join(stageDir, "packages", "tool")
      assert.equal(existsSync(join(stagedCore, "LICENSE")), true)
      assert.equal(existsSync(join(stagedCore, "opencode-compat.json")), true)
      assert.equal(existsSync(join(stagedCore, "index.js")), true)
      assert.equal(existsSync(join(stagedCore, "index.d.ts")), true)
      assert.equal(existsSync(join(stagedCore, "index.ts")), false)
      assert.equal(existsSync(join(stagedCore, "index.test.js")), false)
      assert.match(readFileSync(join(stagedCore, "index.js"), "utf8"), /\.\/helper\.js/)

      assert.equal(existsSync(join(stagedTool, "cli.js")), true)
      assert.equal(existsSync(join(stagedTool, "cli.ts")), false)
      assert.equal(existsSync(join(stagedTool, "sub", "nested.test.js")), false)
      assert.ok(readFileSync(join(stagedTool, "cli.js"), "utf8").startsWith("#!/usr/bin/env node\n"))
      if (process.platform !== "win32") {
        assert.notEqual(statSync(join(stagedTool, "cli.js")).mode & 0o111, 0)
      }
      const nestedManifest = JSON.parse(readFileSync(join(stagedTool, "sub", "package.json"), "utf8")) as { exports: Record<string, string> }
      assert.deepEqual(nestedManifest.exports, { ".": "./index.js" })
      assert.equal(existsSync(join(stageDir, "node_modules")), false)

      // A marked stage is rebuilt from scratch.
      writeFileSync(join(stagedCore, "stale.js"), "", "utf8")
      await buildPublicPackages(repoRoot, stageDir)
      assert.equal(existsSync(join(stagedCore, "stale.js")), false)
      assert.equal(existsSync(join(stagedCore, "index.js")), true)

      // It can be reused until a public source changes or a build fails.
      assert.equal(verifyBuiltStage(repoRoot, stageDir), stageDir)
      writeFileSync(join(coreDir, "helper.ts"), "export const ANSWER: number = 43\n", "utf8")
      assert.throws(() => verifyBuiltStage(repoRoot, stageDir), /different sources/)
      writeFileSync(join(coreDir, "helper.ts"), "export const ANSWER: number = 'x'\n", "utf8")
      await assert.rejects(buildPublicPackages(repoRoot, stageDir), /TypeScript compile failed/)
      assert.throws(() => verifyBuiltStage(repoRoot, stageDir), /unfinished build/)
      assert.throws(() => verifyBuiltStage(repoRoot, coreDir), /not a public package stage/)
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe("staging directory guard", () => {
  /** A repository and an unrelated project, each holding directories that a build would delete. */
  function withRepo(fn: (paths: { base: string; repoRoot: string; unrelated: string }) => Promise<void>): Promise<void> {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "build-public-guard-")))
    const repoRoot = join(base, "repo"), unrelated = join(base, "unrelated")
    for (const project of [repoRoot, unrelated]) {
      for (const dir of ["packages", "node_modules"]) {
        mkdirSync(join(project, dir, "keep"), { recursive: true })
        writeFileSync(join(project, dir, "keep", "file.txt"), "keep", "utf8")
      }
    }
    writeFileSync(join(repoRoot, "LICENSE"), "MIT License\n", "utf8")
    writeFileSync(join(repoRoot, "opencode-compat.json"), "{}\n", "utf8")
    writeJson(join(repoRoot, "packages", "keep", "package.json"), { name: "@opencode-kit/keep", version: "0.0.0", files: ["*.ts"] })
    return fn({ base, repoRoot, unrelated }).finally(() => rmSync(base, { recursive: true, force: true }))
  }
  const assertKept = (project: string) => {
    for (const dir of ["packages", "node_modules"]) assert.equal(readFileSync(join(project, dir, "keep", "file.txt"), "utf8"), "keep")
    assert.equal(existsSync(join(project, STAGE_MARKER_FILE)), false)
  }

  it("refuses the repository through a symlink, its parents and its own directories", () => withRepo(async ({ base, repoRoot }) => {
    const link = join(base, "link")
    symlinkSync(repoRoot, link, process.platform === "win32" ? "junction" : "dir")
    for (const out of [repoRoot, link, base, dirname(base)]) {
      await assert.rejects(buildPublicPackages(repoRoot, out), /must not be or contain the repository root/, out)
      await assert.rejects(buildPublicPackages(link, out), /must not be or contain the repository root/, out)
    }
    for (const path of ["packages", "packages/new", "node_modules/x", ".git", "scripts/new/deep", ".local"]) {
      await assert.rejects(buildPublicPackages(repoRoot, join(link, path)), /must be below/, path)
    }
    assertKept(repoRoot)
  }))

  it("refuses a populated directory without a valid marker and deletes nothing", () => withRepo(async ({ base, repoRoot, unrelated }) => {
    const link = join(base, "link")
    symlinkSync(unrelated, link, process.platform === "win32" ? "junction" : "dir")
    for (const out of [unrelated, link]) await assert.rejects(buildPublicPackages(repoRoot, out), /not empty and has no valid/)
    assertKept(unrelated)
    for (const marker of ["", "{}", '{"kind":"other","schemaVersion":1,"sourceDigest":null}', '{"kind":"opencode-kit-public-stage","schemaVersion":2,"sourceDigest":null}']) {
      writeFileSync(join(unrelated, STAGE_MARKER_FILE), marker, "utf8")
      assert.throws(() => resolveStageDirectory(repoRoot, unrelated), /not empty and has no valid/, marker)
    }
    rmSync(join(unrelated, STAGE_MARKER_FILE))
    assertKept(unrelated)
  }))

  it("accepts new, empty and marked directories", () => withRepo(async ({ base, repoRoot, unrelated }) => {
    const empty = join(base, "empty"), link = join(base, "link")
    mkdirSync(empty)
    symlinkSync(empty, link, process.platform === "win32" ? "junction" : "dir")
    assert.equal(resolveStageDirectory(repoRoot, empty), empty)
    assert.equal(resolveStageDirectory(repoRoot, join(link, "a", "b")), join(empty, "a", "b"))
    assert.equal(resolveStageDirectory(repoRoot, join(repoRoot, ".local", "stage")), join(repoRoot, ".local", "stage"))
    writeJson(join(unrelated, STAGE_MARKER_FILE), { kind: "opencode-kit-public-stage", schemaVersion: 1, sourceDigest: null })
    assert.equal(resolveStageDirectory(repoRoot, unrelated), unrelated)
  }))
})

describe("packed content audit", () => {
  const manifest: WorkspaceManifest = {
    name: "@opencode-kit/sample", version: "0.0.0",
    dependencies: { effect: "1.0.0", "@scope/dep": "1.0.0" }, peerDependencies: { peer: "*" }, optionalDependencies: { optional: "*" },
  }

  it("finds undeclared imports and accepts declared, relative, built-in and self imports", () => {
    const source = [
      'import { a } from "effect/Schema"', 'export * from "@scope/dep/sub"', 'import "peer"', 'await import("optional")',
      'import "./local.js"', 'import "node:fs"', 'import "path"', 'import "@opencode-kit/sample/sub"', '// import "commented"', "const text = 'import \"quoted\"'",
    ].join("\n")
    assert.deepEqual(findUndeclaredImports(manifest, "index.js", source), [])
    assert.deepEqual(findUndeclaredImports(manifest, "gui/tab.js", 'import "@opencode/ui"'), [])
    assert.equal(findUndeclaredImports(manifest, "index.js", 'import "@opencode/ui"').length, 1)
    const missing = ['import "hidden"', 'export { x } from "@scope/other/deep"', 'await import("lazy/sub")', 'require("old")'].join("\n")
    assert.deepEqual(findUndeclaredImports(manifest, "index.js", missing).map(error => /declare (\S+)$/.exec(error)?.[1]), ["hidden", "@scope/other", "lazy", "old"])
  })

  it("scans the files inside a real tarball", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "verify-public-content-")))
    try {
      const packageDir = join(base, "package")
      mkdirSync(join(packageDir, "native"), { recursive: true })
      writeJson(join(packageDir, "package.json"), manifest)
      writeFileSync(join(packageDir, "LICENSE"), MIT_LICENSE_TEXT, "utf8")
      writeFileSync(join(packageDir, "index.js"), 'import "effect"\n', "utf8")
      writeFileSync(join(packageDir, "native", "helper.c"), "int main;\n", "utf8")
      assert.deepEqual(auditExtractedPackage(manifest, packageDir), [])

      writeFileSync(join(packageDir, "LICENSE"), "MIT License\n", "utf8")
      writeFileSync(join(packageDir, "index.js"), 'import "hidden"\nconst bin = "/opt/' + 'homebrew/bin"\n', "utf8")
      writeFileSync(join(packageDir, "index.d.ts"), `export type Id = "ses_${"a".repeat(24)}"\n`, "utf8")
      writeFileSync(join(packageDir, "native", "helper.c"), "// /home/" + "realuser/src\n", "utf8")
      execFileSync("tar", ["-czf", "sample.tgz", "package"], { cwd: base })
      const errors = await auditTarballContent(manifest, join(base, "sample.tgz"), join(base, "extracted"))
      for (const expected of [/LICENSE: must be exactly/, /imports "hidden"/, /index\.js:2: machine-specific path/, /index\.d\.ts:1: real session or automation ID/, /helper\.c:1: user path/]) {
        assert.ok(errors.some(error => expected.test(error)), String(expected))
      }
      assert.equal(errors.length, 5)
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})

describe("runtime smoke checks", () => {
  it("accepts only a clean, complete import probe report", () => {
    const specifiers = ["a", "b"]
    const evaluate = (stdout: string, exitCode = 0) => evaluateImportProbe({ exitCode, stdout, stderr: "" }, specifiers)
    assert.deepEqual(evaluate('{"importedCount":2,"failed":[]}\n'), { importedCount: 2, errors: [] })
    for (const stdout of ["", "not json", '{"importedCount":2', "null", "[]", "{}", '{"importedCount":2}', '{"importedCount":"2","failed":[]}', '{"importedCount":1,"failed":[]}', '{"importedCount":3,"failed":[]}', '{"importedCount":2,"failed":["a"]}', 'noise\n{"importedCount":2,"failed":[]}']) {
      assert.notDeepEqual(evaluate(stdout).errors, [], stdout)
    }
    assert.match(evaluate('{"importedCount":2,"failed":[]}', 1).errors.join(), /exited 1/)
    assert.match(evaluate('{"importedCount":1,"failed":[{"specifier":"b","code":"E","message":"broken"}]}', 1).errors.join(), /import\("b"\) failed \[E\]: broken/)
  })

  it("requires each command to run its own package", { skip: process.platform === "win32" && "npm links commands with .cmd files there" }, () => {
    withTempDir("verify-public-bins-", installDir => {
      const workspace = {
        dir: installDir, relDir: "packages/tool", slug: "tool", name: "@opencode-kit/tool", version: "0.0.0",
        manifest: { name: "@opencode-kit/tool", version: "0.0.0", bin: { tool: "./cli.js" } },
      }
      const own = join(installDir, "node_modules", "@opencode-kit", "tool"), other = join(installDir, "node_modules", "@upstream", "tool")
      for (const dir of [own, other]) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "cli.js"), "", "utf8")
      }
      const shim = join(installDir, "node_modules", ".bin", "tool")
      mkdirSync(dirname(shim))
      assert.match(verifyInstalledBins([workspace], installDir).join(), /cannot be resolved/)
      symlinkSync("../@upstream/tool/cli.js", shim)
      assert.match(verifyInstalledBins([workspace], installDir).join(), /outside @opencode-kit\/tool/)
      rmSync(shim)
      symlinkSync("../@opencode-kit/tool/cli.js", shim)
      assert.deepEqual(verifyInstalledBins([workspace], installDir), [])
    })
  })

  it("points every home and XDG variable at new directories", () => {
    withTempDir("verify-public-home-", dir => {
      const env = blankHomeEnv(dir)
      for (const name of ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]) {
        assert.ok(env[name]!.startsWith(dir) && existsSync(env[name]!), name)
      }
    })
  })
})
