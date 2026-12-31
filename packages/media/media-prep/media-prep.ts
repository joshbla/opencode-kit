import type { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"
import { Schema } from "effect"
import { runMediaCommand, streamMediaLines } from "@opencode-kit/core/ffmpeg"

export const toolName = "media_prep"
/** 15 MiB on disk becomes exactly Antigravity's 20 MiB base64 attachment cap. */
export const ATTACHMENT_LIMIT_BYTES = 15 * 1024 * 1024
export const MAX_TOKENS = 250_000
export const DEFAULT_BURST_FRAMES = 12
export const MAX_BURST_FRAMES = 30
export const MAX_BURST_SECONDS = 60
/** Antigravity rejects PNGs whose decoded RGBA size exceeds 1024 times the file size; stay below that. */
export const SAFE_PNG_RATIO = 960

const UI = { width: 1920, height: 1080, fps: 2 }
const SPEECH_KBPS = 64
const KEYFRAME_SECONDS = 4
const RETRY_KEYFRAME_SECONDS = 1
const CONCURRENCY = 4
const MAX_CAPTURED_BYTES = 8 * 1024 * 1024
const MAX_STREAMED_BYTES = 512 * 1024 * 1024
const MAX_LINE_CHARS = 64 * 1024
/** Demuxers that read one self-contained file. Playlists and other formats that open further files or URLs are left out. */
const SAFE_FORMATS: readonly string[] = [
  "mov", "mp4", "m4a", "3gp", "3g2", "mj2", "matroska", "webm", "avi", "flv", "mpeg", "mpegts", "asf",
  "wav", "w64", "flac", "mp3", "ogg", "aac", "aiff", "caf",
  "png_pipe", "jpeg_pipe", "webp_pipe", "bmp_pipe", "tiff_pipe", "gif", "image2",
]
// Container headers (FLAC alone reserves 8 KiB of padding) plus sample tables on top of packet bytes.
const SEGMENT_OVERHEAD_BYTES = 12 * 1024
const SEGMENT_FILL = 0.95

export const MODES = ["probe", "ui", "motion", "zoom", "audio-speech", "audio-fidelity", "audio-only"] as const
export const AUDIO_FORMATS = ["m4a", "flac", "wav"] as const
export type Mode = typeof MODES[number]
export type AudioFormat = typeof AUDIO_FORMATS[number]
export type Crop = { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

export type MediaPrepOptions = {
  ffmpeg: string
  ffprobe: string
  outputDir: string
  maxSegmentBytes: number
  maxSegments: number
}
export type VideoStream = { index: number; codec: string; width: number; height: number; fps?: number }
export type AudioStream = { index: number; codec: string; channels: number; sampleRate: number; bitrate?: number; bitsPerSample?: number }
export type MediaInfo = {
  path: string
  kind: "video" | "audio" | "image"
  format: string
  bytes: number
  /** Seconds; absent for still images. */
  duration?: number
  /** Dimensions are as displayed, after any rotation recorded in the file. */
  video?: VideoStream
  audio?: AudioStream
}
export type MediaRequest = {
  readonly path: string
  readonly mode?: Mode
  readonly start?: number
  readonly end?: number
  readonly fps?: number
  readonly slowmo?: number
  readonly burst?: boolean
  readonly maxFrames?: number
  readonly time?: number
  readonly crop?: Crop
  readonly bitrateKbps?: number
  readonly format?: AudioFormat
}
export type TokenEstimate = { low: number; high: number }
export type PreparedOutput = { info: MediaInfo; sourceStart?: number; sourceEnd?: number }
export type PreparedMedia = {
  mode: Mode
  source: MediaInfo
  directory?: string
  outputs: PreparedOutput[]
  tokens: TokenEstimate
  notes: string[]
}

export function mediaPrepOptions(options: Readonly<Record<string, unknown>>): MediaPrepOptions {
  const o = options as Partial<Record<keyof MediaPrepOptions, unknown>>
  for (const key of ["ffmpeg", "ffprobe", "outputDir"] as const) {
    const value = o[key]
    if (typeof value !== "string" || !isAbsolute(value)) throw new Error(`Media prep needs an absolute ${key} path`)
  }
  for (const key of ["maxSegmentBytes", "maxSegments"] as const)
    if (!Number.isSafeInteger(o[key]) || (o[key] as number) <= 0) throw new Error(`Media prep needs a positive whole-number ${key}`)
  const result = o as MediaPrepOptions
  if (result.maxSegmentBytes > ATTACHMENT_LIMIT_BYTES)
    throw new Error(`Media prep maxSegmentBytes must be at most ${ATTACHMENT_LIMIT_BYTES}, the largest file that fits a 20 MiB base64 attachment`)
  return result
}

/** Every ffmpeg and ffprobe input goes through here: local files only, and no format that can open anything else. */
export const inputArgs = (path: string) => ["-protocol_whitelist", "file", "-format_whitelist", SAFE_FORMATS.join(","), "-i", `file:${path}`]

const unsupportedFormat = (path: string) =>
  new Error(`${path} is not a supported single-file media format. Playlists and formats that refer to other files or URLs are refused.`)

const IMAGE_SEQUENCE_PATTERN = /%(\d*d|[*?[{])/

export function assertSafeFormat(path: string, format: string) {
  if (!format.split(",").every(name => SAFE_FORMATS.includes(name))) throw unsupportedFormat(path)
  // The image2 demuxer expands these patterns into a sequence of sibling files.
  if (format === "image2" && IMAGE_SEQUENCE_PATTERN.test(path)) throw new Error(`${path} contains an image sequence pattern; rename the file without the % pattern`)
}

async function regularFileBytes(path: string) {
  // Reject image2 sequence patterns before spawning ffprobe/ffmpeg so the demuxer never opens sibling files or FIFOs.
  if (IMAGE_SEQUENCE_PATTERN.test(path)) throw new Error(`${path} contains an image sequence pattern; rename the file without the % pattern`)
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`${path} is not a regular file`)
  return info.size
}

type Ran = { stdout: string; stderr: string }
/** Settles only once the process has exited, so callers can safely remove its files even after an abort. */
function run(binary: string, args: string[], signal?: AbortSignal, cwd?: string): Promise<Ran> {
  return runMediaCommand(binary, args, { signal, cwd, maxBufferBytes: MAX_CAPTURED_BYTES })
}

/** Passes stdout on line by line without keeping it. Like `run`, settles only once the process has exited. */
export function streamLines(binary: string, args: string[], onLine: (line: string) => void, signal?: AbortSignal): Promise<void> {
  return streamMediaLines(binary, args, onLine, {
    signal,
    maxStreamedBytes: MAX_STREAMED_BYTES,
    maxLineChars: MAX_LINE_CHARS,
  })
}

/** Runs `work` a few items at a time. The first failure aborts the rest, and is rethrown once all of them have stopped. */
export async function mapLimited<T, R>(items: readonly T[], limit: number, signal: AbortSignal | undefined, work: (item: T, index: number, signal: AbortSignal) => Promise<R>): Promise<R[]> {
  const controller = new AbortController()
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  const results = new Array<R>(items.length), failures: unknown[] = []
  let next = 0
  await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && failures.length === 0) {
      const index = next++
      try { results[index] = await work(items[index], index, combined) }
      catch (error) { failures.push(error); controller.abort() }
    }
  }))
  if (failures.length > 0) throw failures[0]
  return results
}

