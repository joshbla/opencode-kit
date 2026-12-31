// Replaces or removes an installed folder by renaming, so it is never left half written. Windows refuses to rename a folder
// while another process has a file in it open, which is often brief, so those failures are retried. Removing a folder can report
// a locked file inside as ENOTEMPTY.
import { randomUUID } from "node:crypto"
import { lstatSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"

const LOCKED: ReadonlySet<unknown> = new Set(["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"])
const RETRY_WAITS_MS = [50, 150, 400] as const

export interface SwapOptions {
  readonly rename?: (from: string, to: string) => void
  readonly remove?: (path: string) => void
  readonly waits?: readonly number[]
  /** Throws if the previous copy, once moved out of the way, must not be deleted. It is then put back. */
  readonly verify?: (moved: string) => void
}

/** A hidden name beside `target`, on the same volume so that a rename suffices. */
export const siblingOf = (target: string, purpose: "staging" | "previous") => join(dirname(target), `.${basename(target)}.${randomUUID()}.${purpose}`)

const removeFolder = (path: string) => rmSync(path, { recursive: true, force: true })
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)
const hint = (error: unknown) => LOCKED.has((error as NodeJS.ErrnoException).code)
  ? " Another process may have these files open: close OpenCode Desktop completely and try again."
  : ""

function retryLocked(work: () => void, waits: readonly number[]): void {
  for (const ms of waits) {
    try { return work() } catch (error) {
      if (!LOCKED.has((error as NodeJS.ErrnoException).code)) throw error
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  }
  work()
}

/** Removes a folder that is already out of the way. Returns a note for the user if it cannot. */
function discard(path: string, { remove = removeFolder, waits = RETRY_WAITS_MS }: SwapOptions): string {
  try {
    retryLocked(() => remove(path), waits)
    return ""
  } catch (error) {
    return ` The previous copy could not be deleted (${messageOf(error)}); delete ${path} yourself.${hint(error)}`
  }
}

/** Returns what became of the previous copy, for the error that made this necessary. */
function putBack(previous: string, target: string, move: (from: string, to: string) => void): string {
  try {
    move(previous, target)
    return "The previous copy was put back."
  } catch (failure) {
    return `The previous copy could not be put back either (${messageOf(failure)}) and remains at ${previous}.`
  }
}

/** Checks the moved copy itself, since `target` could have changed between any earlier check and the move. */
function verifyMoved(previous: string, target: string, action: "replace" | "remove", move: (from: string, to: string) => void, verify: SwapOptions["verify"]): void {
  if (verify === undefined) return
  try { verify(previous) } catch (error) {
    throw new Error(`Could not ${action} ${target}: ${messageOf(error)} ${putBack(previous, target, move)}`, { cause: error })
  }
}

/** Moves `staging` to `target`, or puts the previous `target` back. Returns a note for the user, usually empty. */
export function swapInto(staging: string, target: string, options: SwapOptions = {}): string {
  const { rename = renameSync, waits = RETRY_WAITS_MS } = options
  const move = (from: string, to: string) => retryLocked(() => rename(from, to), waits)
  const previous = lstatSync(target, { throwIfNoEntry: false }) === undefined ? undefined : siblingOf(target, "previous")
  try {
    if (previous !== undefined) move(target, previous)
  } catch (error) {
    throw new Error(`Could not replace ${target}: ${messageOf(error)}. The previous copy is unchanged.${hint(error)}`, { cause: error })
  }
  if (previous !== undefined) verifyMoved(previous, target, "replace", move, options.verify)
  try {
    move(staging, target)
  } catch (error) {
    const outcome = previous === undefined ? "Nothing was installed." : putBack(previous, target, move)
    throw new Error(`Could not install into ${target}: ${messageOf(error)}. ${outcome}${hint(error)}`, { cause: error })
  }
  return previous === undefined ? "" : discard(previous, options)
}

/** Takes `target` away in one step, then deletes it. Returns a note for the user, usually empty. */
export function removeInstalled(target: string, options: SwapOptions = {}): string {
  const { rename = renameSync, waits = RETRY_WAITS_MS } = options
  const move = (from: string, to: string) => retryLocked(() => rename(from, to), waits)
  const previous = siblingOf(target, "previous")
  try {
    move(target, previous)
  } catch (error) {
    throw new Error(`Could not remove ${target}: ${messageOf(error)}. It is unchanged.${hint(error)}`, { cause: error })
  }
  verifyMoved(previous, target, "remove", move, options.verify)
  return discard(previous, options)
}
