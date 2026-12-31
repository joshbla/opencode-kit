// Centralized file selection, secret exclusion, and secret archive creation for remote-run.
// Kept in one module so switching to per-project approved file sets later is a localized change.

import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  type Stats,
} from "node:fs"
import { join } from "node:path"
import { gunzipSync, inflateRawSync } from "node:zlib"
import { GIT_MAX_BUFFER_BYTES, runGit, runGitStatus } from "./remote-run-ssh.ts"

export interface ExcludedSnapshotFile {
  path: string
  reason: string
}

export interface SelectedSecretFile {
  path: string
  reason: string
}

export interface VerifiedSnapshotBlob {
  mode: string
  sha: string
}

export interface SelectedSnapshotFiles {
  included: string[]
  excluded: ExcludedSnapshotFile[]
  secrets: SelectedSecretFile[]
  skippedSecretSymlinks: string[]
  excludedCommitted: boolean
  /** Included .env* templates and the committed blob each must still equal in the snapshot. */
  templateBlobs: Map<string, VerifiedSnapshotBlob>
  /** Included Keynote .key archives and the verified blob each must still equal in the snapshot. */
  keynoteBlobs: Map<string, VerifiedSnapshotBlob>
}

interface CommittedBlobInfo {
  mode: string
  sha: string
}

const ENV_TEMPLATE_PATTERN = /^\.env(?:[._-].+)?\.(?:example|sample|template)$/i
const SECRET_EXTENSION_PATTERN = /\.(?:pem|key|p12|pfx|ppk)$/i
const CREDENTIAL_RC_FILES = new Set([".npmrc", ".netrc", ".pypirc"])
const PRIVATE_SSH_KEY_PATTERN =
  /^id_(?:rsa|dsa|ecdsa|ed25519|ed25519_sk|ecdsa_sk|xmss)(?:[-_.].*)?$/i

const ZIP_LOCAL_HEADER_SIG = 0x04034b50
const ZIP_CENTRAL_DIR_SIG = 0x02014b50
const ZIP_EOCD_SIG = 0x06054b50
const ZIP_ZIP64_EOCD_SIG = 0x06064b50
const ZIP_ZIP64_LOCATOR_SIG = 0x07064b50
const ZIP_DATA_DESCRIPTOR_SIG = 0x08074b50
const ZIP_MIN_NON_EMPTY_BYTES = 30 + 46 + 22
const ZIP_EOCD_BYTES = 22
const ZIP_MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024
const ZIP_MAX_CENTRAL_DIR_ENTRIES = 50_000
const KEYNOTE_MAX_PLIST_BYTES = 256 * 1024
const KEYNOTE_MAX_INFLATE_BYTES = 4 * 1024 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const PEM_PRIVATE_KEY_HEADER_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/
const PEM_SCAN_OVERLAP_BYTES = 128
const HASH_STREAM_CHUNK_BYTES = 64 * 1024

export function isEnvSegment(segment: string): boolean {
  return segment.toLowerCase().startsWith(".env")
}

export function isSafeRelativeRepoPath(relPath: string): boolean {
  if (relPath.length === 0 || /[\0\r\n]/.test(relPath) || relPath.startsWith("/")) {
    return false
  }
  const segments = relPath.split("/")
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") return false
  }
  if (segments[0].toLowerCase() === ".git") return false
  return true
}

function lstatAllowMissing(targetPath: string): Stats | undefined {
  return lstatSync(targetPath, { throwIfNoEntry: false })
}

function computeGitBlobSha(filePath: string): string {
  const data = readFileSync(filePath)
  const header = Buffer.from(`blob ${data.length}\0`, "utf8")
  return createHash("sha1").update(header).update(data).digest("hex")
}

function listCommittedBlobs(repoRoot: string): Map<string, CommittedBlobInfo> {
  const res = runGitStatus(["ls-tree", "-r", "-z", "HEAD"], {
    cwd: repoRoot,
    noOptionalLocks: true,
  })
  if (res.status !== 0) {
    // Unborn HEAD (repository with no commits yet) has no committed files.
    return new Map()
  }
  const blobs = new Map<string, CommittedBlobInfo>()
  for (const entry of res.stdout.split("\0")) {
    if (entry.length === 0) continue
    const tabIdx = entry.indexOf("\t")
    if (tabIdx <= 0) continue
    const meta = entry.slice(0, tabIdx).split(" ")
    const relPath = entry.slice(tabIdx + 1)
    if (meta.length >= 3 && meta[1] === "blob") {
      blobs.set(relPath, { mode: meta[0], sha: meta[2] })
    }
  }
  return blobs
}

