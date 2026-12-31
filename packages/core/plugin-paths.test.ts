import assert from "node:assert/strict"
import test from "node:test"
import {
  PLUGIN_IDS,
  PLUGIN_PATHS,
  extendPluginPaths,
  isKnownPluginId,
  isLegacyPluginUrl,
  parsePluginLocation,
  pluginDir,
  pluginRelativeDir,
  pluginUrl,
  prefixPluginPaths,
} from "./plugin-paths.ts"

test("registry covers all 29 public logical plugins with unique workspace-relative directories", () => {
  assert.equal(PLUGIN_IDS.length, 29)
  const paths = Object.values(PLUGIN_PATHS)
  assert.equal(new Set(paths).size, 29)
  for (const id of PLUGIN_IDS) {
    assert.equal(isKnownPluginId(id), true)
    assert.ok(pluginRelativeDir(id).startsWith("packages/"), `${id} -> ${pluginRelativeDir(id)}`)
  }
  assert.equal(isKnownPluginId("nonexistent-plugin"), false)
  assert.throws(() => pluginRelativeDir("nonexistent-plugin"), /Unknown plugin ID/)
  // Site-private plugins are not part of the public core registry.
  for (const privateId of ["site-accounts", "site-routing", "site-private-tool"]) {
    assert.equal(isKnownPluginId(privateId), false, privateId)
  }
})

test("pluginUrl and pluginDir handle POSIX paths with spaces and special characters", () => {
  const checkout = "/srv/a b#c%d?e"
  assert.equal(
    pluginUrl(checkout, "instruction-dedup", "linux"),
    "file:///srv/a%20b%23c%25d%3Fe/packages/instruction-dedup",
  )
  assert.equal(
    pluginDir("/workspace/OpenCode Kit", "subagent-keep", "darwin"),
    "/workspace/OpenCode Kit/packages/orchestration/subagent-keep",
  )
  assert.equal(
    pluginUrl("/workspace/OpenCode Kit", "subagent-keep", "darwin"),
    "file:///workspace/OpenCode%20Kit/packages/orchestration/subagent-keep",
  )
})

test("pluginUrl and pluginDir handle Windows drive paths and spaces", () => {
  const checkout = "D:\\My Projects\\config"
  assert.equal(
    pluginDir(checkout, "instruction-dedup", "win32"),
    "D:\\My Projects\\config\\packages\\instruction-dedup",
  )
  assert.equal(
    pluginUrl(checkout, "instruction-dedup", "win32"),
    "file:///D:/My%20Projects/config/packages/instruction-dedup",
  )
  assert.equal(
    pluginUrl(checkout, "subagent-keep", "win32"),
    "file:///D:/My%20Projects/config/packages/orchestration/subagent-keep",
  )
})

test("parsePluginLocation round-trips every public workspace plugin on POSIX and Windows, including nested entries", () => {
  const posixRoot = "/workspace/My OpenCode Kit"
  const winRoot = "D:\\My Projects\\OpenCode Kit"
  for (const id of PLUGIN_IDS) {
    const posixHref = pluginUrl(posixRoot, id, "darwin")
    assert.deepEqual(parsePluginLocation(posixHref), {
      pluginId: id,
      checkoutDir: posixRoot,
      layout: "workspace",
    })
    assert.equal(isLegacyPluginUrl(posixHref), false)

    const winHref = pluginUrl(winRoot, id, "win32")
    assert.deepEqual(parsePluginLocation(winHref), {
      pluginId: id,
      checkoutDir: winRoot,
      layout: "workspace",
    })
    assert.equal(isLegacyPluginUrl(winHref), false)
  }

  assert.deepEqual(
    parsePluginLocation("file:///repo/packages/orchestration/subagent-keep/index.ts"),
    { pluginId: "subagent-keep", checkoutDir: "/repo", layout: "workspace" },
  )
})

