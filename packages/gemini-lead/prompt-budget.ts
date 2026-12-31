// UTF-8 byte budgeting, splitting, and size limits for prompts sent to `agy acp`.
// agy 1.6.4 enforces two separate per-step limits:
// - `MaxTokensPerUserInputStep = 64,000` at 3.0 UTF-8 bytes/token (192,000 bytes including wrapper metadata) on each `session/prompt`.
// - `ToolOutputConfig.MaxOutputBytes = 10,240` bytes (and `MaxTokensPerStep = 16,384` / 49,152 bytes) on MCP tool results.
import { ANTIGRAVITY_WINDOW } from "@opencode-kit/core/provider-capabilities"
import { MAX_ATTACHMENT, MAX_ATTACHMENTS, sizeOf, withLead, type ContentBlock, type MediaBlock } from "./attachments.ts"
import type { Resolution } from "./tool-server.ts"

/** Maximum UTF-8 bytes of text sent in one ACP `session/prompt` (32 KB headroom below agy 1.6.4's 192,000-byte cap). */
export const MAX_PROMPT_STEP_BYTES = 160_000
/** Maximum UTF-8 bytes returned inline in an MCP tool answer (headroom below agy 1.6.4's 10,240-byte tool spill cap). */
export const MAX_TOOL_RESULT_BYTES = 9_000
/** Room for what a compaction leaves behind and for the reply. */
export const REPLY_HEADROOM_TOKENS = 64_000
/** Conservative estimator matching agy's `EstimateTokenCounter` (3.0 UTF-8 bytes per token). */
export const BYTES_PER_TOKEN_ESTIMATE = 3
/** Per-part wall-clock limit for intermediate staging turns that should reply only with OK (covers large-context prefill and mid-staging compaction). */
export const STAGING_PART_TIMEOUT_MS = 180_000
/** Per-part wall-clock limit for intermediate staging turns carrying media (video/audio ingestion takes longer than text). */
export const STAGING_MEDIA_PART_TIMEOUT_MS = 240_000

const MIB = 1024 * 1024
/** Conservative token estimate per still image (Gemini 4 still images are ~1,120 tokens; 1,600 leaves headroom). */
export const IMAGE_TOKENS_ESTIMATE = 1_600
/** Minimum token estimate for one non-image media block (audio, video, or PDF). */
export const MIN_MEDIA_BLOCK_TOKENS = 500
/** Conservative tokens per MiB of base64 for compressed audio (~8,192 tok/MiB base64 ≈ 10,923 tok/MiB raw). */
export const COMPRESSED_AUDIO_TOKENS_PER_MIB = 8_192
/** Conservative tokens per MiB of base64 for uncompressed audio (WAV/AIFF/PCM: ~2,048 tok/MiB base64 ≈ 2,731 tok/MiB raw). */
export const UNCOMPRESSED_AUDIO_TOKENS_PER_MIB = 2_048
/** Conservative tokens per MiB of base64 for video and PDF blobs (~3,072 tok/MiB base64 ≈ 4,096 tok/MiB raw). */
export const RESOURCE_TOKENS_PER_MIB = 3_072
/** Conservative high-detail video + audio token rate per second when container duration is parsed. */
export const VIDEO_TOKENS_PER_SECOND = 312
/** Conservative audio token rate per second when container duration is parsed. */
export const AUDIO_TOKENS_PER_SECOND = 32

const UNCOMPRESSED_AUDIO_MIME = /^audio\/(?:x-)?(?:wav|wave|aiff|pcm|l16)(?:$|;)/i
const ISO_BMFF_MIMES = new Set([
  "video/mp4",
  "video/quicktime",
  "video/m4v",
  "video/x-m4v",
  "video/3gpp",
  "video/3gpp2",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/3gpp",
  "audio/3gpp2",
])
const WAV_MIMES = new Set([
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/vnd.wave",
])

const baseMime = (mimeType: string): string => mimeType.split(";", 1)[0].trim().toLowerCase()

interface IsoBox {
  readonly type: string
  readonly payloadStart: number
  readonly end: number
}

