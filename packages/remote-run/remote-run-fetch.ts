// Validated --fetch artifact retrieval from the remote copy back to the local worktree.

import { execFileSync } from "node:child_process"
import {
  closeSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, posix } from "node:path"
import { isEnvSegment } from "./remote-run-files.ts"
import type { FetchReport } from "./remote-run-session.ts"
import { runGit } from "./remote-run-ssh.ts"

// Tracked paths, lowercased: macOS filesystems are usually case-insensitive.
export function listTrackedPaths(repoRoot: string): Set<string> {
  const out = runGit(["ls-files", "-z", "--cached"], { cwd: repoRoot, noOptionalLocks: true })
  return new Set(out.split("\0").filter(item => item.length > 0).map(item => item.toLowerCase()))
}

function assertWritablePath(relPath: string, trackedPaths: ReadonlySet<string>): void {
  const segments = relPath.split("/")
  if (segments.some(segment => segment.toLowerCase() === ".git")) {
    throw new Error(`--fetch refuses to write inside .git ("${relPath}").`)
  }
  if (segments.some(isEnvSegment)) {
    throw new Error(`--fetch refuses to overwrite .env* files ("${relPath}").`)
  }
  if (trackedPaths.has(relPath.toLowerCase())) {
    throw new Error(`--fetch refuses to overwrite tracked file "${relPath}".`)
  }
}

export function normalizeAndValidateFetchPath(
  rawPath: string,
  relativeSubdir: string,
  trackedPaths: ReadonlySet<string>,
): string {
  if (rawPath.length === 0 || /[\0\r\n]/.test(rawPath)) {
    throw new Error(`Invalid --fetch path "${rawPath}".`)
  }
  if (rawPath.startsWith("/")) {
    throw new Error(`--fetch path must be relative to the repository (got "${rawPath}").`)
  }
  const normalized = posix.join(relativeSubdir, rawPath).replace(/\/+$/, "")
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`--fetch path escapes repository root (got "${rawPath}").`)
  }
  assertWritablePath(normalized, trackedPaths)
  return normalized
}

function assertNoLocalSymlink(repoRoot: string, relPath: string): void {
  const segments = relPath.split("/")
  for (let depth = 1; depth <= segments.length; depth++) {
    const partial = segments.slice(0, depth).join("/")
    if (lstatSync(join(repoRoot, partial), { throwIfNoEntry: false })?.isSymbolicLink() === true) {
      throw new Error(`--fetch refuses to traverse or overwrite local symlink "${partial}".`)
    }
  }
}

// Returns every file and directory at or under relPath, or throws if any of them may not be written locally.
function collectEntries(
  stagingRoot: string,
  relPath: string,
  repoRoot: string,
  trackedPaths: ReadonlySet<string>,
): Array<{ relPath: string; isDir: boolean }> {
  const stats = lstatSync(join(stagingRoot, relPath))
  if (!stats.isDirectory() && !stats.isFile()) {
    throw new Error(`--fetch refuses symlink or special file "${relPath}" from remote output.`)
  }
  assertWritablePath(relPath, trackedPaths)
  assertNoLocalSymlink(repoRoot, relPath)
  if (stats.isFile()) return [{ relPath, isDir: false }]
  return [
    { relPath, isDir: true },
    ...readdirSync(join(stagingRoot, relPath)).flatMap(name =>
      collectEntries(stagingRoot, `${relPath}/${name}`, repoRoot, trackedPaths),
    ),
  ]
}

export interface FetchArchive {
  write: (bytes: Buffer) => void
  /** Copies the received paths into the repository; returns one message per path that could not be fetched. */
  apply: (params: { alias: string; repoRoot: string; relPaths: string[]; report: FetchReport }) => string[]
  discard: () => void
}

/** Collects the archive outside the repository, so nothing is written there until all of it has arrived. */
export function openFetchArchive(): FetchArchive {
  const staging = mkdtempSync(join(tmpdir(), "remote-run-fetch-"))
  const archive = join(staging, "archive.tar")
  const fd = openSync(archive, "w", 0o600)
  let writeError: unknown
  return {
    write: bytes => {
      if (writeError !== undefined) return
      try {
        writeFileSync(fd, bytes)
      } catch (error) {
        writeError = error
      }
    },
    apply: ({ alias, repoRoot, relPaths, report }) => {
      const failure = (error: unknown) => `fetch error: ${error instanceof Error ? error.message : String(error)}`
      if (writeError !== undefined) return [failure(writeError)]
      if (report.archiveRc === undefined) return ["fetch error: the connection ended before all files arrived"]
      if (report.archiveRc !== 0) return [`fetch error: tar exited ${report.archiveRc} on ${alias}`]
      const extracted = join(staging, "out")
      let trackedPaths: Set<string>
      try {
        mkdirSync(extracted)
        if (statSync(archive).size > 0) execFileSync("tar", ["-xf", archive, "-C", extracted], { stdio: "pipe" })
        // Read now rather than before the run, which may have taken long enough for more files to be tracked.
        trackedPaths = listTrackedPaths(repoRoot)
      } catch (error) {
        return [failure(error)]
      }

      const problems: string[] = []
      for (const relPath of relPaths) {
        if (report.missing.has(relPath)) {
          problems.push(`fetch missing on ${alias}: ${relPath}`)
          continue
        }
        try {
          if (report.refused.has(relPath)) {
            throw new Error(`--fetch refuses to follow a symlink in remote path "${relPath}".`)
          }
          // Validate everything under this path before writing any of it.
          for (const entry of collectEntries(extracted, relPath, repoRoot, trackedPaths)) {
            const destination = join(repoRoot, entry.relPath)
            mkdirSync(entry.isDir ? destination : dirname(destination), { recursive: true })
            if (!entry.isDir) copyFileSync(join(extracted, entry.relPath), destination)
          }
        } catch (error) {
          problems.push(failure(error))
        }
      }
      return problems
    },
    discard: () => {
      closeSync(fd)
      rmSync(staging, { recursive: true, force: true })
    },
  }
}