const encode = (ffmpeg: string, args: string[], cwd: string, signal?: AbortSignal) =>
  run(ffmpeg, ["-v", "error", "-nostdin", "-y", ...args], signal, cwd)

type RawStream = {
  index: number
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  channels?: number
  sample_rate?: string
  bit_rate?: string
  bits_per_sample?: number
  bits_per_raw_sample?: string
  disposition?: { attached_pic?: number }
  side_data_list?: { rotation?: number }[]
}
type RawProbe = { streams: RawStream[]; format: { format_name: string; duration?: string } }

function positiveNumber(value: string | number | undefined) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}
function rate(value: string | undefined) {
  if (value === undefined) return undefined
  const [numerator, denominator] = value.split("/").map(Number)
  return positiveNumber(numerator / denominator)
}

export type Packet = { type: string; time?: number; duration: number; bytes: number; key: boolean }
function eachPacket(ffprobe: string, path: string, onPacket: (packet: Packet) => void, signal?: AbortSignal) {
  return streamLines(ffprobe, ["-v", "error", "-show_entries", "packet=codec_type,pts_time,duration_time,size,flags", "-of", "compact=p=0", ...inputArgs(path)], line => {
    if (!line.startsWith("codec_type=")) return
    const fields = new Map(line.trimEnd().split("|").map(field => field.split("=", 2) as [string, string]))
    const time = Number(fields.get("pts_time")), duration = positiveNumber(fields.get("duration_time"))
    onPacket({
      type: String(fields.get("codec_type")),
      time: Number.isFinite(time) ? time : undefined,
      duration: duration === undefined ? 0 : duration,
      bytes: Number(fields.get("size")),
      key: String(fields.get("flags")).startsWith("K"),
    })
  }, signal)
}

/** Browser-recorded WebM files carry no duration, so measure it from the packets. */
async function measuredDuration(ffprobe: string, path: string, signal?: AbortSignal) {
  let first = Infinity, last = -Infinity
  await eachPacket(ffprobe, path, packet => {
    if (packet.time === undefined) return
    first = Math.min(first, packet.time)
    last = Math.max(last, packet.time + packet.duration)
  }, signal)
  return positiveNumber(last - first)
}

