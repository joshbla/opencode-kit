// Windows refuses to move or remove what another process, such as a virus scanner, has open. Most of those locks last only
// moments, so a few short retries get past them. The waits are synchronous because launches are, and bounded for that reason.
import { rmSync } from "node:fs"

const LOCKED: ReadonlySet<unknown> = new Set(["EPERM", "EBUSY", "EACCES"])
const RETRY_WAITS_MS = [20, 60] as const

export const isLocked = (error: unknown) => LOCKED.has((error as NodeJS.ErrnoException).code)

export function waitSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Repeats `work` while it fails because of a lock. The last failure is thrown. */
export function retryLocked<T>(work: () => T, waits: readonly number[] = RETRY_WAITS_MS, retryable: (error: unknown) => boolean = isLocked): T {
  for (const ms of waits) {
    try { return work() } catch (error) {
      if (!retryable(error)) throw error
    }
    waitSync(ms)
  }
  return work()
}

/** Removes a folder and what it holds. Node can report a locked file inside as a folder that is not empty. */
export function removeTree(path: string): void {
  retryLocked(() => rmSync(path, { recursive: true, force: true }), RETRY_WAITS_MS, error => isLocked(error) || (error as NodeJS.ErrnoException).code === "ENOTEMPTY")
}
