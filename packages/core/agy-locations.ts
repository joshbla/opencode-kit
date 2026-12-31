// Pure filesystem location helpers for the official `agy` CLI and its OpenCode state directory.
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, win32 } from "node:path"

function windowsLocalAppData(env: NodeJS.ProcessEnv) {
  const local = env.LOCALAPPDATA
  if (local === undefined || !win32.isAbsolute(local)) throw new Error("Agy provider requires an absolute LOCALAPPDATA on Windows")
  return local
}

/** OpenCode's data directory for agy-provider state and logs. */
export function agyStateDirectory(home = homedir(), env: NodeJS.ProcessEnv = process.env) {
  // OpenCode's own data directory: XDG_DATA_HOME when the runtime sets it, as OpenCode itself resolves it.
  const data = env.XDG_DATA_HOME
  if (data !== undefined && !isAbsolute(data)) throw new Error("Agy provider requires an absolute XDG_DATA_HOME")
  return join(data === undefined ? join(home, ".local", "share") : data, "opencode", "agy-provider")
}

/** Where the provider finds agy, its own state and agy's global configuration.
 * Each has one source; a missing prerequisite fails rather than selecting another location. */
export function agyLocations(home = homedir(), platform = process.platform, env: NodeJS.ProcessEnv = process.env) {
  // Each platform's official installer default: install.sh uses ~/.local/bin, install.ps1 %LOCALAPPDATA%\agy\bin.
  const agy = platform === "win32" ? join(windowsLocalAppData(env), "agy", "bin", "agy.exe") : join(home, ".local", "bin", "agy")
  if (!existsSync(agy)) throw new Error(`Agy provider requires the official agy CLI at ${agy}; install it there with Google's installer`)
  const logDirectory = agyStateDirectory(home, env)
  // agy loads global customizations only from here; --add-dir cannot replace it.
  const customizationDirectory = join(home, ".gemini", "config")
  return { agy, logDirectory, customizationDirectory }
}