export async function probeMedia(ffprobe: string, path: string, signal?: AbortSignal): Promise<MediaInfo> {
  const bytes = await regularFileBytes(path)
  const { stdout } = await run(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", ...inputArgs(path)], signal)
    .catch((error: Error) => { throw error.message.includes("Format not on whitelist") ? unsupportedFormat(path) : error })
  const raw = JSON.parse(stdout) as RawProbe
  assertSafeFormat(path, raw.format.format_name)
  const info: MediaInfo = { path, kind: "audio", format: raw.format.format_name, bytes }

  // Cover art in audio files is reported as a video stream.
  const video = raw.streams.find(s => s.codec_type === "video" && s.disposition?.attached_pic !== 1)
  if (video !== undefined) {
    const width = positiveNumber(video.width), height = positiveNumber(video.height)
    if (width === undefined || height === undefined) throw new Error(`Could not read the video dimensions of ${path}`)
    const rotation = video.side_data_list?.find(data => data.rotation !== undefined)?.rotation
    const sideways = rotation !== undefined && Math.abs(rotation) % 180 === 90
    info.video = {
      index: video.index,
      codec: String(video.codec_name),
      width: sideways ? height : width,
      height: sideways ? width : height,
      fps: rate(video.avg_frame_rate),
    }
    info.kind = info.format.endsWith("_pipe") || info.format === "image2" ? "image" : "video"
  }

  const audio = raw.streams.find(s => s.codec_type === "audio")
  if (audio !== undefined) {
    const channels = positiveNumber(audio.channels), sampleRate = positiveNumber(audio.sample_rate)
    if (channels === undefined || sampleRate === undefined) throw new Error(`Could not read the audio format of ${path}`)
    const rawBits = positiveNumber(audio.bits_per_raw_sample)
    info.audio = {
      index: audio.index,
      codec: String(audio.codec_name),
      channels,
      sampleRate,
      bitrate: positiveNumber(audio.bit_rate),
      bitsPerSample: rawBits === undefined ? positiveNumber(audio.bits_per_sample) : rawBits,
    }
  }
  if (info.video === undefined && info.audio === undefined) throw new Error(`No video or audio stream found in ${path}`)

  if (info.kind !== "image") {
    const declared = positiveNumber(raw.format.duration)
    info.duration = declared === undefined ? await measuredDuration(ffprobe, path, signal) : declared
    if (info.duration === undefined) throw new Error(`Could not read the duration of ${path}`)
  }
  return info
}

/** Gemini 4 tokens at low/medium and at high media resolution. Video is sampled at 1 FPS whatever its own frame rate. */
export function estimateMediaTokens(info: Pick<MediaInfo, "kind" | "duration" | "audio">): TokenEstimate {
  if (info.kind === "image") return { low: 1120, high: 1600 }
  if (info.duration === undefined) throw new Error("A token estimate needs the media duration")
  const perSecond = info.kind === "audio" ? { low: 32, high: 32 }
    : info.audio === undefined ? { low: 70, high: 280 }
    : { low: 101, high: 312 }
  return { low: Math.ceil(info.duration * perSecond.low), high: Math.ceil(info.duration * perSecond.high) }
}

export const isSafePng = (width: number, height: number, bytes: number) => width * height * 4 <= SAFE_PNG_RATIO * bytes

/** Re-encodes a PNG in place, losslessly, when it is compressed tightly enough to trip Antigravity's decompression-bomb guard. */
export async function ensureSafePng(ffmpeg: string, path: string, width: number, height: number, signal?: AbortSignal) {
  const original = await regularFileBytes(path)
  if (isSafePng(width, height, original)) return { bytes: original, reencoded: false }
  const directory = dirname(path), temporary = join(directory, `.${basename(path)}.${randomUUID()}.safe.png`)
  try {
    for (const level of ["1", "0"]) {
      await encode(ffmpeg, ["-f", "png_pipe", ...inputArgs(path), "-frames:v", "1", "-compression_level", level, "-pred", "none", "-update", "1", temporary], directory, signal)
      const bytes = (await stat(temporary)).size
      if (!isSafePng(width, height, bytes)) continue
      await rename(temporary, path)
      return { bytes, reencoded: true }
    }
  } finally { await rm(temporary, { force: true }) }
  throw new Error(`Could not re-encode ${path} below the PNG decompression limit`)
}

const ALLOWED: Readonly<Record<Mode, readonly (keyof MediaRequest)[]>> = {
  probe: [],
  ui: ["start", "end", "fps"],
  motion: ["start", "end", "fps", "slowmo", "burst", "maxFrames"],
  zoom: ["time", "crop"],
  "audio-speech": ["start", "end", "bitrateKbps"],
  "audio-fidelity": ["start", "end", "format"],
  "audio-only": ["start", "end", "format", "bitrateKbps"],
}

function validate(request: MediaRequest, mode: Mode) {
  if (!isAbsolute(request.path)) throw new Error(`Media path must be absolute: ${request.path}`)
  for (const key of Object.keys(request) as (keyof MediaRequest)[]) {
    if (key === "path" || key === "mode" || request[key] === undefined || ALLOWED[mode].includes(key)) continue
    throw new Error(`${key} does not apply to ${mode} mode (it accepts ${ALLOWED[mode].length === 0 ? "only a path" : ALLOWED[mode].join(", ")})`)
  }
  const { start, end, time, fps, slowmo, maxFrames, bitrateKbps, crop, burst, format } = request
  for (const [name, value] of Object.entries({ start, end, time }))
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) throw new Error(`${name} must be zero or more seconds`)
  if (fps !== undefined && !(fps > 0 && fps <= 60)) throw new Error("fps must be above 0 and at most 60")
  if (slowmo !== undefined && !(slowmo >= 0.01 && slowmo < 1)) throw new Error("slowmo must be at least 0.01 and below 1 (0.25 plays four times slower)")
  if (maxFrames !== undefined && !(Number.isInteger(maxFrames) && maxFrames >= 1 && maxFrames <= MAX_BURST_FRAMES))
    throw new Error(`maxFrames must be a whole number from 1 to ${MAX_BURST_FRAMES}`)
  if (bitrateKbps !== undefined && !(Number.isInteger(bitrateKbps) && bitrateKbps >= 16 && bitrateKbps <= 320))
    throw new Error("bitrateKbps must be a whole number from 16 to 320")
  if (crop !== undefined && !(Object.values(crop).every(Number.isInteger) && crop.x >= 0 && crop.y >= 0 && crop.width > 0 && crop.height > 0))
    throw new Error("crop needs whole-number pixels: x and y of zero or more, width and height above zero")
  if (mode === "motion") {
    if (burst === true && slowmo !== undefined) throw new Error("motion mode takes either burst or slowmo, not both")
    if (burst !== true && maxFrames !== undefined) throw new Error("maxFrames applies only with burst: true")
    if (burst !== true && slowmo === undefined && fps === undefined) throw new Error("motion mode needs slowmo (such as 0.25), burst: true or an explicit fps")
  }
  if (mode === "audio-fidelity" && format === "m4a") throw new Error("audio-fidelity is lossless: format must be flac or wav")
  if (bitrateKbps !== undefined && format !== undefined && format !== "m4a") throw new Error("bitrateKbps applies only to m4a output")
}