test("extendPluginPaths supports site-private plugins and nested path precedence", () => {
  const extended = extendPluginPaths({
    "custom-suite": "packages/custom-suite",
    "custom-nested": "packages/custom-suite/nested",
  })
  assert.equal(isKnownPluginId("custom-suite"), false)
  assert.equal(isKnownPluginId("custom-suite", extended), true)
  assert.equal(isKnownPluginId("custom-nested", extended), true)
  assert.equal(
    pluginUrl("D:\\My Projects\\config", "custom-nested", "win32", extended),
    "file:///D:/My%20Projects/config/packages/custom-suite/nested",
  )
  // Nested plugin must not be shadowed by its parent package root.
  assert.deepEqual(
    parsePluginLocation("file:///repo/packages/custom-suite/nested", extended),
    { pluginId: "custom-nested", checkoutDir: "/repo", layout: "workspace" },
  )
  assert.deepEqual(
    parsePluginLocation("file:///repo/packages/custom-suite", extended),
    { pluginId: "custom-suite", checkoutDir: "/repo", layout: "workspace" },
  )
  assert.deepEqual(
    parsePluginLocation("file:///D:/My%20Projects/config/plugins/v2/custom-suite/index.ts", extended),
    { pluginId: "custom-suite", checkoutDir: "D:\\My Projects\\config", layout: "legacy" },
  )
  assert.equal(isLegacyPluginUrl("file:///D:/My%20Projects/config/plugins/v2/custom-suite", extended), true)
})

test("parsePluginLocation recognizes legacy plugins/v2 URLs and filesystem paths", () => {
  assert.deepEqual(
    parsePluginLocation("file:///workspace/OpenCode%20Kit/plugins/v2/done"),
    { pluginId: "done", checkoutDir: "/workspace/OpenCode Kit", layout: "legacy" },
  )
  assert.equal(isLegacyPluginUrl("file:///workspace/OpenCode%20Kit/plugins/v2/done"), true)

  assert.deepEqual(
    parsePluginLocation("file:///D:/My%20Projects/config/plugins/v2/done/index.ts"),
    { pluginId: "done", checkoutDir: "D:\\My Projects\\config", layout: "legacy" },
  )
  assert.equal(isLegacyPluginUrl("file:///D:/My%20Projects/config/plugins/v2/done"), true)

  assert.deepEqual(
    parsePluginLocation("file:///plugins/v2/page"),
    { pluginId: "page", checkoutDir: "/", layout: "legacy" },
  )
  assert.deepEqual(
    parsePluginLocation("plugins/v2/subagent-keep"),
    { pluginId: "subagent-keep", checkoutDir: "", layout: "legacy" },
  )
  assert.deepEqual(
    parsePluginLocation("packages/media/media-prep"),
    { pluginId: "media-prep", checkoutDir: "", layout: "workspace" },
  )
  assert.deepEqual(
    parsePluginLocation("/srv/a b#c%d?e/packages/done"),
    { pluginId: "done", checkoutDir: "/srv/a b#c%d?e", layout: "workspace" },
  )
  assert.deepEqual(
    parsePluginLocation("C:\\repo\\packages\\compaction\\agent-compaction"),
    { pluginId: "agent-compaction", checkoutDir: "C:\\repo", layout: "workspace" },
  )
})

test("parsePluginLocation returns null for npm packages, unrelated paths, and invalid URLs", () => {
  for (const input of [
    "",
    "   ",
    "@opencode/some-plugin",
    "opencode-plugin-foo",
    "https://example.com/packages/done",
    "file://not-a-valid-%ZZ-url",
    "/tmp/unrelated/dir",
    "file:///repo/packages/unknown-package",
    "file:///repo/plugins/v2/lib/shared.ts",
  ]) {
    assert.equal(parsePluginLocation(input), null, `expected null for ${JSON.stringify(input)}`)
    assert.equal(isLegacyPluginUrl(input), false, `expected false for ${JSON.stringify(input)}`)
  }
})

