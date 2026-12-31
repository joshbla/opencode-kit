import type { Plugin } from "@opencode/plugin"
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { basename, isAbsolute, join } from "node:path"
import { Schema } from "effect"
import { mediaExitError, spawnMediaProcess } from "@opencode-kit/core/ffmpeg"
import {
  ATTACHMENT_LIMIT_BYTES, ensureSafePng, estimateMediaTokens, inputArgs, mapLimited, MAX_BURST_FRAMES, probeMedia,
  type Crop, type MediaInfo, type TokenEstimate, type VideoStream,
} from "../media-prep/media-prep.ts"

export const toolName = "visual_diff"
export const MODES = ["scan", "burst"] as const
export const MAX_FRAMES = MAX_BURST_FRAMES
export const DEFAULT_MAX_FLASH_MS = 500
export const MAX_BURST_SECONDS = 10
/** Most events listed in one report; flashes are kept first. */
export const MAX_REPORTED_EVENTS = 60

const MAX_IGNORE_REGIONS = 32
const ANALYSIS = { long: 640, short: 360 }
const TILES_ACROSS = 32
/** `threshold` is the per-channel difference (0-255) that counts as changed; `minPixels` is how many changed analysis pixels must sit together. */
const SENSITIVITY = { normal: { threshold: 24, minPixels: 48 }, strict: { threshold: 10, minPixels: 12 } }
/** A change is over once the picture has stayed the same this long. */
const SETTLE_MS = 150
/** A longer animated divergence must stay reverted this long, so scrolling past similar content is not a flash. */
const CONFIRM_MS = 100
const MOTION_MS = 250
const MOTION_STEPS = 4
/** A flash has reverted when at most this share of its peak difference is left. */
const REVERT_SHARE = 0.35
/** Recent activity per tile rises by this share of each change and fades over this time. */
const ACTIVITY_RISE = 0.4
const ACTIVITY_FADE_MS = 400
/** In a tile that was already changing, something new must exceed recent activity this many times and cover this share of the tile. */
const NOVEL_FACTOR = 2
const NOVEL_SHARE = 0.5
/** Recent activity below this many pixels counts as quiet. */
const QUIET_PIXELS = 4
const MAX_CANDIDATES = 8
const CONCURRENCY = 3
/** Frames closer than this are extracted by one ffmpeg run. */
const CLUSTER_SECONDS = 1
const TIME_TOLERANCE = 0.0005
const LOCALIZED_SHARE = 0.35
const CROP = { padding: 0.25, minPadding: 48, minWidth: 320, minHeight: 200 }
const MAX_LINE_CHARS = 64 * 1024

export type VisualDiffOptions = { ffmpeg: string; ffprobe: string; outputDir: string; maxFrames: number }
export type VisualDiffRequest = {
  readonly path: string
  readonly mode?: typeof MODES[number]
  readonly start?: number
  readonly end?: number
  readonly maxFrames?: number
  readonly maxFlashMs?: number
  readonly ignoreRegions?: readonly Crop[]
  readonly strict?: boolean
  readonly cropLocalized?: boolean
}
type Size = { width: number; height: number }
export type FrameRef = { frame: number; time: number }
export type EventKind = "static" | "flash" | "transition" | "motion"
export type VisualEvent = {
  id: number
  kind: EventKind
  /** Seconds. `end` is when the change finished: for a flash, the frame that shows the earlier picture again. */
  start: number
  end: number
  startFrame: number
  endFrame: number
  durationMs: number
  frameCount: number
  before?: FrameRef
  peak?: FrameRef
  /** The midpoint of motion, or the short-lived state a transition passed through. */
  middle?: FrameRef
  after?: FrameRef
  changedPercent: number
  peakTilePercent: number
  /** Source pixels. */
  bbox?: Crop
  /** Flash only: how much still differs from the picture before it. */
  residualPercent?: number
}
export type EmittedImage = {
  path: string; kind: "frame" | "crop"; frame: number; time: number; roles: string[]
  width: number; height: number; bytes: number; region?: Crop
}
export type VisualDiffResult = {
  mode: typeof MODES[number]
  source: MediaInfo
  window: { start: number; end: number }
  scannedFrames: number
  nativeFps?: number
  elapsedMs: number
  events: VisualEvent[]
  images: EmittedImage[]
  tokens: TokenEstimate
  directory: string
  notes: string[]
}

const isFrameBudget = (value: unknown) => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_FRAMES

export function visualDiffOptions(options: Readonly<Record<string, unknown>>): VisualDiffOptions {
  for (const key of ["ffmpeg", "ffprobe", "outputDir"]) {
    const value = options[key]
    if (typeof value !== "string" || !isAbsolute(value)) throw new Error(`Visual diff needs an absolute ${key} path`)
  }
  if (!isFrameBudget(options.maxFrames)) throw new Error(`Visual diff needs a whole-number maxFrames from 1 to ${MAX_FRAMES}`)
  return options as VisualDiffOptions
}