type Window = { start: number; end: number; duration: number }
function trimWindow(source: MediaInfo, request: MediaRequest): Window {
  if (source.duration === undefined) throw new Error("Still images support only probe and zoom modes")
  const start = request.start === undefined ? 0 : request.start
  if (start >= source.duration) throw new Error(`start ${start} is past the end of the media (${source.duration.toFixed(3)} s)`)
  if (request.end !== undefined && request.end <= start) throw new Error("end must be after start")
  const end = request.end === undefined ? source.duration : Math.min(request.end, source.duration)
  return { start, end, duration: end - start }
}

const decimal = (value: number) => value.toFixed(6)
const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2)
function fitUi(width: number, height: number) {
  const scale = Math.min(1, UI.width / width, UI.height / height)
  return { width: even(Math.round(width * scale)), height: even(Math.round(height * scale)) }
}

const ADVICE = "Trim with start/end, or use audio-only for the soundtrack or zoom for single frames."
/** Checks the high-detail estimate, because the reader's media resolution is not known here. */
export function guardTokens(info: Pick<MediaInfo, "kind" | "duration" | "audio">) {
  const { high } = estimateMediaTokens(info)
  if (high > MAX_TOKENS)
    throw new Error(`The result could use up to ${high.toLocaleString("en-US")} tokens, over the ${MAX_TOKENS.toLocaleString("en-US")}-token limit for one preparation. ${ADVICE}`)
}

const seek = (window: Window) => window.start === 0 ? [] : ["-ss", decimal(window.start)]
/**
 * Seeks to the keyframe before the start instead of discarding frames up to it. Screen recordings often hold one frame
 * for seconds, and the frame visible at the start would otherwise be lost. Filters must then treat time 0 as the start.
 */
const seekHeld = (seconds: number) => seconds === 0 ? [] : ["-noaccurate_seek", "-ss", decimal(seconds)]

type Job = { source: MediaInfo; request: MediaRequest; options: MediaPrepOptions; directory: string; signal?: AbortSignal }

/**
 * `args` encodes the whole result. `denser` is the same video with more frequent keyframes, for when one keyframe interval
 * exceeds a segment. `recut` is set for lossless audio, whose parts are re-encoded: ffmpeg's segment muxer cuts only between
 * packets and leaves the full length in FLAC headers.
 */
type Encoding = { name: string; extension: string; args: string[]; window: Window; speed: number; denser?: string[]; recut?: string[] }