function workingTreeMatchesCommittedBlob(
  repoRoot: string,
  relPath: string,
  committed: CommittedBlobInfo,
  stats: Stats,
): boolean {
  if (committed.mode !== "100644" && committed.mode !== "100755") return false
  if (stats.isSymbolicLink() || !stats.isFile()) return false
  return computeGitBlobSha(join(repoRoot, relPath)) === committed.sha
}

function readExact(fd: number, length: number, position: number): Buffer | undefined {
  const buf = Buffer.allocUnsafe(length)
  let total = 0
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, position + total)
    if (n === 0) return undefined
    total += n
  }
  return buf
}

function toSafeNonNegativeInt(value: bigint): number | undefined {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
  return Number(value)
}

function matchesRegion(
  chunk: Buffer,
  chunkOffset: number,
  regionOffset: number,
  expected: Buffer,
): boolean {
  const start = Math.max(chunkOffset, regionOffset)
  const end = Math.min(chunkOffset + chunk.length, regionOffset + expected.length)
  if (start >= end) return true
  return chunk
    .subarray(start - chunkOffset, end - chunkOffset)
    .equals(expected.subarray(start - regionOffset, end - regionOffset))
}

interface ZipEntryInfo {
  name: string
  method: number
  compSize: number
  uncompSize: number
  dataOffset: number
}

function parseZip64ExtraField(
  extra: Buffer,
  needsUncomp: boolean,
  needsComp: boolean,
  needsOffset: boolean,
): { uncompSize?: number; compSize?: number; localHeaderOffset?: number } | undefined {
  let pos = 0
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos)
    const fieldSize = extra.readUInt16LE(pos + 2)
    pos += 4
    if (pos + fieldSize > extra.length) return undefined
    if (headerId === 0x0001) {
      let cur = pos
      const end = pos + fieldSize
      const out: { uncompSize?: number; compSize?: number; localHeaderOffset?: number } = {}
      if (needsUncomp) {
        if (cur + 8 > end) return undefined
        const v = toSafeNonNegativeInt(extra.readBigUInt64LE(cur))
        if (v === undefined) return undefined
        out.uncompSize = v
        cur += 8
      }
      if (needsComp) {
        if (cur + 8 > end) return undefined
        const v = toSafeNonNegativeInt(extra.readBigUInt64LE(cur))
        if (v === undefined) return undefined
        out.compSize = v
        cur += 8
      }
      if (needsOffset) {
        if (cur + 8 > end) return undefined
        const v = toSafeNonNegativeInt(extra.readBigUInt64LE(cur))
        if (v === undefined) return undefined
        out.localHeaderOffset = v
        cur += 8
      }
      return out
    }
    pos += fieldSize
  }
  return undefined
}