/** Fits 640x360, or 360x640 for portrait video, without upscaling. */
export function analysisSize(width: number, height: number): Size {
  const scale = Math.min(1, ANALYSIS.long / Math.max(width, height), ANALYSIS.short / Math.min(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

type Measure = { changedPercent: number; peakTilePercent: number; bbox?: Crop }
/** `strength` adds up how large the differences are, to find the height of a fade. */
type Diff = { total: number; counts: Int32Array; strength: Float64Array; minX: Int32Array; minY: Int32Array; maxX: Int32Array; maxY: Int32Array }

/** Compares RGB24 analysis frames tile by tile. */
export function createComparer(native: Size, size: Size, ignoreRegions: readonly Crop[], sensitivity: { threshold: number; minPixels: number }) {
  const { width, height } = size, { threshold, minPixels } = sensitivity
  const tile = Math.max(4, Math.ceil(Math.max(width, height) / TILES_ACROSS))
  const columns = Math.ceil(width / tile), rows = Math.ceil(height / tile), tiles = columns * rows
  const ignored = new Uint8Array(width * height)
  for (const region of ignoreRegions) {
    // One extra pixel covers colour that scaling blends across the edge.
    const left = Math.max(0, Math.floor(region.x * width / native.width) - 1), right = Math.min(width, Math.ceil((region.x + region.width) * width / native.width) + 1)
    const top = Math.max(0, Math.floor(region.y * height / native.height) - 1), bottom = Math.min(height, Math.ceil((region.y + region.height) * height / native.height) + 1)
    for (let y = top; y < bottom; y++) ignored.fill(1, y * width + left, y * width + right)
  }
  const visible = new Int32Array(tiles)
  let visibleTotal = 0
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (ignored[y * width + x] === 1) continue
    visible[Math.floor(y / tile) * columns + Math.floor(x / tile)]++
    visibleTotal++
  }
  if (visibleTotal === 0) throw new Error("ignoreRegions cover the whole picture")

  const included = (counts: Int32Array, index: number, mask?: Uint8Array) => mask === undefined || mask[index] === 1 ? counts[index] : 0
  /** Calls back for each 2x2 block of tiles holding enough change. Blocks overlap, so the grid's position does not matter. */
  function clusters(counts: Int32Array, mask: Uint8Array | undefined, found: (tiles: number[]) => boolean) {
    for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
      const block = [row * columns + column]
      if (column + 1 < columns) block.push(block[0] + 1)
      if (row + 1 < rows) block.push(...block.map(index => index + columns))
      let sum = 0
      for (const index of block) sum += included(counts, index, mask)
      if (sum >= minPixels && found(block)) return true
    }
    return false
  }

  return {
    tiles,
    visible,
    createDiff: (): Diff => ({
      total: 0, counts: new Int32Array(tiles), strength: new Float64Array(tiles), minX: new Int32Array(tiles), minY: new Int32Array(tiles), maxX: new Int32Array(tiles), maxY: new Int32Array(tiles),
    }),
    compare(a: Buffer, b: Buffer, out: Diff) {
      out.total = 0
      out.counts.fill(0)
      out.strength.fill(0)
      if (a.equals(b)) return
      out.minX.fill(width); out.minY.fill(height); out.maxX.fill(-1); out.maxY.fill(-1)
      for (let y = 0, pixel = 0, at = 0; y < height; y++) {
        const tileRow = Math.floor(y / tile) * columns
        for (let x = 0; x < width; x++, pixel++, at += 3) {
          const red = a[at] - b[at], green = a[at + 1] - b[at + 1], blue = a[at + 2] - b[at + 2]
          if (red <= threshold && red >= -threshold && green <= threshold && green >= -threshold && blue <= threshold && blue >= -threshold) continue
          if (ignored[pixel] === 1) continue
          const index = tileRow + Math.floor(x / tile)
          out.total++
          out.counts[index]++
          out.strength[index] += Math.max(Math.abs(red), Math.abs(green), Math.abs(blue))
          if (x < out.minX[index]) out.minX[index] = x
          if (x > out.maxX[index]) out.maxX[index] = x
          if (y < out.minY[index]) out.minY[index] = y
          if (y > out.maxY[index]) out.maxY[index] = y
        }
      }
    },
    significant: (counts: Int32Array, mask?: Uint8Array) => clusters(counts, mask, () => true),
    sum(counts: Int32Array | Float64Array, mask: Uint8Array) {
      let sum = 0
      for (let index = 0; index < tiles; index++) if (mask[index] === 1) sum += counts[index]
      return sum
    },
    /** The highest value among each tile and its neighbours. */
    dilate(values: Float64Array) {
      const result = new Float64Array(tiles)
      for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
        let highest = 0
        for (let r = Math.max(0, row - 1); r <= Math.min(rows - 1, row + 1); r++)
          for (let c = Math.max(0, column - 1); c <= Math.min(columns - 1, column + 1); c++) highest = Math.max(highest, values[r * columns + c])
        result[row * columns + column] = highest
      }
      return result
    },
    measure(diff: Diff, mask?: Uint8Array): Measure {
      let total = 0, share = 0
      for (let index = 0; index < tiles; index++) {
        const count = included(diff.counts, index, mask)
        if (count === 0) continue
        total += count
        share = Math.max(share, count / visible[index])
      }
      let left = width, top = height, right = -1, bottom = -1
      clusters(diff.counts, mask, block => {
        for (const index of block) {
          if (included(diff.counts, index, mask) === 0) continue
          left = Math.min(left, diff.minX[index]); top = Math.min(top, diff.minY[index])
          right = Math.max(right, diff.maxX[index]); bottom = Math.max(bottom, diff.maxY[index])
        }
        return false
      })
      const result: Measure = { changedPercent: total / visibleTotal * 100, peakTilePercent: share * 100 }
      if (right >= 0) {
        const x = Math.floor(left * native.width / width), y = Math.floor(top * native.height / height)
        result.bbox = {
          x, y,
          width: Math.min(native.width, Math.ceil((right + 1) * native.width / width)) - x,
          height: Math.min(native.height, Math.ceil((bottom + 1) * native.height / height)) - y,
        }
      }
      return result
    },
  }
}

function union(a: Crop | undefined, b: Crop | undefined): Crop | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y)
  return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y }
}

/** A stretch of change since the last settled picture. */
type Span = { start: number; last: number; steps: number; pivot: Buffer; largest: Measure; bbox?: Crop }
type Progress = { peakSum: number; steps: number }
/** A sudden change that becomes a flash if the picture returns to `pivot` in time. The remaining fields restore the state from before it. */
type Candidate = {
  id: number
  start: number
  pivot: Buffer
  mask: Uint8Array
  progress: Progress
  largest: { strength: number; frame: number; measure: Measure }
  reverted?: { frame: number; residual: number }
  span?: Span
  activity: Float64Array
  /** Progress of the earlier candidates by id. Holding the candidates themselves would keep every past frame in memory. */
  older: Map<number, Progress>
}
type Change = {
  kind: Exclude<EventKind, "static">; start: number; end: number; steps: number; measure: Measure
  peak?: number; residual?: number
}