function readIsoBox(buf: Buffer, offset: number, limit: number): IsoBox | undefined {
  if (offset < 0 || offset + 8 > limit) return undefined
  const rawSize = buf.readUInt32BE(offset)
  const type = buf.toString("latin1", offset + 4, offset + 8)
  if (rawSize === 0) {
    return { type, payloadStart: offset + 8, end: limit }
  }
  if (rawSize === 1) {
    if (offset + 16 > limit) return undefined
    const bigSize = buf.readBigUInt64BE(offset + 8)
    if (bigSize < 16n || bigSize > BigInt(limit - offset)) return undefined
    return { type, payloadStart: offset + 16, end: offset + Number(bigSize) }
  }
  if (rawSize < 8 || rawSize > limit - offset) return undefined
  return { type, payloadStart: offset + 8, end: offset + rawSize }
}

/** Parses duration in seconds from top-level ISO-BMFF `moov` -> `mvhd` (version 0 32-bit and version 1 64-bit). */
function parseIsoBmffDuration(buf: Buffer): number | undefined {
  let offset = 0
  while (offset < buf.length) {
    const box = readIsoBox(buf, offset, buf.length)
    if (box === undefined) return undefined
    if (box.type === "moov") {
      let childOffset = box.payloadStart
      while (childOffset < box.end) {
        const child = readIsoBox(buf, childOffset, box.end)
        if (child === undefined) return undefined
        if (child.type === "mvhd") {
          const start = child.payloadStart
          const payloadLength = child.end - start
          if (payloadLength < 20) return undefined
          const version = buf.readUInt8(start)
          if (version === 0) {
            const timescale = buf.readUInt32BE(start + 12)
            const duration = buf.readUInt32BE(start + 16)
            if (timescale === 0 || duration === 0 || duration === 0xffffffff) return undefined
            return duration / timescale
          }
          if (version === 1) {
            if (payloadLength < 32) return undefined
            const timescale = buf.readUInt32BE(start + 20)
            const duration = buf.readBigUInt64BE(start + 24)
            if (timescale === 0 || duration === 0n || duration === 0xffffffffffffffffn) return undefined
            const seconds = Number(duration) / timescale
            return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
          }
          return undefined
        }
        childOffset = child.end
      }
      return undefined
    }
    offset = box.end
  }
  return undefined
}

/** Parses exact duration in seconds from a RIFF/WAVE header (`fmt ` byteRate + `data` chunk size). */
function parseWavDuration(buf: Buffer): number | undefined {
  if (buf.length < 12) return undefined
  if (buf.toString("latin1", 0, 4) !== "RIFF" || buf.toString("latin1", 8, 12) !== "WAVE") return undefined
  const riffSize = buf.readUInt32LE(4)
  if (riffSize < 4 || 8 + riffSize > buf.length) return undefined
  const riffEnd = 8 + riffSize
  let byteRate: number | undefined
  let dataSize: number | undefined
  let offset = 12
  while (offset + 8 <= riffEnd) {
    const chunkId = buf.toString("latin1", offset, offset + 4)
    const chunkSize = buf.readUInt32LE(offset + 4)
    const payloadStart = offset + 8
    if (payloadStart + chunkSize > riffEnd) return undefined
    if (chunkId === "fmt ") {
      if (chunkSize < 16) return undefined
      const rate = buf.readUInt32LE(payloadStart + 8)
      if (rate === 0) return undefined
      byteRate = rate
    } else if (chunkId === "data") {
      if (chunkSize === 0 || chunkSize === 0xffffffff) return undefined
      dataSize = chunkSize
    }
    if (byteRate !== undefined && dataSize !== undefined) return dataSize / byteRate
    const nextOffset = payloadStart + chunkSize + (chunkSize % 2)
    if (nextOffset <= offset || nextOffset > riffEnd) break
    offset = nextOffset
  }
  return byteRate !== undefined && dataSize !== undefined ? dataSize / byteRate : undefined
}

/** Extracts media duration in seconds from supported container headers (ISO-BMFF and RIFF/WAVE), returning `undefined` otherwise. */
export function parseMediaDurationSeconds(mimeType: string, base64: string): number | undefined {
  const mime = baseMime(mimeType)
  const isIsoBmff = ISO_BMFF_MIMES.has(mime)
  const isWav = WAV_MIMES.has(mime)
  if (!isIsoBmff && !isWav) return undefined
  if (base64.length === 0 || base64.length > MAX_ATTACHMENT) return undefined
  const buf = Buffer.from(base64, "base64")
  if (buf.length === 0) return undefined
  return isIsoBmff ? parseIsoBmffDuration(buf) : parseWavDuration(buf)
}

const WRAPPER_RESERVE_BYTES = 256