function readZipEntryPayload(
  fd: number,
  entry: ZipEntryInfo,
  maxBytes: number,
  verifiedRegions: Array<{ offset: number; data: Buffer }>,
  prefixOnlyBytes?: number,
): Buffer | undefined {
  if (entry.method === 0) {
    if (entry.compSize !== entry.uncompSize) return undefined
    const readLen = prefixOnlyBytes !== undefined ? Math.min(entry.compSize, prefixOnlyBytes) : entry.compSize
    if (readLen > maxBytes) return undefined
    const data = readExact(fd, readLen, entry.dataOffset)
    if (data === undefined) return undefined
    verifiedRegions.push({ offset: entry.dataOffset, data })
    return data
  }
  if (entry.method === 8) {
    if (entry.compSize > maxBytes || entry.uncompSize > maxBytes) return undefined
    const raw = readExact(fd, entry.compSize, entry.dataOffset)
    if (raw === undefined) return undefined
    verifiedRegions.push({ offset: entry.dataOffset, data: raw })
    try {
      const inflated = inflateRawSync(raw, { maxOutputLength: maxBytes })
      return inflated.length === entry.uncompSize ? inflated : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function isValidIwaPayload(payload: Buffer, uncompSize: number): boolean {
  if (payload.length < 4 || uncompSize < 4 || payload[0] !== 0x00) return false
  const chunkLen = payload[1] | (payload[2] << 8) | (payload[3] << 16)
  return chunkLen > 0 && 4 + chunkLen <= uncompSize
}

function isValidPlistPayload(payload: Buffer): boolean {
  if (payload.length >= 8 && payload.subarray(0, 8).toString("ascii") === "bplist00") return true
  const text = payload.toString("utf8").replace(/^\uFEFF/, "").trimStart()
  return text.startsWith("<?xml") && text.includes("<plist")
}

function verifyKeynoteMarkers(
  fd: number,
  markers: ReadonlyMap<string, ZipEntryInfo>,
  verifiedRegions: Array<{ offset: number; data: Buffer }>,
): boolean {
  // Modern Keynote (6.x+ / iWork '13+): verified Index marker + verified Metadata marker.
  let hasModernIndex = false
  const docIwa = markers.get("Index/Document.iwa")
  if (docIwa !== undefined) {
    const payload = readZipEntryPayload(fd, docIwa, KEYNOTE_MAX_INFLATE_BYTES, verifiedRegions, 4)
    if (payload !== undefined && isValidIwaPayload(payload, docIwa.uncompSize)) {
      hasModernIndex = true
    }
  }
  if (!hasModernIndex) {
    const indexZip = markers.get("Index.zip")
    if (indexZip !== undefined && indexZip.uncompSize >= ZIP_MIN_NON_EMPTY_BYTES) {
      const payload = readZipEntryPayload(fd, indexZip, KEYNOTE_MAX_INFLATE_BYTES, verifiedRegions, 4)
      if (payload !== undefined && payload.length >= 4 && payload.readUInt32LE(0) === ZIP_LOCAL_HEADER_SIG) {
        hasModernIndex = true
      }
    }
  }

  let hasModernMetadata = false
  for (const plistName of ["Metadata/Properties.plist", "Metadata/BuildVersionHistory.plist"]) {
    const plistEntry = markers.get(plistName)
    if (plistEntry === undefined || plistEntry.uncompSize === 0) continue
    const payload = readZipEntryPayload(fd, plistEntry, KEYNOTE_MAX_PLIST_BYTES, verifiedRegions)
    if (payload !== undefined && isValidPlistPayload(payload)) {
      hasModernMetadata = true
      break
    }
  }
  if (!hasModernMetadata) {
    const docId = markers.get("Metadata/DocumentIdentifier")
    if (docId !== undefined && docId.uncompSize >= 36 && docId.uncompSize <= 64) {
      const payload = readZipEntryPayload(fd, docId, 64, verifiedRegions)
      if (payload !== undefined && UUID_PATTERN.test(payload.toString("utf8").trim())) {
        hasModernMetadata = true
      }
    }
  }
  if (hasModernIndex && hasModernMetadata) return true

  // Legacy Keynote '09 single-file ZIP: verified index.apxl XML or gunzipped index.apxl.gz XML.
  const isValidApxlXml = (buf: Buffer): boolean => {
    const head = buf.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "").trimStart()
    return head.startsWith("<?xml") && head.includes("key:presentation")
  }
  const apxl = markers.get("index.apxl")
  if (apxl !== undefined && apxl.uncompSize > 0) {
    const payload = readZipEntryPayload(fd, apxl, KEYNOTE_MAX_INFLATE_BYTES, verifiedRegions, 4096)
    if (payload !== undefined && isValidApxlXml(payload)) return true
  }
  const apxlGz = markers.get("index.apxl.gz")
  if (apxlGz !== undefined && apxlGz.uncompSize >= 18) {
    const payload = readZipEntryPayload(fd, apxlGz, KEYNOTE_MAX_INFLATE_BYTES, verifiedRegions)
    if (payload !== undefined) {
      try {
        const xml = gunzipSync(payload, { maxOutputLength: KEYNOTE_MAX_INFLATE_BYTES })
        if (isValidApxlXml(xml)) return true
      } catch {
        return false
      }
    }
  }
  return false
}

const KEYNOTE_MARKER_NAMES = new Set([
  "Index/Document.iwa",
  "Index.zip",
  "Metadata/Properties.plist",
  "Metadata/BuildVersionHistory.plist",
  "Metadata/DocumentIdentifier",
  "index.apxl",
  "index.apxl.gz",
])

function inspectKeynoteArchive(
  filePath: string,
  stats: Stats,
  computeBlobSha: boolean,
): { isKeynote: false } | { isKeynote: true; blobSha?: string } {
  if (stats.isSymbolicLink() || !stats.isFile()) return { isKeynote: false }
  let fd: number
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR") return { isKeynote: false }
    throw error
  }
  try {
    const fdStats = fstatSync(fd)
    if (!fdStats.isFile() || fdStats.size < ZIP_MIN_NON_EMPTY_BYTES) return { isKeynote: false }
    const size = fdStats.size

    const header = readExact(fd, 4, 0)
    if (header === undefined || header.readUInt32LE(0) !== ZIP_LOCAL_HEADER_SIG) {
      return { isKeynote: false }
    }

    // Keynote archives never carry a ZIP archive comment; requiring EOCD at exact size - 22
    // rejects trailing garbage and comment-smuggled PEM blocks.
    const eocdOffset = size - ZIP_EOCD_BYTES
    const eocd = readExact(fd, ZIP_EOCD_BYTES, eocdOffset)
    if (eocd === undefined || eocd.readUInt32LE(0) !== ZIP_EOCD_SIG) return { isKeynote: false }
    if (eocd.readUInt16LE(20) !== 0) return { isKeynote: false }

    const diskNumber = eocd.readUInt16LE(4)
    const cdStartDisk = eocd.readUInt16LE(6)
    if (diskNumber !== 0 || cdStartDisk !== 0) return { isKeynote: false }

    let entriesOnDisk = eocd.readUInt16LE(8)
    let totalEntries = eocd.readUInt16LE(10)
    let cdSize = eocd.readUInt32LE(12)
    let cdOffset = eocd.readUInt32LE(16)
    let cdEndLimit = eocdOffset

    const verifiedRegions: Array<{ offset: number; data: Buffer }> = [
      { offset: 0, data: header },
      { offset: eocdOffset, data: eocd },
    ]

    const needsZip64 =
      entriesOnDisk === 0xffff ||
      totalEntries === 0xffff ||
      cdSize === 0xffffffff ||
      cdOffset === 0xffffffff
    if (needsZip64) {
      if (eocdOffset < 20) return { isKeynote: false }
      const locatorOffset = eocdOffset - 20
      const locator = readExact(fd, 20, locatorOffset)
      if (locator === undefined || locator.readUInt32LE(0) !== ZIP_ZIP64_LOCATOR_SIG) {
        return { isKeynote: false }
      }
      if (locator.readUInt32LE(4) !== 0 || locator.readUInt32LE(16) !== 1) {
        return { isKeynote: false }
      }
      const zip64EocdOffset = toSafeNonNegativeInt(locator.readBigUInt64LE(8))
      if (zip64EocdOffset === undefined || zip64EocdOffset + 56 !== locatorOffset) {
        return { isKeynote: false }
      }
      const zip64Eocd = readExact(fd, 56, zip64EocdOffset)
      if (zip64Eocd === undefined || zip64Eocd.readUInt32LE(0) !== ZIP_ZIP64_EOCD_SIG) {
        return { isKeynote: false }
      }
      if (zip64Eocd.readUInt32LE(16) !== 0 || zip64Eocd.readUInt32LE(20) !== 0) {
        return { isKeynote: false }
      }
      const entriesOnDisk64 = toSafeNonNegativeInt(zip64Eocd.readBigUInt64LE(24))
      const totalEntries64 = toSafeNonNegativeInt(zip64Eocd.readBigUInt64LE(32))
      const cdSize64 = toSafeNonNegativeInt(zip64Eocd.readBigUInt64LE(40))
      const cdOffset64 = toSafeNonNegativeInt(zip64Eocd.readBigUInt64LE(48))
      if (
        entriesOnDisk64 === undefined ||
        totalEntries64 === undefined ||
        cdSize64 === undefined ||
        cdOffset64 === undefined ||
        entriesOnDisk64 !== totalEntries64
      ) {
        return { isKeynote: false }
      }
      entriesOnDisk = entriesOnDisk64
      totalEntries = totalEntries64
      cdSize = cdSize64
      cdOffset = cdOffset64
      cdEndLimit = zip64EocdOffset
      verifiedRegions.push({ offset: locatorOffset, data: locator }, { offset: zip64EocdOffset, data: zip64Eocd })
    } else if (entriesOnDisk !== totalEntries) {
      return { isKeynote: false }
    }

    if (
      totalEntries <= 0 ||
      totalEntries > ZIP_MAX_CENTRAL_DIR_ENTRIES ||
      cdSize < 46 ||
      cdSize > ZIP_MAX_CENTRAL_DIR_BYTES ||
      cdOffset < 30 ||
      cdOffset + cdSize !== cdEndLimit
    ) {
      return { isKeynote: false }
    }

    const cdBuf = readExact(fd, cdSize, cdOffset)
    if (cdBuf === undefined) return { isKeynote: false }
    verifiedRegions.push({ offset: cdOffset, data: cdBuf })

    let cursor = 0
    const spans: Array<{ start: number; end: number }> = []
    const markers = new Map<string, ZipEntryInfo>()

    for (let i = 0; i < totalEntries; i++) {
      if (cursor + 46 > cdBuf.length) return { isKeynote: false }
      if (cdBuf.readUInt32LE(cursor) !== ZIP_CENTRAL_DIR_SIG) return { isKeynote: false }
      const flags = cdBuf.readUInt16LE(cursor + 8)
      const method = cdBuf.readUInt16LE(cursor + 10)
      if ((flags & 1) !== 0 || (method !== 0 && method !== 8)) return { isKeynote: false }

      const rawCompSize = cdBuf.readUInt32LE(cursor + 20)
      const rawUncompSize = cdBuf.readUInt32LE(cursor + 24)
      const nameLen = cdBuf.readUInt16LE(cursor + 28)
      const extraLen = cdBuf.readUInt16LE(cursor + 30)
      const commentLen = cdBuf.readUInt16LE(cursor + 32)
      const rawLocalHeaderOffset = cdBuf.readUInt32LE(cursor + 42)
      if (commentLen !== 0) return { isKeynote: false }

      const nameStart = cursor + 46
      const extraStart = nameStart + nameLen
      const next = extraStart + extraLen
      if (next > cdBuf.length) return { isKeynote: false }

      const needsUncomp64 = rawUncompSize === 0xffffffff
      const needsComp64 = rawCompSize === 0xffffffff
      const needsOffset64 = rawLocalHeaderOffset === 0xffffffff
      const isZip64Entry = needsUncomp64 || needsComp64 || needsOffset64
      let compSize = rawCompSize
      let uncompSize = rawUncompSize
      let localHeaderOffset = rawLocalHeaderOffset
      if (isZip64Entry) {
        const parsed64 = parseZip64ExtraField(
          cdBuf.subarray(extraStart, next),
          needsUncomp64,
          needsComp64,
          needsOffset64,
        )
        if (parsed64 === undefined) return { isKeynote: false }
        if (parsed64.uncompSize !== undefined) uncompSize = parsed64.uncompSize
        if (parsed64.compSize !== undefined) compSize = parsed64.compSize
        if (parsed64.localHeaderOffset !== undefined) localHeaderOffset = parsed64.localHeaderOffset
      }

      if (localHeaderOffset + 30 + nameLen > cdOffset) return { isKeynote: false }
      const localHeader = readExact(fd, 30 + nameLen, localHeaderOffset)
      if (localHeader === undefined || localHeader.readUInt32LE(0) !== ZIP_LOCAL_HEADER_SIG) {
        return { isKeynote: false }
      }
      if (
        localHeader.readUInt16LE(6) !== flags ||
        localHeader.readUInt16LE(8) !== method ||
        localHeader.readUInt16LE(26) !== nameLen
      ) {
        return { isKeynote: false }
      }
      const cdNameBuf = cdBuf.subarray(nameStart, extraStart)
      if (!localHeader.subarray(30).equals(cdNameBuf)) return { isKeynote: false }

      const hasDataDescriptor = (flags & 0x08) !== 0
      if (!hasDataDescriptor) {
        const localComp = localHeader.readUInt32LE(18)
        const localUncomp = localHeader.readUInt32LE(22)
        if (localComp !== rawCompSize || localUncomp !== rawUncompSize) return { isKeynote: false }
      }

      const localExtraLen = localHeader.readUInt16LE(28)
      const dataOffset = localHeaderOffset + 30 + nameLen + localExtraLen
      let entryEnd = dataOffset + compSize
      if (entryEnd > cdOffset) return { isKeynote: false }

      if (hasDataDescriptor) {
        const baseDescLen = isZip64Entry ? 20 : 12
        if (entryEnd + baseDescLen > cdOffset) return { isKeynote: false }
        const descHead = readExact(fd, 4, entryEnd)
        if (descHead === undefined) return { isKeynote: false }
        const hasSig = descHead.readUInt32LE(0) === ZIP_DATA_DESCRIPTOR_SIG
        const descLen = baseDescLen + (hasSig ? 4 : 0)
        if (entryEnd + descLen > cdOffset) return { isKeynote: false }
        const desc = readExact(fd, descLen, entryEnd)
        if (desc === undefined) return { isKeynote: false }
        const fieldBase = hasSig ? 4 : 0
        const descCrc = desc.readUInt32LE(fieldBase)
        const cdCrc = cdBuf.readUInt32LE(cursor + 16)
        const descComp = isZip64Entry
          ? toSafeNonNegativeInt(desc.readBigUInt64LE(fieldBase + 4))
          : desc.readUInt32LE(fieldBase + 4)
        const descUncomp = isZip64Entry
          ? toSafeNonNegativeInt(desc.readBigUInt64LE(fieldBase + 12))
          : desc.readUInt32LE(fieldBase + 8)
        if (descCrc !== cdCrc || descComp !== compSize || descUncomp !== uncompSize) {
          return { isKeynote: false }
        }
        verifiedRegions.push({ offset: entryEnd, data: desc })
        entryEnd += descLen
      }

      verifiedRegions.push({ offset: localHeaderOffset, data: localHeader })
      spans.push({ start: localHeaderOffset, end: entryEnd })

      const name = cdNameBuf.toString("utf8")
      if (KEYNOTE_MARKER_NAMES.has(name) && !markers.has(name)) {
        markers.set(name, { name, method, compSize, uncompSize, dataOffset })
      }
      cursor = next
    }
    if (cursor !== cdBuf.length || spans.length !== totalEntries) return { isKeynote: false }

    // Require every byte from 0 to cdOffset to belong to a validated entry with no gaps or overlaps.
    spans.sort((a, b) => a.start - b.start)
    if (spans[0].start !== 0 || spans[spans.length - 1].end !== cdOffset) return { isKeynote: false }
    for (let i = 1; i < spans.length; i++) {
      if (spans[i].start !== spans[i - 1].end) return { isKeynote: false }
    }

    if (!verifyKeynoteMarkers(fd, markers, verifiedRegions)) return { isKeynote: false }

    // Stream the entire file once to reject any embedded PEM private-key header (including across
    // chunk boundaries) and, when needed for snapshot staging, compute the exact Git blob SHA while
    // re-checking every validated ZIP region against the bytes actually hashed.
    verifiedRegions.sort((a, b) => a.offset - b.offset)
    const hash = computeBlobSha ? createHash("sha1").update(Buffer.from(`blob ${size}\0`, "utf8")) : undefined
    const chunkBuf = Buffer.allocUnsafe(HASH_STREAM_CHUNK_BYTES)
    let offset = 0
    let firstActiveRegion = 0
    let prevTail = ""
    while (offset < size) {
      const toRead = Math.min(chunkBuf.length, size - offset)
      const n = readSync(fd, chunkBuf, 0, toRead, offset)
      if (n === 0) return { isKeynote: false }
      const slice = chunkBuf.subarray(0, n)
      const text = prevTail + slice.toString("latin1")
      if (PEM_PRIVATE_KEY_HEADER_PATTERN.test(text)) return { isKeynote: false }
      prevTail = text.slice(-PEM_SCAN_OVERLAP_BYTES)

      const chunkEnd = offset + n
      while (
        firstActiveRegion < verifiedRegions.length &&
        verifiedRegions[firstActiveRegion].offset + verifiedRegions[firstActiveRegion].data.length <= offset
      ) {
        firstActiveRegion++
      }
      for (let r = firstActiveRegion; r < verifiedRegions.length; r++) {
        const region = verifiedRegions[r]
        if (region.offset >= chunkEnd) break
        if (!matchesRegion(slice, offset, region.offset, region.data)) return { isKeynote: false }
      }
      hash?.update(slice)
      offset += n
    }
    const extraProbe = Buffer.allocUnsafe(1)
    if (readSync(fd, extraProbe, 0, 1, size) !== 0) return { isKeynote: false }
    return hash !== undefined ? { isKeynote: true, blobSha: hash.digest("hex") } : { isKeynote: true }
  } finally {
    closeSync(fd)
  }
}

interface SecretClassification {
  reason?: string
  keynoteBlobSha?: string
}

function classifySecretExclusion(
  relPath: string,
  committedBlobs: ReadonlyMap<string, CommittedBlobInfo>,
  repoRoot: string,
  stats: Stats,
  options: { computeKeynoteBlobSha?: boolean } = {},
): SecretClassification {
  const segments = relPath.split("/")
  const base = segments[segments.length - 1]
  if (base === undefined || base.length === 0) return {}
  const lowerBase = base.toLowerCase()

  // secrets/ directory at any depth
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].toLowerCase() === "secrets") {
      return { reason: "secrets/ directory" }
    }
  }

  // .env* files except committed *.example / *.sample / *.template templates whose content still matches HEAD
  if (isEnvSegment(base)) {
    const committed = committedBlobs.get(relPath)
    if (ENV_TEMPLATE_PATTERN.test(base) && committed !== undefined) {
      if (workingTreeMatchesCommittedBlob(repoRoot, relPath, committed, stats)) {
        return {}
      }
      return { reason: ".env* file (modified template)" }
    }
    return { reason: ".env* file" }
  }

  // Credential RC files (evaluated before the Keynote .key exception)
  if (CREDENTIAL_RC_FILES.has(lowerBase)) {
    return { reason: `${lowerBase} credentials file` }
  }

  // Private SSH keys (exclude public .pub companions; evaluated before the Keynote .key exception so e.g. id_rsa.key stays excluded)
  if (PRIVATE_SSH_KEY_PATTERN.test(base) && !lowerBase.endsWith(".pub")) {
    return { reason: "private SSH key" }
  }

  // Key and certificate bundle extensions (except verified Apple Keynote .key ZIP archives)
  if (SECRET_EXTENSION_PATTERN.test(base)) {
    if (lowerBase.endsWith(".key") && !hasSymlinkAncestor(repoRoot, relPath)) {
      const keynote = inspectKeynoteArchive(
        join(repoRoot, relPath),
        stats,
        options.computeKeynoteBlobSha === true,
      )
      if (keynote.isKeynote) {
        return { keynoteBlobSha: keynote.blobSha }
      }
    }
    return { reason: "key/certificate file" }
  }

  return {}
}