export type DetectorInput = { native: Size; size: Size; ignoreRegions: readonly Crop[]; strict: boolean; maxFlashMs: number }

/**
 * Classifies frames as they arrive, keeping only a few reference frames. `anchor` is the last picture that differed noticeably,
 * so slow drift adds up instead of slipping under the threshold one frame at a time.
 */
export function createDetector({ native, size, ignoreRegions, strict, maxFlashMs }: DetectorInput) {
  const comparer = createComparer(native, size, ignoreRegions, strict ? SENSITIVITY.strict : SENSITIVITY.normal)
  const step = comparer.createDiff(), scratch = comparer.createDiff()
  const times: number[] = []
  let changes: Change[] = [], candidates: Candidate[] = []
  let anchor: Buffer | undefined, span: Span | undefined, shortestInterval = Infinity, nextId = 0
  /** Recent change per tile, so continuing motion is not mistaken for something new. */
  let activity: Float64Array = new Float64Array(comparer.tiles)

  const elapsed = (from: number, to: number) => (times[to] - times[from]) * 1000
  const settleMs = () => Math.max(SETTLE_MS, 2.5 * shortestInterval)

  function closeSpan(reference: Buffer) {
    if (span === undefined) return
    comparer.compare(reference, span.pivot, scratch)
    const net = comparer.measure(scratch)
    const moving = span.steps >= MOTION_STEPS && elapsed(span.start, span.last) >= MOTION_MS
    changes.push({
      kind: moving ? "motion" : "transition", start: span.start, end: span.last, steps: span.steps,
      measure: {
        changedPercent: Math.max(net.changedPercent, span.largest.changedPercent),
        peakTilePercent: Math.max(net.peakTilePercent, span.largest.peakTilePercent),
        bbox: union(net.bbox, span.bbox),
      },
    })
    span = undefined
  }

  function confirm(candidate: Candidate, end: number, residual: number) {
    // The flash replaces whatever was provisionally recorded while it lasted, including shorter flashes within it.
    changes = changes.filter(change => change.kind === "flash" ? change.start < candidate.start : change.end < candidate.start)
    changes.push({ kind: "flash", start: candidate.start, end, steps: candidate.progress.steps, measure: candidate.largest.measure, peak: candidate.largest.frame, residual })
    candidates = candidates.slice(0, candidates.indexOf(candidate))
    for (const older of candidates) {
      const progress = candidate.older.get(older.id)
      if (progress !== undefined) older.progress = progress
    }
    // Motion that was under way continues after the flash instead of being split by it.
    const underWay = candidate.span !== undefined && elapsed(candidate.span.last, candidate.start) < settleMs()
    span = candidate.span !== undefined && underWay ? { ...candidate.span, last: end } : candidate.span
    activity = candidate.activity
  }

  /** Returns true when a flash ended at this frame. */
  function checkCandidates(frame: Buffer, index: number) {
    for (const candidate of [...candidates].reverse()) {
      if (candidate.reverted === undefined && elapsed(candidate.start, index) > maxFlashMs + 0.5) {
        candidates = candidates.filter(other => other !== candidate)
        continue
      }
      const { peakSum } = candidate.progress, steps = candidate.progress.steps + (comparer.significant(step.counts, candidate.mask) ? 1 : 0)
      candidate.progress = { peakSum, steps }
      comparer.compare(frame, candidate.pivot, scratch)
      const sum = comparer.sum(scratch.counts, candidate.mask)
      if (!comparer.significant(scratch.counts, candidate.mask) || sum <= REVERT_SHARE * peakSum) {
        if (candidate.reverted === undefined) candidate.reverted = { frame: index, residual: comparer.measure(scratch, candidate.mask).changedPercent }
        const { frame: end, residual } = candidate.reverted
        if (steps < MOTION_STEPS || elapsed(end, index) >= CONFIRM_MS) {
          confirm(candidate, end, residual)
          return true
        }
        continue
      }
      candidate.reverted = undefined
      const strength = comparer.sum(scratch.strength, candidate.mask)
      if (sum > peakSum) candidate.progress = { peakSum: sum, steps }
      if (strength > candidate.largest.strength) candidate.largest = { strength, frame: index, measure: comparer.measure(scratch, candidate.mask) }
    }
    return false
  }

  /** Starts watching for a flash when tiles change far more than they, or their neighbours, recently have. */
  function openCandidate(index: number, pivot: Buffer, older: Map<number, Progress>) {
    const recent = comparer.dilate(activity)
    const novel = step.counts.map((count, tile) => {
      if (recent[tile] < QUIET_PIXELS) return count
      return count < NOVEL_SHARE * comparer.visible[tile] ? 0 : Math.max(0, Math.round(count - NOVEL_FACTOR * recent[tile]))
    })
    if (!comparer.significant(novel)) return
    const mask = Uint8Array.from(novel, (count, tile) => count > 0 || recent[tile] < QUIET_PIXELS ? 1 : 0)
    if (candidates.length === MAX_CANDIDATES) candidates.shift()
    candidates.push({
      id: nextId++, start: index, pivot, mask, progress: { peakSum: comparer.sum(step.counts, mask), steps: 1 },
      largest: { strength: comparer.sum(step.strength, mask), frame: index, measure: comparer.measure(step, mask) },
      span: span === undefined ? undefined : { ...span }, activity: activity.slice(), older,
    })
  }

  return {
    /** `frame` is read only during the call, so its buffer can be reused. */
    push(frame: Buffer, time: number) {
      const index = times.push(time) - 1
      if (anchor === undefined) { anchor = Buffer.from(frame); return }
      const interval = elapsed(index - 1, index)
      if (interval > 0) shortestInterval = Math.min(shortestInterval, interval)
      comparer.compare(frame, anchor, step)
      const active = step.total > 0 && comparer.significant(step.counts)
      const older = new Map(candidates.map(candidate => [candidate.id, candidate.progress]))
      if (checkCandidates(frame, index)) { frame.copy(anchor); return }
      if (span !== undefined && elapsed(span.last, index) >= settleMs() && (active || candidates.length === 0)) closeSpan(anchor)
      if (active) {
        const pivot = Buffer.from(anchor), measure = comparer.measure(step)
        openCandidate(index, pivot, older)
        if (span === undefined) span = { start: index, last: index, steps: 0, pivot, largest: measure }
        if (measure.changedPercent > span.largest.changedPercent) span.largest = measure
        span.steps++
        span.last = index
        span.bbox = union(span.bbox, measure.bbox)
        frame.copy(anchor)
      }
      const fade = Math.exp(-Math.max(0, interval) / ACTIVITY_FADE_MS)
      for (let tile = 0; tile < activity.length; tile++) {
        activity[tile] *= fade
        if (active && step.counts[tile] > activity[tile]) activity[tile] += ACTIVITY_RISE * (step.counts[tile] - activity[tile])
      }
    },
    finish(windowEnd: number) {
      if (anchor === undefined) return { times, events: [] }
      const pending = candidates.findLast(candidate => candidate.reverted !== undefined)
      if (pending?.reverted !== undefined) confirm(pending, pending.reverted.frame, pending.reverted.residual)
      closeSpan(anchor)
      return { times, events: timeline(changes, times, windowEnd) }
    },
  }
}