export const DEFERRED_STEER_NOTE = "Holding this large message until Antigravity finishes the current turn so it can be delivered whole.\n\n"
export const STAGING_BLOCKED_TOOL: Resolution = {
  text: "OpenCode is still delivering earlier parts of a large input. Do not call tools or answer yet; reply only with OK until the final part arrives.",
  isError: true,
}

export const stagingNote = (hasCatchUp: boolean): string =>
  hasCatchUp ? "Loading earlier conversation…\n\n" : "Loading large input…\n\n"

export const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8")
export const estimateTokens = (bytes: number): number => Math.ceil(bytes / BYTES_PER_TOKEN_ESTIMATE)

/** Conservative token estimate for one ACP media block, used to guard Antigravity's working context window before staging. */
export function estimateMediaBlockTokens(block: MediaBlock): number {
  if (block.type === "image") return IMAGE_TOKENS_ESTIMATE
  const mimeType = block.type === "resource" ? block.resource.mimeType : block.mimeType
  const data = block.type === "resource" ? block.resource.blob : block.data
  const durationSeconds = parseMediaDurationSeconds(mimeType, data)
  if (durationSeconds !== undefined) {
    const rate = baseMime(mimeType).startsWith("audio/") ? AUDIO_TOKENS_PER_SECOND : VIDEO_TOKENS_PER_SECOND
    return Math.max(MIN_MEDIA_BLOCK_TOKENS, Math.ceil(durationSeconds * rate))
  }
  const base64Bytes = sizeOf(block)
  if (block.type === "audio") {
    const rate = UNCOMPRESSED_AUDIO_MIME.test(mimeType)
      ? UNCOMPRESSED_AUDIO_TOKENS_PER_MIB
      : COMPRESSED_AUDIO_TOKENS_PER_MIB
    return Math.max(MIN_MEDIA_BLOCK_TOKENS, Math.ceil((base64Bytes * rate) / MIB))
  }
  return Math.max(MIN_MEDIA_BLOCK_TOKENS, Math.ceil((base64Bytes * RESOURCE_TOKENS_PER_MIB) / MIB))
}

/** Conservative total token estimate across all media blocks in `blocks`. */
export function estimateMediaTokens(blocks: readonly ContentBlock[]): number {
  let total = 0
  for (const block of blocks) {
    if (block.type !== "text") total += estimateMediaBlockTokens(block)
  }
  return total
}

const textBytesOf = (blocks: readonly ContentBlock[]): number =>
  blocks.reduce((sum, block) => sum + (block.type === "text" ? utf8Bytes(block.text) : 0), 0)

const mediaBytesOf = (blocks: readonly ContentBlock[]): number =>
  blocks.reduce((sum, block) => sum + (block.type === "text" ? 0 : sizeOf(block)), 0)

/** Renders a JSON array with one record per line so newline splits fall cleanly between records. */
export const jsonLines = (items: readonly unknown[]): string =>
  items.length === 0 ? "[]" : `[\n${items.map(item => JSON.stringify(item)).join(",\n")}\n]`

const codePointUtf8Bytes = (cp: number): number =>
  cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4

/** Splits `text` into chunks each at most `maxBytes` UTF-8 bytes, preferring newline boundaries and never splitting a surrogate pair. */
export function splitUtf8Text(text: string, maxBytes: number): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes < 4) throw new Error(`maxBytes must be an integer >= 4 (got ${maxBytes})`)
  if (text === "" || utf8Bytes(text) <= maxBytes) return [text]
  const chunks: string[] = []
  let start = 0
  while (start < text.length) {
    let bytes = 0
    let end = start
    let lastNewlineAfter = -1
    while (end < text.length) {
      const cp = text.codePointAt(end)!
      const width = cp > 0xffff ? 2 : 1
      const stepBytes = codePointUtf8Bytes(cp)
      if (bytes + stepBytes > maxBytes) break
      bytes += stepBytes
      end += width
      if (cp === 0x0a) lastNewlineAfter = end
    }
    if (end === start) {
      // Defensive guard: impossible when maxBytes >= 4.
      const cp = text.codePointAt(start)!
      end = start + (cp > 0xffff ? 2 : 1)
    } else if (end < text.length && lastNewlineAfter > start) {
      end = lastNewlineAfter
    }
    chunks.push(text.slice(start, end))
    start = end
  }
  return chunks
}