export function assertRegularFileNoSymlinkAncestors(repoRoot: string, relPath: string): void {
  if (!isSafeRelativeRepoPath(relPath)) {
    throw new Error(`Unsafe secret path "${relPath}".`)
  }
  const segments = relPath.split("/")
  let cur = repoRoot
  for (let i = 0; i < segments.length - 1; i++) {
    cur = join(cur, segments[i])
    const st = lstatSync(cur)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Secret path "${relPath}" traverses non-directory or symlink ancestor "${segments.slice(0, i + 1).join("/")}".`)
    }
  }
  const leaf = lstatSync(join(repoRoot, relPath))
  if (leaf.isSymbolicLink() || !leaf.isFile()) {
    throw new Error(`Secret path "${relPath}" is not a regular file.`)
  }
}

export function createSecretTarBase64Lines(repoRoot: string, secretPaths: string[]): string[] {
  if (secretPaths.length === 0) return []
  for (const relPath of secretPaths) {
    assertRegularFileNoSymlinkAncestors(repoRoot, relPath)
  }
  const tarPaths = secretPaths.map(p => `./${p}`)
  const tarBuf = execFileSync("tar", ["-cf", "-", "-C", repoRoot, "--", ...tarPaths], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const b64 = tarBuf.toString("base64")
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 512) {
    lines.push(b64.slice(i, i + 512))
  }
  return lines
}

function walkIgnoredSecretsDir(
  repoRoot: string,
  dirRel: string,
  onFile: (relPath: string) => void,
  onSymlink: (relPath: string) => void,
): void {
  const absDir = join(repoRoot, dirRel)
  const entries = readdirSync(absDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.toLowerCase() === ".git") continue
    const relPath = `${dirRel}/${entry.name}`
    const stats = lstatAllowMissing(join(repoRoot, relPath))
    if (stats === undefined) continue
    if (stats.isSymbolicLink()) {
      onSymlink(relPath)
    } else if (stats.isDirectory()) {
      walkIgnoredSecretsDir(repoRoot, relPath, onFile, onSymlink)
    } else if (stats.isFile()) {
      onFile(relPath)
    }
  }
}

export function hasSymlinkAncestor(repoRoot: string, relPath: string): boolean {
  const segments = relPath.split("/")
  let cur = repoRoot
  for (let i = 0; i < segments.length - 1; i++) {
    cur = join(cur, segments[i])
    const st = lstatAllowMissing(cur)
    if (st === undefined || st.isSymbolicLink() || !st.isDirectory()) return true
  }
  return false
}

function collectIgnoredSecretFiles(
  repoRoot: string,
  committedBlobs: ReadonlyMap<string, CommittedBlobInfo>,
  alreadySeen: Set<string>,
  secrets: SelectedSecretFile[],
  skippedSecretSymlinks: string[],
): void {
  const rawIgnored = runGit(
    ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"],
    { cwd: repoRoot, noOptionalLocks: true },
  )

  for (const rawEntry of rawIgnored.split("\0")) {
    if (rawEntry.length === 0) continue

    if (rawEntry.endsWith("/")) {
      // Only descend into ignored directories that themselves are (or sit inside) a secrets/ directory,
      // so dependency/build caches like node_modules/ or dist/ are never scanned.
      const dirRel = rawEntry.replace(/\/+$/, "")
      if (!isSafeRelativeRepoPath(dirRel)) continue
      const segments = dirRel.split("/")
      if (!segments.some(seg => seg.toLowerCase() === "secrets")) continue

      if (hasSymlinkAncestor(repoRoot, dirRel)) continue
      const dirStats = lstatAllowMissing(join(repoRoot, dirRel))
      if (dirStats === undefined || !dirStats.isDirectory() || dirStats.isSymbolicLink()) continue

      walkIgnoredSecretsDir(
        repoRoot,
        dirRel,
        relPath => {
          if (alreadySeen.has(relPath) || !isSafeRelativeRepoPath(relPath)) return
          alreadySeen.add(relPath)
          secrets.push({ path: relPath, reason: "secrets/ directory" })
        },
        relPath => {
          if (alreadySeen.has(relPath)) return
          alreadySeen.add(relPath)
          skippedSecretSymlinks.push(relPath)
        },
      )
      continue
    }

    if (alreadySeen.has(rawEntry) || !isSafeRelativeRepoPath(rawEntry)) continue
    const stats = lstatAllowMissing(join(repoRoot, rawEntry))
    if (stats === undefined) continue
    const { reason } = classifySecretExclusion(rawEntry, committedBlobs, repoRoot, stats)
    if (reason === undefined) continue

    if (stats.isSymbolicLink() || hasSymlinkAncestor(repoRoot, rawEntry)) {
      alreadySeen.add(rawEntry)
      skippedSecretSymlinks.push(rawEntry)
    } else if (stats.isFile()) {
      alreadySeen.add(rawEntry)
      secrets.push({ path: rawEntry, reason })
    }
  }
}

export function selectSnapshotFiles(
  repoRoot: string,
  options: { includeSecrets?: boolean } = {},
): SelectedSnapshotFiles {
  const rawList = runGit(
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repoRoot, noOptionalLocks: true },
  )

  const committedBlobs = listCommittedBlobs(repoRoot)
  const seen = new Set<string>()
  const included: string[] = []
  const excluded: ExcludedSnapshotFile[] = []
  const secrets: SelectedSecretFile[] = []
  const skippedSecretSymlinks: string[] = []
  const secretSeen = new Set<string>()
  let excludedCommitted = false
  const templateBlobs = new Map<string, VerifiedSnapshotBlob>()
  const keynoteBlobs = new Map<string, VerifiedSnapshotBlob>()

  for (const relPath of rawList.split("\0")) {
    if (relPath.length === 0 || seen.has(relPath)) continue
    seen.add(relPath)

    if (relPath.endsWith("/")) {
      throw new Error(`Nested Git repository "${relPath}" is not supported in v1.`)
    }

    // Use throwIfNoEntry: false so only missing files (ENOENT, e.g. deleted tracked files) are omitted;
    // permission or I/O errors throw loudly instead of silently looking like deletions.
    const stats = lstatAllowMissing(join(repoRoot, relPath))
    if (stats === undefined) continue

    if (stats.isDirectory()) {
      throw new Error(`Nested repository or directory entry "${relPath}" is not supported in v1.`)
    }

    const { reason, keynoteBlobSha } = classifySecretExclusion(relPath, committedBlobs, repoRoot, stats, {
      computeKeynoteBlobSha: true,
    })
    if (reason !== undefined) {
      excluded.push({ path: relPath, reason })
      if (committedBlobs.has(relPath)) {
        excludedCommitted = true
      }
      if (options.includeSecrets === true && isSafeRelativeRepoPath(relPath)) {
        secretSeen.add(relPath)
        if (stats.isSymbolicLink() || hasSymlinkAncestor(repoRoot, relPath)) {
          skippedSecretSymlinks.push(relPath)
        } else if (stats.isFile()) {
          secrets.push({ path: relPath, reason })
        }
      }
      continue
    }

    included.push(relPath)
    const committed = committedBlobs.get(relPath)
    if (committed !== undefined && isEnvSegment(relPath.split("/").at(-1)!)) {
      templateBlobs.set(relPath, { mode: committed.mode, sha: committed.sha })
    }
    if (keynoteBlobSha !== undefined) {
      const mode = process.platform === "win32" ? "100644" : (stats.mode & 0o111) !== 0 ? "100755" : "100644"
      keynoteBlobs.set(relPath, { mode, sha: keynoteBlobSha })
    }
  }

  if (options.includeSecrets === true) {
    collectIgnoredSecretFiles(repoRoot, committedBlobs, secretSeen, secrets, skippedSecretSymlinks)
  }

  included.sort()
  excluded.sort((a, b) => a.path.localeCompare(b.path))
  secrets.sort((a, b) => a.path.localeCompare(b.path))
  skippedSecretSymlinks.sort()
  return {
    included,
    excluded,
    secrets,
    skippedSecretSymlinks,
    excludedCommitted,
    templateBlobs,
    keynoteBlobs,
  }
}