function timeline(changes: readonly Change[], times: readonly number[], windowEnd: number): VisualEvent[] {
  const ref = (frame: number): FrameRef => ({ frame, time: times[frame] })
  const ordered = [...changes].sort((a, b) => a.start - b.start), events: Omit<VisualEvent, "id">[] = []
  let cursor = 0
  const hold = (next: number) => {
    const end = next === times.length ? windowEnd : times[next], durationMs = (end - times[cursor]) * 1000
    if (next <= cursor || (durationMs < SETTLE_MS && changes.length > 0)) return
    events.push({
      kind: "static", start: times[cursor], end, startFrame: cursor, endFrame: next - 1, durationMs, frameCount: next - cursor,
      changedPercent: 0, peakTilePercent: 0,
    })
  }
  for (const change of ordered) {
    const { kind, start, end, steps, measure, peak, residual } = change
    if (start > cursor) hold(start)
    const event: Omit<VisualEvent, "id"> = {
      kind, start: times[start], end: times[end], startFrame: start, endFrame: end,
      durationMs: (times[end] - times[start]) * 1000, frameCount: kind === "flash" ? end - start : end - start + 1, ...measure, before: ref(start - 1),
    }
    if (kind === "flash") {
      if (peak !== undefined) event.peak = ref(peak)
      event.after = ref(end)
      event.residualPercent = residual
    } else {
      // Show the picture a little after the last change, once compression has sharpened it, but before anything else happens.
      const next = ordered.find(other => other.start > end), limit = next === undefined ? times.length - 1 : next.start - 1
      let settled = end
      while (settled < limit && times[settled + 1] - times[end] <= SETTLE_MS / 1000) settled++
      event.after = ref(settled)
      if (steps >= 2 && end > start) {
        let middle = end - 1
        if (kind === "motion" || steps >= MOTION_STEPS) {
          const half = (times[start] + times[end]) / 2
          middle = start
          while (middle + 1 < end && times[middle + 1] <= half) middle++
        }
        event.middle = ref(middle)
      }
    }
    events.push(event)
    cursor = Math.max(cursor, end)
  }
  hold(times.length)
  return events.map((event, index) => ({ id: index + 1, ...event }))
}

export function localized(bbox: Crop | undefined, native: Size): bbox is Crop {
  return bbox !== undefined && Math.max(native.width, native.height) >= 1280 && Math.min(native.width, native.height) >= 720
    && bbox.width * bbox.height < LOCALIZED_SHARE * native.width * native.height
}

export function paddedCrop(bbox: Crop, native: Size): Crop {
  const axis = (at: number, length: number, limit: number, minimum: number) => {
    const size = Math.min(limit, Math.max(minimum, length + 2 * Math.max(CROP.minPadding, Math.round(length * CROP.padding))))
    return { at: Math.min(limit - size, Math.max(0, Math.round(at + length / 2 - size / 2))), size }
  }
  const x = axis(bbox.x, bbox.width, native.width, CROP.minWidth), y = axis(bbox.y, bbox.height, native.height, CROP.minHeight)
  return { x: x.at, y: y.at, width: x.size, height: y.size }
}

export type Selected = { frame: number; time: number; roles: string[]; crops: { event: number; role: string; region: Crop }[] }

/** Spends the PNG budget, crops included: flash peaks, the rest of each flash, transitions and motion, then still pictures. */
export function selectImages(events: readonly VisualEvent[], maxFrames: number, native: Size, cropLocalized: boolean) {
  const selected = new Map<number, Selected>(), shown = new Map<VisualEvent, number>()
  const holds = events.filter(event => event.kind === "static")
  let used = 0, omitted = 0
  function frame(event: VisualEvent, role: string, ref: FrameRef | undefined) {
    if (ref === undefined) return
    // One picture stands for a whole hold, even when it follows one event and precedes the next.
    const hold = holds.find(other => ref.frame >= other.startFrame && ref.frame <= other.endFrame)
    const existing = hold === undefined ? undefined : shown.get(hold), number = existing === undefined ? ref.frame : existing
    const label = `event ${event.id} ${role}`, found = selected.get(number)
    if (found !== undefined) { if (!found.roles.includes(label)) found.roles.push(label); return }
    if (used >= maxFrames) { omitted++; return }
    used++
    selected.set(number, { frame: ref.frame, time: ref.time, roles: [label], crops: [] })
    if (hold !== undefined) shown.set(hold, number)
  }
  function crop(event: VisualEvent, role: string) {
    if (!cropLocalized || !localized(event.bbox, native)) return
    const label = `event ${event.id} ${role}`, target = [...selected.values()].find(item => item.roles.includes(label))
    if (target === undefined) return
    if (used >= maxFrames) { omitted++; return }
    used++
    target.crops.push({ event: event.id, role, region: paddedCrop(event.bbox, native) })
  }
  const strongest = (a: VisualEvent, b: VisualEvent) => b.changedPercent - a.changedPercent
  const flashes = events.filter(event => event.kind === "flash").sort(strongest)
  const transitions = events.filter(event => event.kind === "transition").sort(strongest)
  const others = events.filter(event => event.kind === "transition" || event.kind === "motion").sort(strongest)
  for (const event of flashes) frame(event, "peak", event.peak)
  for (const event of flashes) crop(event, "peak")
  for (const event of flashes) { frame(event, "before", event.before); frame(event, "after", event.after) }
  for (const event of flashes) crop(event, "before")
  for (const event of others) { frame(event, "before", event.before); frame(event, "after", event.after) }
  for (const event of others) frame(event, "middle", event.middle)
  for (const event of transitions) { crop(event, "after"); crop(event, "before") }
  for (const event of holds) if (!shown.has(event)) frame(event, "still", { frame: event.startFrame, time: event.start })
  return { images: [...selected.values()].sort((a, b) => a.frame - b.frame), omitted }
}