test("prefixPluginPaths supports split toolkit layouts alongside private plugins while leaving PLUGIN_PATHS unchanged", () => {
  const prefixed = prefixPluginPaths(PLUGIN_PATHS, ".toolkit")
  assert.equal(PLUGIN_PATHS.done, "packages/done")
  assert.equal(prefixed.done, ".toolkit/packages/done")
  assert.equal(prefixed["subagent-keep"], ".toolkit/packages/orchestration/subagent-keep")
  assert.equal(prefixed["context-gauge"], ".toolkit/packages/context-gauge")

  // Slash normalization on prefix (leading/trailing slashes and backslashes).
  const normalized = prefixPluginPaths({ done: "packages/done" }, "\\.toolkit/vendor\\")
  assert.equal(normalized.done, ".toolkit/vendor/packages/done")

  // Composing split toolkit + private plugin paths works with extendPluginPaths, pluginDir, pluginUrl, and parsePluginLocation.
  const splitPaths = extendPluginPaths({
    ...prefixPluginPaths(PLUGIN_PATHS, ".toolkit"),
    "site-private": "packages/site-private",
  })
  assert.equal(pluginDir("/repo", "done", "darwin", splitPaths), "/repo/.toolkit/packages/done")
  assert.equal(pluginDir("/repo", "site-private", "darwin", splitPaths), "/repo/packages/site-private")
  assert.equal(pluginUrl("D:\\My Projects\\config", "done", "win32", splitPaths), "file:///D:/My%20Projects/config/.toolkit/packages/done")
  assert.deepEqual(parsePluginLocation("file:///repo/.toolkit/packages/done", splitPaths), {
    pluginId: "done",
    checkoutDir: "/repo",
    layout: "workspace",
  })
  assert.deepEqual(parsePluginLocation("file:///repo/packages/site-private", splitPaths), {
    pluginId: "site-private",
    checkoutDir: "/repo",
    layout: "workspace",
  })
  assert.deepEqual(parsePluginLocation("file:///D:/My%20Projects/config/.toolkit/packages/orchestration/subagent-keep", splitPaths), {
    pluginId: "subagent-keep",
    checkoutDir: "D:\\My Projects\\config",
    layout: "workspace",
  })

  for (const badPrefix of ["", "///", ".", "..", ".toolkit/../escape"]) {
    assert.throws(() => prefixPluginPaths(PLUGIN_PATHS, badPrefix), /prefix/i, JSON.stringify(badPrefix))
  }
})

test("parsePluginLocation handles Windows network shares and ignores case only for Windows locations", () => {
  const root = "\\\\server\\My Share\\kit"
  for (const id of PLUGIN_IDS) {
    const href = pluginUrl(root, id, "win32")
    assert.ok(href.startsWith("file://server/"), href)
    assert.deepEqual(parsePluginLocation(href), { pluginId: id, checkoutDir: root, layout: "workspace" })
  }
  assert.deepEqual(parsePluginLocation(`${root}\\packages\\done`), { pluginId: "done", checkoutDir: root, layout: "workspace" })
  assert.deepEqual(parsePluginLocation("file://server/share/kit/plugins/v2/done/index.ts"),
    { pluginId: "done", checkoutDir: "\\\\server\\share\\kit", layout: "legacy" })

  assert.deepEqual(parsePluginLocation("file:///D:/Kit/Packages/Done/Index.ts"), { pluginId: "done", checkoutDir: "D:\\Kit", layout: "workspace" })
  assert.deepEqual(parsePluginLocation("D:\\Kit\\Plugins\\V2\\Done"), { pluginId: "done", checkoutDir: "D:\\Kit", layout: "legacy" })
  assert.deepEqual(parsePluginLocation("D:\\Kit\\plugins\\v2\\Custom"), { pluginId: "Custom", checkoutDir: "D:\\Kit", layout: "legacy" })
  assert.equal(parsePluginLocation("/kit/Packages/Done"), null)
  assert.equal(parsePluginLocation("/kit/Plugins/v2/done"), null)
})
