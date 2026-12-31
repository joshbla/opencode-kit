// Generic helpers for locating the stock OpenCode application, checking its CLI version,
// and constructing a sanitized environment free of inherited OpenCode/XDG/Electron/npm overrides.
import { delimiter } from "node:path"
import { execCliSync, resolveStockCli, type ResolveStockCliOptions } from "./compat.ts"

export { resolveStockCli }

export const stockApp = "/Applications/OpenCode.app"

export function testAppPath() {
  if (process.env.V2_TEST_APP_PATH !== undefined) return process.env.V2_TEST_APP_PATH
  return stockApp
}

/** The OpenCode CLI's path on macOS, Windows or Linux. Throws when none is installed or an explicit setting names a missing one. */
export function stockCliPath(options: ResolveStockCliOptions = {}): string {
  const located = resolveStockCli(options)
  if (located.status === "missing") throw new Error(located.reason)
  return located.path
}

export function binaryVersion(binary: string, env: NodeJS.ProcessEnv) {
  const output = execCliSync(binary, ["--version"], { env, encoding: "utf8" }).trim()
  const match = /^(?:opencode v)?(2\.\d+\.\d+)$/.exec(output)
  if (match === null) throw new Error(`Unexpected V2 binary version: ${output}`)
  return match[1]
}

const npmPathEntry = /(?:^|[\\/])(?:node_modules[\\/]\.bin|node-gyp-bin)[\\/]?$/i

function cleanPath(value: string): string {
  const seen = new Set<string>()
  const kept: string[] = []
  for (const entry of value.split(delimiter)) {
    if (!entry || npmPathEntry.test(entry) || seen.has(entry)) continue
    seen.add(entry)
    kept.push(entry)
  }
  return kept.join(delimiter)
}

const xdgHomes = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"]
/** A display setting users choose for their desktop session, unlike Electron's process overrides. */
const desktopSettings = ["ELECTRON_OZONE_PLATFORM_HINT"]

/**
 * Copies an environment without OpenCode, Electron, npm and Node overrides.
 * The `XDG_*_HOME` folders are removed only alongside `OPENCODE_*` variables, which mark an environment inherited from
 * another OpenCode runtime; otherwise they are the user's own. Session variables such as `XDG_RUNTIME_DIR` always stay.
 */
export function stockEnvironment(input: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const env = { ...input }
  const normalize = (name: string) => (platform === "win32" ? name.toUpperCase() : name)
  const inherited = Object.keys(env).some(name => normalize(name).startsWith("OPENCODE_") && env[name] !== undefined)
  for (const name of Object.keys(env)) {
    const key = normalize(name)
    if (
      key.startsWith("OPENCODE_") || (inherited && xdgHomes.includes(key)) ||
      (key.startsWith("ELECTRON_") && !desktopSettings.includes(key)) ||
      /^npm_/i.test(name) || ["NODE_OPTIONS", "NODE_PATH"].includes(key)
    ) {
      delete env[name]
      continue
    }
    if (name.toUpperCase() === "PATH" && typeof env[name] === "string") {
      env[name] = cleanPath(env[name])
    }
  }
  return env
}