/** How long a frame may wait for its time. ffmpeg logs the time first, so any real wait is very short. */
const TIME_STALL_MS = 10_000
const FRAME_LINE = /^\[[^\]]*showinfo[^\]]*\] n:\s*\d+ pts:\s*(-?\d+) /
type RunInput = {
  binary: string; args: string[]; signal?: AbortSignal; cwd?: string
  /** Called for each frame `showinfo` logs, in seconds. */
  onTime?: (time: number) => void
  /** Receives each raw frame from stdout with its time. The buffer is reused afterwards. */
  raw?: { bytes: number; onFrame: (frame: Buffer, time: number) => void }
  /** Milliseconds a raw frame may wait for its time before the run fails. */
  stallMs?: number
}

/** Runs ffmpeg with constant memory use, and settles only once it has exited so its files can be removed safely. */
export async function runFrames({ binary, args, signal, cwd, onTime, raw, stallMs = TIME_STALL_MS }: RunInput): Promise<void> {
  const proc = spawnMediaProcess(binary, args, { signal, cwd })
  const frame = Buffer.allocUnsafe(raw === undefined ? 0 : raw.bytes), pendingTimes: number[] = []
  let filled = 0, rest: Buffer | undefined, line = "", errors = ""
  let stall: NodeJS.Timeout | undefined, timesEnded = false
  const untimed = () => new Error(`${basename(binary)} sent a frame without a timestamp`)
  const endStall = () => { clearTimeout(stall); stall = undefined }
  const fail = (error: unknown) => {
    endStall()
    proc.fail(error)
  }
  /** Keeps an existing timer, so output without a usable time cannot postpone the failure. */
  const startStall = () => {
    if (stall !== undefined) return
    // After a busy spell the timer can fire before waiting output is read, so read that first.
    const timer = setTimeout(() => setImmediate(() => { if (stall === timer) fail(untimed()) }), stallMs)
    stall = timer
  }
  const guarded = (work: () => void) => { if (!proc.isFailed()) try { work() } catch (error) { fail(error) } }
  /** Stops at a full frame whose time has not been read from stderr yet, and keeps the remainder in `rest`. */
  function consume(chunk: Buffer) {
    if (raw === undefined) return
    let at = 0
    for (;;) {
      if (filled === raw.bytes) {
        const time = pendingTimes.shift()
        if (time === undefined) {
          if (timesEnded) throw untimed()
          rest = chunk.subarray(at)
          proc.stdout.pause()
          startStall()
          return
        }
        endStall()
        filled = 0
        raw.onFrame(frame, time)
      }
      if (at === chunk.length) return
      const copied = chunk.copy(frame, filled, at)
      filled += copied
      at += copied
    }
  }
  proc.stdout.on("data", (chunk: Buffer) => guarded(() => consume(chunk)))
  proc.stderr.setEncoding("utf8").on("data", (chunk: string) => guarded(() => {
    const lines = (line + chunk).split("\n")
    line = lines.pop()!.slice(-MAX_LINE_CHARS)
    for (const text of lines) {
      const match = FRAME_LINE.exec(text)
      if (match === null) { if (!text.includes("showinfo")) errors = `${errors}${text}\n`.slice(-4000); continue }
      const time = Number(match[1]) / 1e6
      if (raw !== undefined) pendingTimes.push(time)
      if (onTime !== undefined) onTime(time)
    }
    if (rest === undefined) return
    const waiting = rest
    rest = undefined
    consume(waiting)
    if (rest === undefined) proc.stdout.resume()
  }))
  proc.stderr.on("end", () => {
    timesEnded = true
    if (rest !== undefined) fail(untimed())
  })
  try {
    const exit = await proc.done
    if (exit.code !== 0) throw mediaExitError(binary, `${errors}${line}`, exit)
    if (filled > 0) throw new Error(`${basename(binary)} sent an incomplete frame`)
    if (pendingTimes.length > 0) throw new Error(`${basename(binary)} sent ${pendingTimes.length} fewer frame${pendingTimes.length === 1 ? "" : "s"} than timestamps`)
  } finally {
    endStall()
  }
}

const decimal = (value: number) => value.toFixed(6)
const QUIET = ["-v", "info", "-hide_banner", "-nostats", "-nostdin", "-y"]
/** Comes before any filter that compares times: `trim` rounds its end to the time base, which can drop a frame when that is coarse. */
const MICROSECONDS = "settb=AVTB"
/** Logs each frame's time, in microseconds after `MICROSECONDS`. */
const TIMES = "showinfo=checksum=0"
/** Starts at the keyframe before `seconds`, so a frame held across the start is decoded too. Filters see `seconds` as time 0. */
const input = (path: string, video: VideoStream, seconds: number) =>
  [...seconds === 0 ? [] : ["-noaccurate_seek", "-ss", decimal(seconds)], ...inputArgs(path), "-map", `0:${video.index}`]