async function deliver(job: Job, encoding: Encoding): Promise<PreparedOutput[]> {
  const { options, directory, signal } = job
  const { window, speed, extension } = encoding
  const total = options.maxSegmentBytes * options.maxSegments
  const whole = `${encoding.name}.${extension}`, path = join(directory, whole)
  const tooMany = (needed: string) => new Error(`The result needs ${needed} of ${options.maxSegmentBytes} bytes, over the limit of ${options.maxSegments}. ${ADVICE}`)
  const encodeWhole = async (args: string[]) => {
    // -fs stops just past the limit, so an oversized result is caught without filling the disk.
    await encode(options.ffmpeg, [...args, "-t", decimal(window.duration / speed), "-fs", String(total), whole], directory, signal)
    const size = (await stat(path)).size
    if (size >= total) throw tooMany(`more than ${options.maxSegments} segments`)
    return size
  }
  if (await encodeWhole(encoding.args) <= options.maxSegmentBytes)
    return [{ info: await probeMedia(options.ffprobe, path, signal), sourceStart: window.start, sourceEnd: window.end }]

  const lead = extension === "mp4" ? "video" : "audio"
  let cuts: number[]
  try { cuts = await planCuts(options, path, lead, signal) }
  catch (error) {
    if (!(error instanceof OversizedInterval) || encoding.denser === undefined) throw error
    await encodeWhole(encoding.denser)
    cuts = await planCuts(options, path, lead, signal)
  }
  if (cuts.length + 1 > options.maxSegments) throw tooMany(`${cuts.length + 1} segments`)
  if (encoding.recut === undefined) {
    const format = extension === "m4a" ? "ipod" : "mp4"
    // Cut a millisecond early so rounding never pushes a cut to the next keyframe.
    await encode(options.ffmpeg, [...inputArgs(path), "-map", "0", "-c", "copy", "-f", "segment", "-segment_format", format, "-segment_format_options", "movflags=+faststart",
      "-segment_times", cuts.map(cut => decimal(cut - 0.001)).join(","), "-segment_start_number", "1", "-reset_timestamps", "1", `part-%02d.${extension}`], directory, signal)
  } else {
    const prepared = await probeMedia(options.ffprobe, path, signal)
    if (prepared.audio === undefined) throw new Error("The prepared audio has no audio stream")
    const { sampleRate } = prepared.audio
    const samples = cuts.map(cut => Math.round(cut * sampleRate))
    for (let index = 0; index <= samples.length; index++) {
      const first = index === 0 ? 0 : samples[index - 1]
      const length = index === samples.length ? [] : ["-af", `atrim=end_sample=${samples[index] - first}`]
      await encode(options.ffmpeg, [...first === 0 ? [] : ["-ss", decimal(first / sampleRate)], ...inputArgs(path), ...length, ...encoding.recut, `part-${String(index + 1).padStart(2, "0")}.${extension}`], directory, signal)
    }
  }
  await rm(path)

  const parts = (await readdir(directory)).filter(name => /^part-\d+\./.test(name)).sort()
  if (parts.length !== cuts.length + 1) throw new Error(`Expected ${cuts.length + 1} segments but ffmpeg wrote ${parts.length}`)
  const infos = await mapLimited(parts, CONCURRENCY, signal, (part, _, stop) => probeMedia(options.ffprobe, join(directory, part), stop))
  const oversized = infos.find(info => info.bytes > options.maxSegmentBytes)
  if (oversized !== undefined) throw new Error(`Segment ${basename(oversized.path)} is ${oversized.bytes} bytes, over the ${options.maxSegmentBytes}-byte limit. ${ADVICE}`)
  const bounds = [0, ...cuts, window.duration / speed].map(at => Math.min(window.end, window.start + at * speed))
  return infos.map((info, index) => ({ info, sourceStart: bounds[index], sourceEnd: bounds[index + 1] }))
}

export class OversizedInterval extends Error {}

/** Packs whole keyframe intervals into as few segments as fit, keeping only the times at which to cut. */
export function cutPlanner(maxSegmentBytes: number, lead: "video" | "audio") {
  const budget = maxSegmentBytes * SEGMENT_FILL - SEGMENT_OVERHEAD_BYTES
  const cuts: number[] = []
  let used = 0, interval: { time: number; bytes: number } | undefined
  const close = () => {
    if (interval === undefined) return
    if (used > 0 && used + interval.bytes > budget) { cuts.push(interval.time); used = 0 }
    used += interval.bytes
  }
  return {
    add(packet: Packet) {
      if (interval === undefined || (packet.type === lead && packet.key && packet.time !== undefined)) {
        close()
        interval = { time: packet.time === undefined ? 0 : packet.time, bytes: 0 }
      }
      interval.bytes += packet.bytes + 24
      if (interval.bytes > budget)
        throw new OversizedInterval(`The stretch starting ${interval.time.toFixed(1)} s into the result is too large for one ${maxSegmentBytes}-byte segment. ${ADVICE}`)
    },
    finish() { close(); return cuts },
  }
}
async function planCuts(options: MediaPrepOptions, path: string, lead: "video" | "audio", signal?: AbortSignal) {
  const planner = cutPlanner(options.maxSegmentBytes, lead)
  await eachPacket(options.ffprobe, path, planner.add, signal)
  return planner.finish()
}

function requireVideo(source: MediaInfo) {
  if (source.video === undefined) throw new Error(`${source.path} has no video stream`)
  return source.video
}