export interface DeliveryPlan {
  /** Ordered prompt payloads. Length 1 is the single-turn fast path; length > 1 uses staged idle delivery for `0..N-2`. */
  readonly parts: readonly (readonly ContentBlock[])[]
  /** Total UTF-8 bytes of text across all planned parts (including framing headers). */
  readonly totalTextBytes: number
  /** Total base64 bytes of media across all planned parts. */
  readonly totalMediaBytes: number
  /** Conservative estimated tokens for all media blocks across all planned parts. */
  readonly estimatedMediaTokens: number
}

const stageHeader = (part: number, total: number): string =>
  `[OpenCode input part ${part} of ${total} — more parts follow immediately. Do not call tools or answer yet; reply only with OK.]\n\n`

const finalHeader = (total: number): string =>
  `[OpenCode input part ${total} of ${total} — final part. Respond to the full input across all ${total} parts.]\n\n`

/** Plans delivery of optional catch-up `prefix` plus `bodyBlocks` under both `maxStepBytes` (UTF-8 text) and
 * `maxStepAttachments` (base64 media) per `session/prompt`.
 * - Single-turn fast path when both budgets fit in one prompt.
 * - Text-only overflow keeps catch-up first, then message text, with media attached to the final part.
 * - Media overflow preserves block ordering so each file stays paired with its label/text across staged turns. */
export function planDelivery({
  prefix,
  bodyBlocks,
  maxStepBytes = MAX_PROMPT_STEP_BYTES,
  maxStepAttachments = MAX_ATTACHMENTS,
}: {
  readonly prefix?: string
  readonly bodyBlocks: readonly ContentBlock[]
  readonly maxStepBytes?: number
  readonly maxStepAttachments?: number
}): DeliveryPlan {
  if (!Number.isInteger(maxStepAttachments) || maxStepAttachments < 1) {
    throw new Error(`maxStepAttachments must be a positive integer (got ${maxStepAttachments})`)
  }
  for (const block of bodyBlocks) {
    if (block.type !== "text") {
      const mediaBytes = sizeOf(block)
      if (mediaBytes > maxStepAttachments) {
        throw new Error(`Single media block (${mediaBytes.toLocaleString("en-US")} bytes) exceeds maxStepAttachments (${maxStepAttachments.toLocaleString("en-US")} bytes)`)
      }
    }
  }
  const lead = prefix === undefined || prefix === "" ? "" : `${prefix}\n\n`
  const single = withLead(lead, bodyBlocks)
  const singleTextBytes = textBytesOf(single)
  const singleMediaBytes = mediaBytesOf(single)
  const estimatedMediaTokens = estimateMediaTokens(bodyBlocks)
  if (singleTextBytes <= maxStepBytes && singleMediaBytes <= maxStepAttachments) {
    return { parts: [single], totalTextBytes: singleTextBytes, totalMediaBytes: singleMediaBytes, estimatedMediaTokens }
  }
  const contentLimit = Math.max(64, maxStepBytes - WRAPPER_RESERVE_BYTES)

  if (singleMediaBytes <= maxStepAttachments) {
    const media: MediaBlock[] = []
    const textPieces: string[] = []
    for (const block of bodyBlocks) {
      if (block.type === "text") textPieces.push(block.text)
      else media.push(block)
    }
    const bodyText = textPieces.join("\n")
    const rawParts: string[] = []
    if (prefix !== undefined && prefix !== "") rawParts.push(...splitUtf8Text(prefix, contentLimit))
    if (bodyText !== "") rawParts.push(...splitUtf8Text(bodyText, contentLimit))
    if (rawParts.length === 0) rawParts.push("")

    if (rawParts.length === 1) {
      const only: ContentBlock[] = [{ type: "text", text: rawParts[0] }, ...media]
      return { parts: [only], totalTextBytes: utf8Bytes(rawParts[0]), totalMediaBytes: singleMediaBytes, estimatedMediaTokens }
    }

    const total = rawParts.length
    let totalTextBytes = 0
    const parts: ContentBlock[][] = rawParts.map((chunk, index) => {
      const isLast = index === total - 1
      const framed = `${isLast ? finalHeader(total) : stageHeader(index + 1, total)}${chunk}`
      totalTextBytes += utf8Bytes(framed)
      return isLast ? [{ type: "text", text: framed }, ...media] : [{ type: "text", text: framed }]
    })
    return { parts, totalTextBytes, totalMediaBytes: singleMediaBytes, estimatedMediaTokens }
  }

  // Media overflow (with or without text overflow): pack blocks in order under both `contentLimit` (text)
  // and `maxStepAttachments` (base64 media), flushing ahead of a text block whose immediately following
  // media block would overflow the current part so each file stays paired with its label.
  const rawParts: ContentBlock[][] = []
  let current: ContentBlock[] = []
  let currentTextBytes = 0
  let currentMediaBytes = 0

  const flush = () => {
    if (current.length === 0) return
    rawParts.push(current)
    current = []
    currentTextBytes = 0
    currentMediaBytes = 0
  }

  const pushText = (text: string, sep = "\n") => {
    if (text === "") return
    const last = current.at(-1)
    const sepBytes = last?.type === "text" ? utf8Bytes(sep) : 0
    const bytes = utf8Bytes(text)
    if (currentTextBytes + sepBytes + bytes <= contentLimit) {
      if (last?.type === "text") current[current.length - 1] = { type: "text", text: `${last.text}${sep}${text}` }
      else current.push({ type: "text", text })
      currentTextBytes += sepBytes + bytes
      return
    }
    flush()
    for (const chunk of splitUtf8Text(text, contentLimit)) {
      if (current.length > 0) flush()
      current.push({ type: "text", text: chunk })
      currentTextBytes = utf8Bytes(chunk)
    }
  }

  let nextSep = "\n"
  if (prefix !== undefined && prefix !== "") {
    pushText(prefix)
    nextSep = "\n\n"
  }

  for (let index = 0; index < bodyBlocks.length; index++) {
    const block = bodyBlocks[index]
    if (block.type === "text") {
      const next = bodyBlocks[index + 1]
      if (next !== undefined && next.type !== "text" && currentMediaBytes > 0 && currentMediaBytes + sizeOf(next) > maxStepAttachments) {
        flush()
      }
      pushText(block.text, nextSep)
      nextSep = "\n"
      continue
    }
    nextSep = "\n"
    const mediaBytes = sizeOf(block)
    if (currentMediaBytes > 0 && currentMediaBytes + mediaBytes > maxStepAttachments) {
      flush()
    }
    current.push(block)
    currentMediaBytes += mediaBytes
  }
  flush()

  if (rawParts.length === 0) rawParts.push([{ type: "text", text: "" }])
  if (rawParts.length === 1) {
    return { parts: [rawParts[0]], totalTextBytes: textBytesOf(rawParts[0]), totalMediaBytes: singleMediaBytes, estimatedMediaTokens }
  }

  const total = rawParts.length
  let totalTextBytes = 0
  const parts: ContentBlock[][] = rawParts.map((blocks, index) => {
    const isLast = index === total - 1
    const framed = withLead(isLast ? finalHeader(total) : stageHeader(index + 1, total), blocks)
    totalTextBytes += textBytesOf(framed)
    return framed
  })
  return { parts, totalTextBytes, totalMediaBytes: singleMediaBytes, estimatedMediaTokens }
}