type Job = { source: MediaInfo; video: VideoStream; options: VisualDiffOptions; window: { start: number; end: number }; signal?: AbortSignal }

class SeekMissed extends Error {}

/**
 * Decodes every frame shown in the window. The frame already on screen at the start is reported at the start
 * time, and `actualStart` is when it really began. Some files without a usable index seek past the start, which would
 * silently skip frames; those are decoded from the beginning instead.
 */
async function eachFrame(job: Job, run: (seek: number, accept: (time: number, hold: () => void) => number[]) => Promise<void>, reset: () => void) {
  const { window } = job
  const attempt = async (seek: number) => {
    let actualStart: number | undefined
    const accept = (relative: number, hold: () => void) => {
      const time = seek + relative
      if (time <= window.start + TIME_TOLERANCE) { actualStart = time; hold(); return [] }
      if (actualStart === undefined && seek > 0) throw new SeekMissed()
      return time < window.end - TIME_TOLERANCE ? [time] : []
    }
    await run(seek, accept)
    if (actualStart === undefined && seek > 0) throw new SeekMissed()
    return actualStart
  }
  try { return await attempt(window.start) }
  catch (error) {
    if (!(error instanceof SeekMissed)) throw error
    reset()
    return attempt(0)
  }
}

async function scan(job: Job, request: VisualDiffRequest) {
  const { source, video, options, window, signal } = job
  const native = { width: video.width, height: video.height }, size = analysisSize(video.width, video.height)
  const create = () => createDetector({
    native, size,
    ignoreRegions: request.ignoreRegions === undefined ? [] : request.ignoreRegions,
    strict: request.strict === true,
    maxFlashMs: request.maxFlashMs === undefined ? DEFAULT_MAX_FLASH_MS : request.maxFlashMs,
  })
  const bytes = size.width * size.height * 3, held = Buffer.allocUnsafe(bytes)
  let detector = create(), holding = false
  const flush = () => {
    if (holding) detector.push(held, window.start)
    holding = false
  }
  const actualStart = await eachFrame(job, (seek, accept) => runFrames({
    binary: options.ffmpeg, signal,
    args: [...QUIET, ...input(source.path, video, seek), "-vf", `${MICROSECONDS},trim=end=${decimal(window.end - seek)},scale=${size.width}:${size.height}:flags=area,format=rgb24,${TIMES}`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "pipe:1"],
    raw: {
      bytes,
      onFrame(frame, relative) {
        for (const time of accept(relative, () => { frame.copy(held); holding = true })) {
          flush()
          detector.push(frame, time)
        }
      },
    },
  }), () => { detector = create(); holding = false })
  flush()
  const { times, events } = detector.finish(window.end)
  return { events, scannedFrames: times.length, actualStart }
}

/** Lists the frame times without keeping any picture. */
async function listFrames(job: Job) {
  const { source, video, options, window, signal } = job
  let times: number[] = []
  const actualStart = await eachFrame(job, (seek, accept) => runFrames({
    binary: options.ffmpeg, signal,
    args: [...QUIET, ...input(source.path, video, seek), "-vf", `${MICROSECONDS},trim=end=${decimal(window.end - seek)},${TIMES}`, "-fps_mode", "passthrough", "-f", "null", "-"],
    onTime(relative) { times.push(...accept(relative, () => {})) },
  }), () => { times = [] })
  return { times: actualStart === undefined ? times : [window.start, ...times], actualStart }
}

type Wanted = { frame: number; time: number }
const pngName = (frame: number) => `frame-${String(frame).padStart(6, "0")}.png`

/** Writes the exact frames at the given source times, decoding only from the nearest keyframe. */
async function extract(job: Job, directory: string, wanted: readonly Wanted[], signal: AbortSignal) {
  const { source, video, options } = job
  const run = async (seek: number) => {
    const relative = wanted.map(item => item.time - seek), found: number[] = [], pattern = `part-${wanted[0].frame}-%02d.png`
    const select = relative.map(time => `between(t,${decimal(time - TIME_TOLERANCE)},${decimal(time + TIME_TOLERANCE)})`).join("+")
    await runFrames({
      binary: options.ffmpeg, signal, cwd: directory, onTime: time => found.push(time),
      args: [...QUIET, ...input(source.path, video, seek), "-vf", `${MICROSECONDS},select='${select}',${TIMES},format=rgb24,scale=${video.width}:${video.height}`,
        "-fps_mode", "passthrough", "-frames:v", String(wanted.length), "-start_number", "1", pattern],
    })
    // A frame past the last one written can be logged before ffmpeg stops.
    const exact = found.length >= wanted.length && relative.every((time, index) => Math.abs(found[index] - time) <= 2 * TIME_TOLERANCE)
    return exact ? pattern : undefined
  }
  let pattern = await run(Math.max(0, wanted[0].time))
  // Files without a usable index can seek past the frame; decoding from the beginning finds it.
  if (pattern === undefined) pattern = await run(0)
  if (pattern === undefined) throw new Error(`Could not extract the frame at ${wanted[0].time.toFixed(3)} s from ${source.path}`)
  for (const [index, item] of wanted.entries())
    await rename(join(directory, pattern.replace("%02d", String(index + 1).padStart(2, "0"))), join(directory, pngName(item.frame)))
}