async function prepareVideo(job: Job, mode: "ui" | "motion") {
  const { source, request } = job
  const video = requireVideo(source), window = trimWindow(source, request)
  const speed = request.slowmo === undefined ? 1 : request.slowmo
  const audio = speed === 1 ? source.audio : undefined
  guardTokens({ kind: "video", duration: window.duration / speed, audio })
  // A slowed clip without an explicit rate keeps at least 10 FPS, because variable-rate recordings report a misleadingly low average.
  const slowFps = Math.min(60, Math.max(10, video.fps === undefined ? 30 : video.fps))
  const fps = request.fps !== undefined ? request.fps : mode === "ui" ? UI.fps : slowFps
  const size = fitUi(video.width, video.height)
  // round=up shows, at each output instant, the frame that was on screen at that instant.
  const filters = [...speed === 1 ? [] : [`setpts=PTS/${speed}`], `fps=${fps}:start_time=0:round=up`, `scale=${size.width}:${size.height}:flags=lanczos`, "setsar=1"]
  const args = (keyframeSeconds: number) => [...seekHeld(window.start), ...inputArgs(source.path), "-map", `0:${video.index}`, "-vf", filters.join(","),
    "-c:v", "libx264", "-crf", "26", "-pix_fmt", "yuv420p", "-force_key_frames", `expr:gte(t,n_forced*${keyframeSeconds})`,
    ...audio === undefined ? ["-an"] : ["-map", `0:${audio.index}`, "-af", "atrim=start=0,aresample=async=1:first_pts=0", "-ac", "1", "-c:a", "aac", "-b:a", `${SPEECH_KBPS}k`],
    "-movflags", "+faststart"]
  return deliver(job, {
    name: mode === "ui" ? "overview" : "motion",
    extension: "mp4",
    window,
    speed,
    args: args(KEYFRAME_SECONDS),
    denser: args(RETRY_KEYFRAME_SECONDS),
  })
}

async function prepareAudio(job: Job, format: AudioFormat) {
  const { source, request } = job
  const audio = source.audio
  if (audio === undefined) throw new Error(`${source.path} has no audio stream`)
  const window = trimWindow(source, request)
  guardTokens({ kind: "audio", duration: window.duration })
  const args = [...seek(window), ...inputArgs(source.path), "-map", `0:${audio.index}`, "-vn"]
  if (format === "m4a") {
    const kbps = request.bitrateKbps === undefined ? SPEECH_KBPS : request.bitrateKbps
    return deliver(job, { name: "audio", extension: "m4a", window, speed: 1, args: [...args, "-ac", "1", "-c:a", "aac", "-b:a", `${kbps}k`, "-movflags", "+faststart"] })
  }
  // Compressed sources report no bit depth and decode to floating point; 16 bits hold them without the size of 24.
  const deep = audio.bitsPerSample !== undefined && audio.bitsPerSample > 16
  const codec = format === "flac" ? ["-c:a", "flac", "-sample_fmt", deep ? "s32" : "s16"] : ["-c:a", deep ? "pcm_s24le" : "pcm_s16le"]
  return deliver(job, { name: "audio", extension: format, window, speed: 1, args: [...args, ...codec], recut: codec })
}

async function finishPng(job: Job, name: string, width: number, height: number, time?: number, end?: number) {
  const { options, directory, signal } = job, path = join(directory, name)
  const { bytes, reencoded } = await ensureSafePng(options.ffmpeg, path, width, height, signal)
  if (bytes > options.maxSegmentBytes)
    throw new Error(`The lossless ${width}x${height} PNG is ${bytes} bytes, over the ${options.maxSegmentBytes}-byte limit. Use zoom mode with a crop around the detail that matters.`)
  const info: MediaInfo = { path, kind: "image", format: "png_pipe", bytes, video: { index: 0, codec: "png", width, height } }
  return { reencoded, output: { info, sourceStart: time, sourceEnd: end } satisfies PreparedOutput }
}
const reencodedNote = (count: number) => count === 0 ? []
  : [`${count} PNG${count === 1 ? " was" : "s were"} re-encoded with lighter compression (still lossless) to pass Antigravity's decompression guard.`]