export interface InputSizeCheck {
  readonly systemPromptBytes: number
  readonly payloadBytes: number
  /** Conservative estimated tokens for any media attachments in the input. */
  readonly mediaTokens?: number
  readonly contextLimit?: number
  readonly hasCatchUp: boolean
}

/**
 * Refuses, before anything is sent, one input that would not fit even in a chat Antigravity has just compacted. The size of
 * the conversation so far does not count: Antigravity compacts it by itself when it has to.
 */
export function checkInputSize({
  systemPromptBytes,
  payloadBytes,
  mediaTokens = 0,
  contextLimit = ANTIGRAVITY_WINDOW,
  hasCatchUp,
}: InputSizeCheck): void {
  const needed = estimateTokens(systemPromptBytes) + estimateTokens(payloadBytes) + mediaTokens
  const usable = contextLimit - Math.min(REPLY_HEADROOM_TOKENS, Math.floor(contextLimit / 4))
  if (needed <= usable) return
  const advice = hasCatchUp
    ? "Compact the conversation on the previous model before switching to Gemini, or start a fresh chat."
    : mediaTokens > 0
      ? "Trim, compress, or send fewer media attachments at once, or put large text in a file."
      : "Put large text in a file and refer to it, or split it into smaller messages."
  throw new Error(
    `This input is too large for Antigravity's context window, even after it compacts the chat: about ${needed.toLocaleString("en-US")} tokens with the standing instructions, and at most about ${usable.toLocaleString("en-US")} fit. ${advice}`,
  )
}