async function writeImages(job: Job, directory: string, selected: readonly Selected[], actualStart: number | undefined) {
  const { video, options, signal } = job
  const groups: Wanted[][] = []
  for (const { frame, time } of selected) {
    const group = groups.at(-1), item = { frame, time: frame === 0 && actualStart !== undefined ? actualStart : time }
    if (group !== undefined && item.time - group[0].time <= CLUSTER_SECONDS) group.push(item)
    else groups.push([item])
  }
  await mapLimited(groups, CONCURRENCY, signal, (group, _, stop) => extract(job, directory, group, stop))
  const images = await mapLimited(selected, CONCURRENCY, signal, async ({ frame, time, roles, crops }, _, stop) => {
    const path = join(directory, pngName(frame)), written: EmittedImage[] = []
    for (const { event, role, region } of crops) {
      const name = `frame-${String(frame).padStart(6, "0")}-event-${event}-crop.png`, target = join(directory, name)
      await runFrames({
        binary: options.ffmpeg, signal: stop, cwd: directory,
        args: [...QUIET, "-f", "png_pipe", ...inputArgs(path), "-vf", `crop=${region.width}:${region.height}:${region.x}:${region.y}`, "-frames:v", "1", "-update", "1", name],
      })
      const { bytes } = await ensureSafePng(options.ffmpeg, target, region.width, region.height, stop)
      written.push({ path: target, kind: "crop", frame, time, roles: [`event ${event} ${role}`], width: region.width, height: region.height, bytes, region })
    }
    const { bytes } = await ensureSafePng(options.ffmpeg, path, video.width, video.height, stop)
    return [{ path, kind: "frame" as const, frame, time, roles, width: video.width, height: video.height, bytes }, ...written]
  })
  return images.flat()
}

function validate(request: VisualDiffRequest, mode: typeof MODES[number]) {
  const { path, start, end, maxFrames, maxFlashMs, ignoreRegions } = request
  if (!isAbsolute(path)) throw new Error(`Video path must be absolute: ${path}`)
  for (const [name, value] of Object.entries({ start, end }))
    if (value !== undefined && !(Number.isFinite(value) && value >= 0)) throw new Error(`${name} must be zero or more seconds`)
  if (start !== undefined && end !== undefined && end <= start) throw new Error("end must be after start")
  if (maxFrames !== undefined && !isFrameBudget(maxFrames)) throw new Error(`maxFrames must be a whole number from 1 to ${MAX_FRAMES}`)
  if (mode === "burst") {
    for (const key of ["maxFlashMs", "ignoreRegions", "strict", "cropLocalized"] as const)
      if (request[key] !== undefined) throw new Error(`${key} does not apply to burst mode`)
    if (start === undefined || end === undefined) throw new Error("burst mode needs start and end")
    if (end - start > MAX_BURST_SECONDS) throw new Error(`burst covers at most ${MAX_BURST_SECONDS} seconds; narrow start and end to the moment that matters`)
  }
  if (maxFlashMs !== undefined && !(maxFlashMs >= 1 && maxFlashMs <= 2000)) throw new Error("maxFlashMs must be from 1 to 2000")
  if (ignoreRegions === undefined) return
  if (ignoreRegions.length > MAX_IGNORE_REGIONS) throw new Error(`ignoreRegions takes at most ${MAX_IGNORE_REGIONS} regions`)
  for (const { x, y, width, height } of ignoreRegions)
    if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width <= 0 || height <= 0)
      throw new Error("ignoreRegions need whole-number pixels: x and y of zero or more, width and height above zero")
}

