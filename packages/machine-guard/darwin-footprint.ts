// Per-process physical footprint on macOS, from a small prebuilt C helper
// (darwin-footprint.c). Compiled only by `npm run machine-load:build`, never at
// runtime, and verified against its integrity manifest before each use.

import { execFile } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { chmod, constants, lstat, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { resolveHelperCacheDir } from "@opencode-kit/core/runtime"

const run = promisify(execFile)
const SOURCE = fileURLToPath(new URL("./darwin-footprint.c", import.meta.url))
const CACHE_DIR = resolveHelperCacheDir(
  "machine-load",
  fileURLToPath(new URL("../../.local/machine-load", import.meta.url)),
)
const BUILD_HINT = "run `npm run machine-load:build`"
const MB = 1024 * 1024
const MAX_MANIFEST_BYTES = 16_384
const MAX_BINARY_BYTES = 16 * MB

/** What a process's `memoryMB` holds. */
export type MemoryMetric = "footprint" | "rss"

export type FootprintHelper = { ok: true; path: string } | { ok: false; reason: string }
/** What a total over several processes holds. */
export type TotalMetric = MemoryMetric | "mixed"
/** Every process alive at the scan: its footprint in bytes, or "withheld" when macOS refuses to say. */
export type Footprints = ReadonlyMap<number, number | "withheld">
export type FootprintReading =
  | { status: "ok"; footprints: Footprints }
  /** No verified helper on this machine: a standing condition, not a failed reading. */
  | { status: "unavailable"; reason: string }
  /** The helper exists but this reading failed. */
  | { status: "failed"; reason: string; timedOut: boolean }

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex")
const currentUid = () => (process.getuid as () => number)()

async function artifacts(cacheDir: string) {
  const sourceSha256 = sha256(await readFile(SOURCE))
  const binary = join(cacheDir, `darwin-footprint-${process.arch}-${sourceSha256.slice(0, 12)}`)
  return { sourceSha256, binary, manifest: `${binary}.manifest.json` }
}

/** Reads a regular file owned by this user that nobody else can write, without following symlinks. */
async function readTrusted(path: string, maxBytes: number, executable: boolean): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size > maxBytes || info.uid !== currentUid() || (info.mode & 0o022) !== 0 || (executable && (info.mode & 0o100) === 0))
      throw new Error("untrusted file")
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

async function trustedDirectory(path: string): Promise<boolean> {
  const info = await lstat(path)
  return info.isDirectory() && info.uid === currentUid() && (info.mode & 0o022) === 0
}

export async function verifyFootprintHelper(cacheDir: string = CACHE_DIR): Promise<FootprintHelper> {
  try {
    const files = await artifacts(cacheDir)
    if (!await trustedDirectory(cacheDir)) return { ok: false, reason: `footprint helper directory is not trusted; ${BUILD_HINT}` }
    const manifest = JSON.parse((await readTrusted(files.manifest, MAX_MANIFEST_BYTES, false)).toString("utf8")) as
      { version?: unknown; arch?: unknown; sourceSha256?: unknown; binarySha256?: unknown } | null
    if (manifest === null || manifest.version !== 1 || manifest.arch !== process.arch || manifest.sourceSha256 !== files.sourceSha256 ||
      manifest.binarySha256 !== sha256(await readTrusted(files.binary, MAX_BINARY_BYTES, true)))
      return { ok: false, reason: `footprint helper failed its integrity check; ${BUILD_HINT}` }
    return { ok: true, path: files.binary }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, reason: `footprint helper is not built; ${BUILD_HINT}` }
    return { ok: false, reason: `footprint helper could not be verified; ${BUILD_HINT}` }
  }
}

/** Compiles the helper and writes its manifest. Checks `xcode-select -p` first
 * so macOS never shows its interactive tools-installation dialog. */
export async function buildFootprintHelper(options: { cacheDir?: string; force?: boolean } = {}): Promise<{ path: string; built: boolean }> {
  if (process.platform !== "darwin") throw new Error(`The footprint helper is not used on ${process.platform}.`)
  const cacheDir = options.cacheDir === undefined ? CACHE_DIR : options.cacheDir
  if (options.force !== true) {
    const existing = await verifyFootprintHelper(cacheDir)
    if (existing.ok) return { path: existing.path, built: false }
  }
  try {
    await run("/usr/bin/xcode-select", ["-p"], { timeout: 5000 })
  } catch {
    throw new Error("Xcode Command Line Tools are not installed (xcode-select -p failed).")
  }
  const files = await artifacts(cacheDir)
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  if (!await trustedDirectory(cacheDir)) throw new Error(`${cacheDir} must be a real directory owned by the current user and writable only by them.`)
  const suffix = `.tmp.${process.pid}.${randomBytes(4).toString("hex")}`
  const binary = files.binary + suffix
  const manifest = files.manifest + suffix
  try {
    await run("/usr/bin/cc", ["-O2", "-Wall", "-Wextra", "-Werror", "-o", binary, SOURCE], { timeout: 30_000 })
    await chmod(binary, 0o700)
    const record = { version: 1, arch: process.arch, sourceSha256: files.sourceSha256, binarySha256: sha256(await readFile(binary)) }
    await writeFile(manifest, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
    await rename(binary, files.binary)
    await rename(manifest, files.manifest)
  } finally {
    await rm(binary, { force: true })
    await rm(manifest, { force: true })
  }
  return { path: files.binary, built: true }
}

/** Parses the helper's `<pid> <bytes>` and `<pid> -` lines. */
export function parseFootprints(text: string): Map<number, number | "withheld"> {
  const result = new Map<number, number | "withheld">()
  for (const match of text.matchAll(/^(\d+) (\d+|-)$/gm)) result.set(Number(match[1]), match[2] === "-" ? "withheld" : Number(match[2]))
  return result
}

/** Puts a process list on footprints read after it. A withheld process stays on
 * RSS and its `metric` says so. One missing from the scan has exited since the
 * list was taken (often the `ps` that produced it) and holds no memory; it is
 * kept so its descendants keep their place in the tree. */
export function applyFootprints<T extends { pid: number; memoryMB: number; metric: MemoryMetric }>(list: readonly T[], footprints: Footprints): T[] {
  return list.map(item => {
    const footprint = footprints.get(item.pid)
    if (footprint === "withheld") return item
    return { ...item, memoryMB: footprint === undefined ? 0 : footprint / MB, metric: "footprint" }
  })
}

/** The metric of a total over `list`; undefined when it is empty. */
export function totalMetric(list: readonly { metric: MemoryMetric }[]): TotalMetric | undefined {
  if (list.length === 0) return undefined
  const [first] = list
  return list.every(item => item.metric === first.metric) ? first.metric : "mixed"
}
