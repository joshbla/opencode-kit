// Generic helpers for locating the stock OpenCode application, checking its CLI version,
// and constructing a sanitized environment free of inherited OpenCode/XDG/Electron/npm overrides.
import { execFileSync } from "node:child_process"
import { delimiter } from "node:path"

export const stockApp = "/Applications/OpenCode.app"

export function testAppPath() {
  if (process.env.V2_TEST_APP_PATH !== undefined) return process.env.V2_TEST_APP_PATH
  return stockApp
}

export function binaryVersion(binary: string, env: NodeJS.ProcessEnv) {
  const output = execFileSync(binary, ["--version"], { env, encoding: "utf8" }).trim()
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

export function stockEnvironment(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...input }
  for (const name of Object.keys(env)) {
    if (/^(OPENCODE_|XDG_|ELECTRON_)/.test(name) || /^npm_/i.test(name) || ["NODE_OPTIONS", "NODE_PATH"].includes(name)) {
      delete env[name]
      continue
    }
    if (name.toUpperCase() === "PATH" && typeof env[name] === "string") {
      env[name] = cleanPath(env[name])
    }
  }
  return env
}