export async function visualDiff(request: VisualDiffRequest, options: VisualDiffOptions, signal?: AbortSignal): Promise<VisualDiffResult> {
  const began = performance.now(), mode = request.mode === undefined ? "scan" : request.mode
  validate(request, mode)
  const source = await probeMedia(options.ffprobe, request.path, signal), { video, duration } = source
  if (source.kind !== "video" || video === undefined || duration === undefined) throw new Error(`${request.path} is not a video`)
  const start = request.start === undefined ? 0 : request.start
  if (start >= duration) throw new Error(`start ${start} is past the end of the video (${duration.toFixed(3)} s)`)
  const window = { start, end: request.end === undefined ? duration : Math.min(request.end, duration) }
  if (request.ignoreRegions !== undefined)
    for (const { x, y, width, height } of request.ignoreRegions)
      if (x + width > video.width || y + height > video.height) throw new Error(`ignore region ${width}x${height} at ${x},${y} is outside the ${video.width}x${video.height} video`)
  const job: Job = { source, video, options, window, signal }
  const maxFrames = request.maxFrames === undefined ? options.maxFrames : request.maxFrames
  const notes: string[] = []

  let events: VisualEvent[] = [], selected: Selected[], scannedFrames: number, actualStart: number | undefined
  if (mode === "scan") {
    const scanned = await scan(job, request)
    ;({ events, scannedFrames, actualStart } = scanned)
    const selection = selectImages(events, maxFrames, video, request.cropLocalized !== false)
    selected = selection.images
    if (selection.omitted > 0) notes.push(`${selection.omitted} more PNGs were left out by the ${maxFrames}-PNG budget. Scan a shorter window, raise maxFrames (up to ${MAX_FRAMES}) or use burst on an event.`)
  } else {
    const listed = await listFrames(job)
    scannedFrames = listed.times.length
    actualStart = listed.actualStart
    selected = listed.times.slice(0, maxFrames).map((time, frame) => ({ frame, time, roles: [], crops: [] }))
    if (scannedFrames > maxFrames) notes.push(`Only the first ${maxFrames} of ${scannedFrames} frames were extracted. Continue with start ${decimal(listed.times[maxFrames])}.`)
  }

  if (scannedFrames === 0) throw new Error("No frames found in that window")

  await mkdir(options.outputDir, { recursive: true })
  const directory = await mkdtemp(join(options.outputDir, `${mode}-`))
  try {
    const images = await writeImages(job, directory, selected, actualStart)
    const oversized = images.filter(image => image.bytes > ATTACHMENT_LIMIT_BYTES)
    if (oversized.length > 0) notes.push(`Too large to attach (over ${ATTACHMENT_LIMIT_BYTES} bytes): ${oversized.map(image => basename(image.path)).join(", ")}. Crop the part that matters first.`)
    const each = estimateMediaTokens({ kind: "image" })
    return {
      mode, source, window, scannedFrames, nativeFps: video.fps, elapsedMs: Math.round(performance.now() - began), events, images,
      tokens: { low: each.low * images.length, high: each.high * images.length }, directory, notes,
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

const seconds = (value: number) => value.toFixed(3)
const percent = (value: number) => `${value > 0 && value < 0.1 ? "<0.1" : value.toFixed(1)}%`
const frames = (count: number) => `${count} frame${count === 1 ? "" : "s"}`

export function describeEvent(event: VisualEvent) {
  const { id, kind, start, end, durationMs, frameCount, peak, middle, changedPercent, peakTilePercent, bbox, residualPercent } = event
  const head = `${id}. ${kind === "flash" ? "FLASH" : kind} ${seconds(start)}-${seconds(end)} s, ${Math.round(durationMs)} ms, ${frames(frameCount)}`
  if (kind === "static") return head
  return [
    head,
    `${percent(changedPercent)} of picture, peak tile ${percent(peakTilePercent)}`,
    ...bbox === undefined ? [] : [`area ${bbox.width}x${bbox.height} at ${bbox.x},${bbox.y}`],
    ...peak === undefined ? [] : [`peak ${seconds(peak.time)} s`],
    ...kind !== "transition" || middle === undefined ? [] : [`passed through another state at ${seconds(middle.time)} s`],
    ...residualPercent === undefined || residualPercent < 0.05 ? [] : [`${percent(residualPercent)} still differs afterwards`],
  ].join("; ")
}

export function report(result: VisualDiffResult) {
  const { mode, source, window, scannedFrames, nativeFps, elapsedMs, events, images, tokens, notes } = result
  const count = (kind: EventKind) => events.filter(event => event.kind === kind).length
  const priority: EventKind[] = ["flash", "transition", "motion", "static"]
  const listed = [...events].sort((a, b) => priority.indexOf(a.kind) - priority.indexOf(b.kind)).slice(0, MAX_REPORTED_EVENTS).sort((a, b) => a.id - b.id)
  const pictures = images.map(({ path, kind, time, roles, width, height, region }) =>
    `${path}\n  ${seconds(time)} s, ${width}x${height}${region === undefined ? "" : ` crop at ${region.x},${region.y}`}${roles.length === 0 ? "" : ` (${roles.join(", ")})`}${kind === "crop" ? ", full resolution" : ""}`)
  return [
    `Source: ${source.path}\n  ${source.video?.width}x${source.video?.height} ${source.video?.codec}, ${nativeFps === undefined ? "unknown" : Number(nativeFps.toFixed(2))} FPS average`,
    `${mode === "scan" ? "Scanned every frame" : "Burst"}: ${frames(scannedFrames)}, ${seconds(window.start)}-${seconds(window.end)} s, in ${elapsedMs} ms`,
    ...mode === "burst" ? [] : [
      `Flashes ${count("flash")}, transitions ${count("transition")}, motion ${count("motion")}, static holds ${count("static")}\n${listed.map(describeEvent).join("\n")}`,
      ...listed.length === events.length ? [] : [`${events.length - listed.length} lower-priority events are not listed; scan a shorter window to see them.`],
    ],
    `PNGs for the read tool:\n${pictures.join("\n")}`,
    `Estimated image tokens: about ${tokens.low.toLocaleString("en-US")} (up to ${tokens.high.toLocaleString("en-US")})`,
    ...notes,
  ].join("\n\n")
}

export function description({ maxFrames }: VisualDiffOptions) {
  return "Find brief flashes, glitches and other visual changes in a local screen recording or video. Checks every frame locally with ffmpeg at no token cost, " +
    "then returns a timeline and a few lossless full-resolution PNG paths to open with the read tool. Use it when video sampling (about 1 frame per second) could miss something.\n" +
    "- scan (default): lists each flash (something appears briefly and the earlier picture returns; one frame is enough), transition (settles into a new state), " +
    "motion (scrolling or animation) and static hold, with times, duration, share of the picture changed and its area. Flashes get PNGs first. " +
    "Small changes on large frames also get a full-resolution crop.\n" +
    "- burst: every frame between start and end as PNGs, to step through a moment a scan found.\n" +
    "Very small or faint changes are skipped unless strict is true. Use ignoreRegions for clocks, cursors or videos that always change. " +
    `Times are in seconds. A call writes ${maxFrames} PNGs at most by default, crops included; maxFrames allows up to ${MAX_FRAMES}.`
}

export function createVisualDiffPlugin(): Plugin.Plugin {
  return {
    id: "local.visual-diff",
    async setup(ctx) {
      const options = visualDiffOptions(ctx.options)
      const number = (text: string) => Schema.optional(Schema.Number.annotate({ description: text }))
      const flag = (text: string) => Schema.optional(Schema.Boolean.annotate({ description: text }))
      await ctx.tool.transform(tools => {
        tools.add({
          name: toolName,
          description: description(options),
          input: Schema.Struct({
            path: Schema.String.annotate({ description: "Absolute path of the video" }),
            mode: Schema.optional(Schema.Literals(MODES).annotate({ description: "scan (default) or burst" })),
            start: number("Window start, in seconds (required for burst)"),
            end: number(`Window end, in seconds (required for burst, at most ${MAX_BURST_SECONDS} s after start)`),
            maxFrames: number(`Most PNGs to write, crops included (default ${options.maxFrames}, at most ${MAX_FRAMES})`),
            maxFlashMs: number(`scan: longest change that still counts as a flash (default ${DEFAULT_MAX_FLASH_MS}, at most 2000)`),
            ignoreRegions: Schema.optional(Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }))
              .annotate({ description: "scan: areas to ignore, in source pixels" })),
            strict: flag("scan: also report small and faint changes"),
            cropLocalized: flag("scan: add full-resolution crops around small changes (default true)"),
          }),
          options: { codemode: false },
          async execute(request, context) {
            const result = await visualDiff(request, options, context.signal)
            const { mode, window, scannedFrames, nativeFps, elapsedMs, events, images, tokens, directory } = result
            return { content: report(result), metadata: { mode, window, scannedFrames, nativeFps, elapsedMs, events: events.slice(0, MAX_REPORTED_EVENTS), images, tokens, directory } }
          },
        })
      })
    },
  }
}
