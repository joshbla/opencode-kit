import { posix, win32 } from "node:path"

/** Whether two absolute paths name the same folder. Windows ignores case and accepts both separators. */
export function sameDirectory(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase()
  return posix.resolve(left) === posix.resolve(right)
}
