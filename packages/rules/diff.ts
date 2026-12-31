// Deterministic, dependency-free Myers unified diff renderer.
// Replaces POSIX `diff -u` so instruction previews work identically on macOS, Linux, and Windows.

export const DEFAULT_CONTEXT_LINES = 3
export const DEFAULT_MAX_EDIT_DISTANCE = 1500

export type UnifiedDiffOptions = {
  readonly fromLabel?: string
  readonly toLabel?: string
  readonly contextLines?: number
  /** Bound on Myers edit distance before falling back to a single replacement hunk. */
  readonly maxEditDistance?: number
}

type DiffLine = {
  readonly raw: string
  readonly display: string
  readonly hasNewline: boolean
}

type EditOp =
  | { readonly kind: "equal"; readonly line: DiffLine }
  | { readonly kind: "delete"; readonly line: DiffLine }
  | { readonly kind: "insert"; readonly line: DiffLine }

function splitLines(text: string): DiffLine[] {
  if (text === "") return []
  const lines: DiffLine[] = []
  let start = 0
  while (start < text.length) {
    const nl = text.indexOf("\n", start)
    if (nl === -1) {
      const raw = text.slice(start)
      const display = raw.endsWith("\r") ? raw.slice(0, -1) : raw
      lines.push({ raw, display, hasNewline: false })
      break
    }
    const raw = text.slice(start, nl)
    const display = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    lines.push({ raw, display, hasNewline: true })
    start = nl + 1
  }
  return lines
}

function lineEndings(text: string): string {
  const crlf = text.includes("\r\n")
  const lf = /(?:^|[^\r])\n/.test(text)
  if (crlf && lf) return "mixed"
  return crlf ? "CRLF" : "LF"
}

function linesEqual(a: DiffLine, b: DiffLine): boolean {
  return a.raw === b.raw && a.hasNewline === b.hasNewline
}

function myersMiddleOps(
  a: readonly DiffLine[],
  b: readonly DiffLine[],
  maxEditDistance: number,
): EditOp[] {
  const n = a.length
  const m = b.length
  if (n === 0 && m === 0) return []
  if (n === 0) return b.map(line => ({ kind: "insert", line }))
  if (m === 0) return a.map(line => ({ kind: "delete", line }))

  const maxD = Math.min(n + m, maxEditDistance)
  const offset = maxD
  const v = new Int32Array(2 * maxD + 1)
  const trace: Int32Array[] = []

  let foundD = -1
  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1))
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1]
      } else {
        x = v[offset + k - 1] + 1
      }
      let y = x - k
      while (x < n && y < m && linesEqual(a[x], b[y])) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        foundD = d
        break
      }
    }
    if (foundD !== -1) break
  }

  // Bounded worst-case fallback: emit one contiguous replacement block.
  if (foundD === -1) {
    return [
      ...a.map((line): EditOp => ({ kind: "delete", line })),
      ...b.map((line): EditOp => ({ kind: "insert", line })),
    ]
  }

  const reversed: EditOp[] = []
  let x = n
  let y = m
  for (let d = foundD; d > 0; d -= 1) {
    const prevV = trace[d]
    const k = x - y
    const prevK = (k === -d || (k !== d && prevV[k - 1 + d] < prevV[k + 1 + d])) ? k + 1 : k - 1
    const prevX = prevV[prevK + d]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      reversed.push({ kind: "equal", line: a[x - 1] })
      x -= 1
      y -= 1
    }
    if (x === prevX) {
      reversed.push({ kind: "insert", line: b[y - 1] })
      y -= 1
    } else {
      reversed.push({ kind: "delete", line: a[x - 1] })
      x -= 1
    }
  }
  while (x > 0 && y > 0) {
    reversed.push({ kind: "equal", line: a[x - 1] })
    x -= 1
    y -= 1
  }
  reversed.reverse()
  return reversed
}

function formatRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`
}

/**
 * Renders a deterministic unified diff between two text documents with no timestamps.
 * Returns an empty string when the inputs are identical. When only line endings differ, a note replaces the hunks,
 * which would otherwise show every line removed and added back unchanged.
 */
export function renderUnifiedDiff(
  oldText: string,
  newText: string,
  options: UnifiedDiffOptions = {},
): string {
  if (oldText === newText) return ""

  const fromLabel = options.fromLabel ?? "a"
  const toLabel = options.toLabel ?? "b"
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES
  const maxEditDistance = options.maxEditDistance ?? DEFAULT_MAX_EDIT_DISTANCE
  if (!Number.isSafeInteger(contextLines) || contextLines < 0) {
    throw new RangeError(`contextLines must be a non-negative integer, got ${contextLines}`)
  }
  if (!Number.isSafeInteger(maxEditDistance) || maxEditDistance < 0) {
    throw new RangeError(`maxEditDistance must be a non-negative integer, got ${maxEditDistance}`)
  }

  if (oldText.replaceAll("\r\n", "\n") === newText.replaceAll("\r\n", "\n")) {
    return `--- ${fromLabel}\n+++ ${toLabel}\n\\ line endings differ (${lineEndings(oldText)} -> ${lineEndings(newText)})\n`
  }

  const oldLines = splitLines(oldText)
  const newLines = splitLines(newText)

  let prefix = 0
  const minLength = Math.min(oldLines.length, newLines.length)
  while (prefix < minLength && linesEqual(oldLines[prefix], newLines[prefix])) {
    prefix += 1
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    linesEqual(oldLines[oldLines.length - 1 - suffix], newLines[newLines.length - 1 - suffix])
  ) {
    suffix += 1
  }

  const ops: EditOp[] = [
    ...oldLines.slice(0, prefix).map((line): EditOp => ({ kind: "equal", line })),
    ...myersMiddleOps(
      oldLines.slice(prefix, oldLines.length - suffix),
      newLines.slice(prefix, newLines.length - suffix),
      maxEditDistance,
    ),
    ...oldLines.slice(oldLines.length - suffix).map((line): EditOp => ({ kind: "equal", line })),
  ]

  const changeIndices: number[] = []
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].kind !== "equal") changeIndices.push(i)
  }
  if (changeIndices.length === 0) return ""

  const hunks: { start: number; end: number }[] = []
  for (const index of changeIndices) {
    const start = Math.max(0, index - contextLines)
    const end = Math.min(ops.length - 1, index + contextLines)
    const previous = hunks.at(-1)
    if (previous !== undefined && start <= previous.end + 1) {
      previous.end = Math.max(previous.end, end)
    } else {
      hunks.push({ start, end })
    }
  }

  const output: string[] = [`--- ${fromLabel}`, `+++ ${toLabel}`]
  let opCursor = 0
  let oldSeen = 0
  let newSeen = 0

  for (const hunk of hunks) {
    while (opCursor < hunk.start) {
      const op = ops[opCursor]
      if (op.kind === "equal" || op.kind === "delete") oldSeen += 1
      if (op.kind === "equal" || op.kind === "insert") newSeen += 1
      opCursor += 1
    }

    const oldBefore = oldSeen
    const newBefore = newSeen
    let oldCount = 0
    let newCount = 0
    const hunkLines: string[] = []

    while (opCursor <= hunk.end) {
      const op = ops[opCursor]
      if (op.kind === "equal") {
        oldCount += 1
        newCount += 1
        oldSeen += 1
        newSeen += 1
        hunkLines.push(` ${op.line.display}`)
      } else if (op.kind === "delete") {
        oldCount += 1
        oldSeen += 1
        hunkLines.push(`-${op.line.display}`)
      } else {
        newCount += 1
        newSeen += 1
        hunkLines.push(`+${op.line.display}`)
      }
      if (!op.line.hasNewline) {
        hunkLines.push("\\ No newline at end of file")
      }
      opCursor += 1
    }

    const oldStart = oldCount === 0 ? oldBefore : oldBefore + 1
    const newStart = newCount === 0 ? newBefore : newBefore + 1
    output.push(`@@ -${formatRange(oldStart, oldCount)} +${formatRange(newStart, newCount)} @@`)
    output.push(...hunkLines)
  }

  return `${output.join("\n")}\n`
}
