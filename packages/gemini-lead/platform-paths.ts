// Path rules that differ on Windows. Each takes the platform, so every platform can test all of them.
import { posix, win32 } from "node:path"

/** Whether two absolute paths name the same folder. Windows ignores case and accepts both separators. */
export function sameDirectory(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase()
  return posix.resolve(left) === posix.resolve(right)
}

/** What follows `~/` in a path below the user's home (empty for `~` itself); undefined for any other path. */
export function belowHome(path: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (path === "~") return ""
  return path.startsWith("~/") || (platform === "win32" && path.startsWith("~\\")) ? path.slice(2) : undefined
}

export const pathSegments = (path: string, platform: NodeJS.Platform = process.platform): string[] =>
  path.split(platform === "win32" ? /[\\/]/ : "/")

/** A relative path as permission rules write it, with forward slashes. A backslash is part of a name outside Windows. */
export const rulePath = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? path.replaceAll("\\", "/") : path