async function prepareZoom(job: Job) {
  const { source, request, options, directory, signal } = job
  const video = requireVideo(source), { crop, time } = request
  if (source.duration === undefined && time !== undefined) throw new Error("time does not apply to a still image")
  if (source.duration !== undefined && time === undefined) throw new Error("zoom mode needs time, in seconds")
  if (source.duration !== undefined && time !== undefined && time >= source.duration)
    throw new Error(`time ${time} is past the end of the media (${source.duration.toFixed(3)} s)`)
  if (crop !== undefined && (crop.x + crop.width > video.width || crop.y + crop.height > video.height))
    throw new Error(`crop ${crop.width}x${crop.height} at ${crop.x},${crop.y} is outside the ${video.width}x${video.height} source`)
  const size = crop === undefined ? video : crop
  const filters = [
    // A 1 ms grid starting at the requested time picks the frame then on screen, even one held for seconds.
    ...time === undefined ? [] : ["fps=1000:start_time=0:round=near"],
    "format=rgb24",
    ...crop === undefined ? [] : [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`],
  ]
  await encode(options.ffmpeg, [...time === undefined ? [] : seekHeld(time), ...inputArgs(source.path), "-map", `0:${video.index}`, "-vf", filters.join(","),
    "-frames:v", "1", "-update", "1", "zoom.png"], directory, signal)
  const { output, reencoded } = await finishPng(job, "zoom.png", size.width, size.height, time)
  return { outputs: [output], notes: reencodedNote(reencoded ? 1 : 0) }
}

async function prepareBurst(job: Job) {
  const { source, request, options, directory, signal } = job
  const video = requireVideo(source), window = trimWindow(source, request)
  if (window.duration > MAX_BURST_SECONDS) throw new Error(`burst covers at most ${MAX_BURST_SECONDS} seconds; trim to the moment that matters with start and end`)
  const limit = request.maxFrames === undefined ? DEFAULT_BURST_FRAMES : request.maxFrames
  const input = [...seekHeld(window.start), ...inputArgs(source.path), "-map", `0:${video.index}`]
  const resample = request.fps === undefined ? [] : [`fps=${request.fps}:start_time=0:round=up`]

  // First pass lists frame times without writing anything, so the second can select exact frames. The trim filter ends it
  // at an absolute time; -t would count from the first decoded frame, which can precede the window.
  const listing = await run(options.ffmpeg, ["-v", "info", "-hide_banner", "-nostats", "-nostdin", ...input,
    "-vf", [...resample, `trim=end=${decimal(window.duration)}`, "showinfo=checksum=0"].join(","), "-fps_mode", "passthrough", "-f", "null", "-"], signal)
  const listed = [...listing.stderr.matchAll(/\bn:\s*(\d+)\s+pts:\s*\S+\s+pts_time:\s*(-?[\d.e+-]+)/g)].map(match => ({ n: Number(match[1]), time: Number(match[2]) }))
  const held = listed.filter(frame => frame.time <= 0.0005).at(-1)
  const frames = [...held === undefined ? [] : [{ n: held.n, time: 0 }], ...listed.filter(frame => frame.time > 0.0005 && frame.time < window.duration - 0.0005)]
  if (frames.length === 0) throw new Error("No frames found in that window")

  const count = Math.min(limit, frames.length)
  // With an explicit rate the caller asked for that spacing, so keep consecutive frames; otherwise spread over the window.
  const chosen = Array.from({ length: count }, (_, index) =>
    frames[request.fps !== undefined || count === 1 ? index : Math.round(index * (frames.length - 1) / (count - 1))])
  await encode(options.ffmpeg, [...input, "-vf", [...resample, `select='${chosen.map(frame => `eq(n,${frame.n})`).join("+")}'`, "format=rgb24"].join(","),
    "-fps_mode", "passthrough", "-frames:v", String(count), "-start_number", "1", "frame-%02d.png"], directory, signal)

  const finished = await mapLimited(chosen, CONCURRENCY, signal, (frame, index, stop) =>
    finishPng({ ...job, signal: stop }, `frame-${String(index + 1).padStart(2, "0")}.png`, video.width, video.height, window.start + frame.time))
  const notes = reencodedNote(finished.filter(item => item.reencoded).length)
  if (count < frames.length)
    notes.push(request.fps === undefined
      ? `The window has ${frames.length} frames; ${count} evenly spread ones were extracted. Narrow start/end to see every frame.`
      : `Only the first ${count} of ${frames.length} frames at ${request.fps} FPS were extracted (maxFrames). Narrow start/end to cover the rest.`)
  return { outputs: finished.map(item => item.output), notes }
}

function sumTokens(infos: MediaInfo[]): TokenEstimate {
  return infos.map(estimateMediaTokens).reduce((a, b) => ({ low: a.low + b.low, high: a.high + b.high }), { low: 0, high: 0 })
}

export function probeNote({ kind, bytes, video }: MediaInfo, maxSegmentBytes: number) {
  if (bytes > maxSegmentBytes) return `Exceeds the ${maxSegmentBytes}-byte attachment limit; prepare it with another mode first.`
  if (kind === "image" && video?.codec === "png" && !isSafePng(video.width, video.height, bytes))
    return "Fits by size, but this PNG is compressed so tightly that it would trip Antigravity's decompression-bomb limit. Run zoom mode on it to re-encode it losslessly, then attach the result."
  return `Already fits one attachment (limit ${maxSegmentBytes} bytes); no preparation is needed.`
}

export async function prepareMedia(request: MediaRequest, options: MediaPrepOptions, signal?: AbortSignal): Promise<PreparedMedia> {
  const mode = request.mode === undefined ? "ui" : request.mode
  validate(request, mode)
  const source = await probeMedia(options.ffprobe, request.path, signal)
  if (mode === "probe") {
    return { mode, source, outputs: [], tokens: estimateMediaTokens(source), notes: [probeNote(source, options.maxSegmentBytes)] }
  }

  await mkdir(options.outputDir, { recursive: true })
  const directory = await mkdtemp(join(options.outputDir, `${mode}-`))
  const job: Job = { source, request, options, directory, signal }
  try {
    const { outputs, notes } = await produce(job, mode)
    if (outputs.length > 1 && outputs[0].info.kind !== "image")
      notes.push("Split to fit the attachment limit. Read the parts in order; each part's own clock restarts at 0.")
    if (request.slowmo !== undefined) notes.push(`Slowed to ${request.slowmo}x without sound: source time = start + clip time x ${request.slowmo}.`)
    return { mode, source, directory, outputs, tokens: sumTokens(outputs.map(output => output.info)), notes }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

async function produce(job: Job, mode: Exclude<Mode, "probe">): Promise<{ outputs: PreparedOutput[]; notes: string[] }> {
  const { format } = job.request
  switch (mode) {
    case "ui": return { outputs: await prepareVideo(job, mode), notes: [] }
    case "motion": return job.request.burst === true ? prepareBurst(job) : { outputs: await prepareVideo(job, mode), notes: [] }
    case "zoom": return prepareZoom(job)
    case "audio-speech": return { outputs: await prepareAudio(job, "m4a"), notes: [] }
    case "audio-fidelity": return { outputs: await prepareAudio(job, format === undefined ? "flac" : format), notes: [] }
    case "audio-only": return { outputs: await prepareAudio(job, format === undefined ? "m4a" : format), notes: [] }
  }
}

function describe(info: MediaInfo) {
  const { video, audio } = info
  return [
    ...video === undefined ? [] : [`${video.width}x${video.height} ${video.codec}${video.fps === undefined || info.kind === "image" ? "" : ` ${Number(video.fps.toFixed(2))} FPS`}`],
    ...info.duration === undefined ? [] : [`${info.duration.toFixed(2)} s`],
    ...audio === undefined ? info.kind === "video" ? ["no audio"] : [] : [`${audio.codec} ${audio.channels} ch ${audio.sampleRate} Hz${audio.bitrate === undefined ? "" : ` ${Math.round(audio.bitrate / 1000)} kbps`}`],
    `${info.bytes.toLocaleString("en-US")} bytes`,
  ].join(", ")
}
const tokenText = ({ low, high }: TokenEstimate) => low === high ? `about ${low.toLocaleString("en-US")}` : `about ${low.toLocaleString("en-US")} (up to ${high.toLocaleString("en-US")} at high detail)`

export function report(result: PreparedMedia) {
  const outputs = result.outputs.map(({ info, sourceStart, sourceEnd }) => {
    const at = sourceStart === undefined ? "" : ` [source ${sourceStart.toFixed(3)}${sourceEnd === undefined ? "" : `-${sourceEnd.toFixed(3)}`} s]`
    return `${info.path}\n  ${describe(info)}${at}`
  })
  return [
    `Source: ${result.source.path}\n  ${describe(result.source)}`,
    ...outputs.length === 0 ? [] : [`Prepared (${result.mode}), ready for the read tool:\n${outputs.join("\n")}`],
    `Estimated Gemini tokens: ${tokenText(result.tokens)}`,
    ...result.notes,
  ].join("\n\n")
}

export function description(o: MediaPrepOptions) {
  return "Prepare a local video, audio file or image with ffmpeg so it can be attached with the read tool. Runs locally and costs nothing. " +
    `Returns absolute output paths; each file is at most ${o.maxSegmentBytes.toLocaleString("en-US")} bytes, and longer results are split into up to ${o.maxSegments} timestamped parts. ` +
    "Gemini samples video at about 1 frame per second, so pick the mode by what matters:\n" +
    "- probe: report format, size, whether it already fits, and estimated tokens.\n" +
    "- ui (default): compact overview, at most 1080p, 2 FPS, mono sound. Options: start, end, fps.\n" +
    "- motion: fast animation or gameplay. Give slowmo (0.25 shows four times as many moments, no sound), burst: true (lossless PNG frames; maxFrames), or fps. Trim with start and end.\n" +
    "- zoom: one lossless full-resolution PNG at time, optionally cropped. Use for small text; crop tightly on 4K.\n" +
    "- audio-speech: small mono m4a (bitrateKbps, default 64).\n" +
    "- audio-fidelity: lossless flac (or format wav) for music and sound design.\n" +
    "- audio-only: just the soundtrack of a video, m4a by default or flac/wav.\n" +
    "Audio modes accept start and end. Times are in seconds."
}

export function createMediaPrepPlugin(): Plugin.Plugin {
  return {
    id: "local.media-prep",
    async setup(ctx) {
      const options = mediaPrepOptions(ctx.options)
      const optional = (text: string) => Schema.optional(Schema.Number.annotate({ description: text }))
      await ctx.tool.transform(tools => {
        tools.add({
          name: toolName,
          description: description(options),
          input: Schema.Struct({
            path: Schema.String.annotate({ description: "Absolute path of the source file" }),
            mode: Schema.optional(Schema.Literals(MODES).annotate({ description: "Preparation mode (default ui)" })),
            start: optional("Trim start, in seconds"),
            end: optional("Trim end, in seconds"),
            fps: optional("ui and motion: output frames per second, up to 60"),
            slowmo: optional("motion: playback speed below 1, such as 0.25"),
            burst: Schema.optional(Schema.Boolean.annotate({ description: "motion: extract PNG frames instead of a video" })),
            maxFrames: optional(`motion burst: most frames to extract (default ${DEFAULT_BURST_FRAMES}, at most ${MAX_BURST_FRAMES})`),
            time: optional("zoom: moment to extract, in seconds (omit for a still image)"),
            crop: Schema.optional(Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number })
              .annotate({ description: "zoom: region in source pixels" })),
            bitrateKbps: optional("m4a audio bitrate (default 64)"),
            format: Schema.optional(Schema.Literals(AUDIO_FORMATS).annotate({ description: "audio-fidelity: flac or wav; audio-only: m4a, flac or wav" })),
          }),
          options: { codemode: false },
          async execute(input, context) {
            return { content: report(await prepareMedia(input, options, context.signal)) }
          },
        })
      })
    },
  }
}
