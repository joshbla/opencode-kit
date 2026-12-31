// Page-bounded PDF text extraction over whichever local PDF backend is installed.

import { execFile } from "node:child_process"
import { accessSync, constants, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, readSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, isAbsolute, join, resolve } from "node:path"
import { parseArgs } from "node:util"

export const DEFAULT_MAX_CHARS = 24_000
export const INFO_SAMPLE_PAGES = 10
const BACKEND_TIMEOUT_MS = 60_000
const BACKEND_MAX_BYTES = 32 * 1024 * 1024
const OUTPUT_CHECK_MS = 100
// Extraction reads a few pages per backend call, so it can stop soon after --max-chars is reached.
const FIRST_BATCH_PAGES = 4
const MAX_BATCH_PAGES = 16
const NO_TEXT = "[no text layer]"
const MAX_WARNING_LINES = 3

// Preference order for `--backend auto`.
export const BACKEND_NAMES = ["pdftotext", "pdfkit", "gs"] as const
export type BackendName = (typeof BACKEND_NAMES)[number]
export type BackendChoice = BackendName | "auto"

export type PageRange = { first: number; last: number }
export type PdfMetadata = { pageCount: number; title: string | undefined; author: string | undefined }
export type PageText = { page: number; text: string }
export type Environment = { platform: NodeJS.Platform; path: string }

type Backend =
  | { name: "pdftotext"; pdftotext: string; pdfinfo: string }
  | { name: "pdfkit"; osascript: string }
  | { name: "gs"; gs: string }

export type BackendProbe =
  | { name: BackendName; available: true; backend: Backend }
  | { name: BackendName; available: false; reason: string }

export class PdfTextError extends Error {}
export class UsageError extends PdfTextError {}

export const USAGE = `Usage:
  pdf-text info <file> [--backend auto|pdftotext|pdfkit|gs]
  pdf-text extract <file> --pages <range> [--max-chars <n>] [--backend auto|pdftotext|pdfkit|gs]

info      Page count, title, author, size, and which of the first ${INFO_SAMPLE_PAGES} pages have text.
extract   Text of the selected pages only. --pages is required, for example 3, 1-3 or 1,3-5.
          Page headings and text stop at --max-chars characters (default ${DEFAULT_MAX_CHARS}), with a notice.

Pages without a text layer (scanned, image-only or blank) are listed by number.`

export function currentEnvironment(): Environment {
  const path = process.env.PATH
  if (path === undefined) throw new PdfTextError("PATH is not set, so PDF tools cannot be located.")
  return { platform: process.platform, path }
}

function findExecutable(name: string, environment: Environment): string | undefined {
  const file = environment.platform === "win32" ? `${name}.exe` : name
  for (const directory of environment.path.split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, file)
    try {
      accessSync(candidate, constants.X_OK)
      if (statSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

export function probeBackend(name: BackendName, environment: Environment): BackendProbe {
  switch (name) {
    case "pdftotext": {
      const pdftotext = findExecutable("pdftotext", environment)
      const pdfinfo = findExecutable("pdfinfo", environment)
      if (pdftotext === undefined || pdfinfo === undefined) {
        const missing = [
          ...(pdftotext === undefined ? ["pdftotext"] : []),
          ...(pdfinfo === undefined ? ["pdfinfo"] : []),
        ]
        return { name, available: false, reason: `${missing.join(" and ")} not on PATH (install Poppler)` }
      }
      return { name, available: true, backend: { name, pdftotext, pdfinfo } }
    }
    case "pdfkit": {
      if (environment.platform !== "darwin") return { name, available: false, reason: "PDFKit exists only on macOS" }
      const osascript = findExecutable("osascript", environment)
      if (osascript === undefined) return { name, available: false, reason: "osascript not on PATH (normally /usr/bin)" }
      return { name, available: true, backend: { name, osascript } }
    }
    case "gs": {
      const command = environment.platform === "win32" ? "gswin64c" : "gs"
      const gs = findExecutable(command, environment)
      if (gs === undefined) return { name, available: false, reason: `${command} not on PATH (install Ghostscript)` }
      return { name, available: true, backend: { name, gs } }
    }
  }
}

export function resolveBackend(choice: BackendChoice, environment: Environment): Backend {
  const names = choice === "auto" ? BACKEND_NAMES : [choice]
  const reasons: string[] = []
  for (const name of names) {
    const probe = probeBackend(name, environment)
    if (probe.available) return probe.backend
    reasons.push(`  ${name}: ${probe.reason}`)
  }
  const heading = choice === "auto" ? "No PDF backend is available:" : `Backend ${choice} is not available:`
  throw new PdfTextError([heading, ...reasons].join("\n"))
}

export function parsePageRanges(spec: string): PageRange[] {
  const ranges = spec.split(",").map(part => {
    const match = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part)
    if (match === null) {
      throw new UsageError(`Invalid --pages "${spec}". Use bounded page numbers such as 3, 1-3 or 1,3-5.`)
    }
    const first = Number(match[1])
    const last = match[2] === undefined ? first : Number(match[2])
    if (first < 1 || last < first || !Number.isSafeInteger(last)) {
      throw new UsageError(`Invalid page range "${part.trim()}". Pages start at 1 and ranges must ascend.`)
    }
    return { first, last }
  })
  ranges.sort((a, b) => a.first - b.first)
  const merged: PageRange[] = []
  for (const range of ranges) {
    const previous = merged.at(-1)
    if (previous !== undefined && range.first <= previous.last + 1) previous.last = Math.max(previous.last, range.last)
    else merged.push({ ...range })
  }
  return merged
}

export function formatPages(pages: readonly number[]): string {
  if (pages.length === 0) return "none"
  return formatRanges(parsePageRanges(pages.join(",")))
}

function formatRanges(ranges: readonly PageRange[]): string {
  return ranges.map(({ first, last }) => (first === last ? `${first}` : `${first}-${last}`)).join(",")
}

function splitRanges(ranges: readonly PageRange[], count: number): { batch: PageRange[]; rest: PageRange[] } {
  const batch: PageRange[] = []
  const rest: PageRange[] = []
  let remaining = count
  for (const { first, last } of ranges) {
    const end = Math.min(last, first + remaining - 1)
    if (end >= first) batch.push({ first, last: end })
    if (end < last) rest.push({ first: end + 1, last })
    remaining -= end - first + 1
  }
  return { batch, rest }
}

function expandRanges(ranges: readonly PageRange[]): number[] {
  return ranges.flatMap(({ first, last }) => Array.from({ length: last - first + 1 }, (_, index) => first + index))
}

export function normalizeText(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/[^\S\n]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+|\n+$/g, "")
}

type RunResult = { stdout: string; stderr: string }

function directorySize(directory: string): number {
  return readdirSync(directory).reduce((total, name) => total + statSync(join(directory, name)).size, 0)
}

/** With `outputDirectory`, the command runs there and is stopped if the files it writes grow past the output limit. */
function run(command: string, args: string[], outputDirectory?: string): Promise<RunResult> {
  return new Promise((resolveRun, reject) => {
    let oversized = false
    const child = execFile(
      command,
      args,
      { cwd: outputDirectory, encoding: "utf8", maxBuffer: BACKEND_MAX_BYTES, timeout: BACKEND_TIMEOUT_MS, killSignal: "SIGKILL" },
      (error, stdout, stderr) => {
        clearInterval(watch)
        if (outputDirectory !== undefined && directorySize(outputDirectory) > BACKEND_MAX_BYTES) oversized = true
        if (oversized || error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          reject(new PdfTextError(`${command} was stopped: these pages produced more than ${BACKEND_MAX_BYTES / 1024 / 1024} MB of output. Try fewer pages.`))
          return
        }
        if (error === null) {
          resolveRun({ stdout, stderr })
          return
        }
        const detail = error.killed === true && error.signal === "SIGKILL"
          ? `timed out after ${BACKEND_TIMEOUT_MS / 1000} s; try fewer pages`
          : `exit ${error.code}: ${summarizeLines(`${stderr}\n${stdout}`).join(" | ")}`
        reject(new PdfTextError(`${command} failed (${detail}). The PDF may be damaged or password-protected.`))
      },
    )
    const watch = outputDirectory === undefined ? undefined : setInterval(() => {
      if (directorySize(outputDirectory) <= BACKEND_MAX_BYTES) return
      oversized = true
      child.kill("SIGKILL")
    }, OUTPUT_CHECK_MS)
  })
}

function summarizeLines(text: string): string[] {
  const lines = normalizeText(text).split("\n").map(line => line.trim()).filter(line => line !== "")
  if (lines.length <= MAX_WARNING_LINES) return lines
  return [...lines.slice(0, MAX_WARNING_LINES), `(${lines.length - MAX_WARNING_LINES} more lines)`]
}

function metadataField(output: string, field: string): string | undefined {
  const match = new RegExp(`^${field}:[^\\S\\n]*(\\S.*)$`, "m").exec(output)
  return match === null ? undefined : match[1]!.trim()
}

const PDFKIT_SCRIPT = `
ObjC.import("PDFKit")
function run(argv) {
  const document = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[1]))
  if (document.isNil()) throw new Error("PDFKit could not open the document")
  if (document.isLocked) throw new Error("The document is password-protected")
  if (argv[0] === "metadata") {
    const attributes = document.documentAttributes
    const read = key => {
      if (attributes.isNil()) return null
      const value = attributes.objectForKey(key)
      return value.isNil() ? null : ObjC.unwrap(value.description)
    }
    return JSON.stringify({ pageCount: Number(document.pageCount), title: read("Title"), author: read("Author") })
  }
  return JSON.stringify(JSON.parse(argv[2]).map(page => {
    const text = document.pageAtIndex(page - 1).string
    return { page, text: text.isNil() ? "" : ObjC.unwrap(text) }
  }))
}
`

// Strings are printed as hex because Ghostscript's own summary cuts UTF-16 titles at the first zero byte.
const GS_METADATA_PROGRAM = `
Pdf (r) file runpdfbegin
PDFInfo type /dicttype eq {
  (Pages: ) print PDFInfo /NumPages get =
  [ /Title /Author ] {
    dup PDFInfo exch known {
      dup PDFInfo exch get dup type /stringtype eq {
        exch =string cvs print (: ) print
        (%stdout) (w) file exch writehexstring () =
      } { pop pop } ifelse
    } { pop } ifelse
  } forall
} if
quit
`

const PDFDOC_80_TO_9E = "•†‡…—–ƒ⁄‹›−‰„“”‘’‚™ﬁﬂŁŒŠŸŽıłœšž"

export function decodePdfString(bytes: Buffer): string {
  if (bytes.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) return new TextDecoder("utf-16be").decode(bytes)
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) return new TextDecoder("utf-8").decode(bytes)
  return bytes.toString("latin1")
    .replace(/[\u0080-\u009e]/g, character => PDFDOC_80_TO_9E.charAt(character.charCodeAt(0) - 0x80))
    .replace(/\u00a0/g, "€")
}

export type PdfReader = {
  backend: BackendName
  warnings: string[]
  metadata(): Promise<PdfMetadata>
  pages(ranges: readonly PageRange[]): Promise<PageText[]>
}

export function openPdf(file: string, backend: Backend): PdfReader {
  const warnings: string[] = []
  const collect = async (command: string, args: string[], cwd?: string): Promise<string> => {
    const { stdout, stderr } = await run(command, args, cwd)
    for (const line of summarizeLines(stderr)) if (!warnings.includes(line)) warnings.push(line)
    return stdout
  }

  switch (backend.name) {
    case "pdftotext":
      return {
        backend: backend.name,
        warnings,
        metadata: async () => {
          const output = await collect(backend.pdfinfo, ["-enc", "UTF-8", file])
          const pageCount = metadataField(output, "Pages")
          if (pageCount === undefined) throw new PdfTextError(`pdfinfo did not report a page count for ${file}.`)
          return {
            pageCount: Number(pageCount),
            title: metadataField(output, "Title"),
            author: metadataField(output, "Author"),
          }
        },
        pages: async ranges => {
          const result: PageText[] = []
          for (const { first, last } of ranges) {
            const output = await collect(backend.pdftotext, [
              "-enc", "UTF-8", "-f", `${first}`, "-l", `${last}`, file, "-",
            ])
            // Every page ends with a form feed, so the final piece is always empty.
            const pieces = output.split("\f").slice(0, -1)
            if (pieces.length !== last - first + 1) {
              throw new PdfTextError(`pdftotext returned ${pieces.length} pages for ${first}-${last}. Try --backend gs or pdfkit.`)
            }
            pieces.forEach((text, index) => result.push({ page: first + index, text: normalizeText(text) }))
          }
          return result
        },
      }
    case "pdfkit": {
      const script = (...args: string[]) => collect(backend.osascript, ["-l", "JavaScript", "-e", PDFKIT_SCRIPT, ...args])
      return {
        backend: backend.name,
        warnings,
        metadata: async () => {
          const parsed = JSON.parse(await script("metadata", file)) as {
            pageCount: number
            title: string | null
            author: string | null
          }
          const present = (value: string | null) => (value === null || value.trim() === "" ? undefined : value.trim())
          return { pageCount: parsed.pageCount, title: present(parsed.title), author: present(parsed.author) }
        },
        pages: async ranges => {
          const parsed = JSON.parse(await script("pages", file, JSON.stringify(expandRanges(ranges)))) as PageText[]
          return parsed.map(({ page, text }) => ({ page, text: normalizeText(text) }))
        },
      }
    }
    case "gs":
      return {
        backend: backend.name,
        warnings,
        metadata: async () => {
          const { stdout, stderr } = await run(backend.gs, [
            "-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-dNODISPLAY",
            `--permit-file-read=${file}`, `-sPdf=${file}`, "-c", GS_METADATA_PROGRAM,
          ])
          const count = /^Pages: (\d+)$/m.exec(stdout)
          // Ghostscript reports an unreadable document as zero pages and still exits successfully.
          if (count === null || Number(count[1]) === 0) {
            const detail = summarizeLines(`${stderr}\n${stdout}`).join(" | ")
            throw new PdfTextError(`Ghostscript could not open ${file} (${detail}). The PDF may be damaged or password-protected.`)
          }
          const field = (name: string) => {
            const match = new RegExp(`^${name}: ([0-9a-fA-F]+)$`, "m").exec(stdout)
            if (match === null) return undefined
            const value = decodePdfString(Buffer.from(match[1]!, "hex")).replace(/\s+/g, " ").trim()
            return value === "" ? undefined : value
          }
          return { pageCount: Number(count[1]), title: field("Title"), author: field("Author") }
        },
        pages: async ranges => {
          const directory = mkdtempSync(join(tmpdir(), "pdf-text-"))
          try {
            const messages = await collect(backend.gs, [
              "-q", "-dSAFER", "-dBATCH", "-dNOPAUSE", "-sDEVICE=txtwrite",
              `-sPageList=${formatRanges(ranges)}`, "-sOutputFile=page-%d.txt",
              // Naming the file as an argument would let Ghostscript run it as PostScript.
              `--permit-file-read=${file}`, `-sPdf=${file}`, "-c", "Pdf (r) file runpdf",
            ], directory)
            // Text goes to files, so anything on stdout is a Ghostscript diagnostic.
            for (const line of summarizeLines(messages)) if (!warnings.includes(line)) warnings.push(line)
            // Output files are numbered by position in the selection, not by document page.
            return expandRanges(ranges).map((page, index) => ({
              page,
              text: normalizeText(readFileSync(join(directory, `page-${index + 1}.txt`), "utf8")),
            }))
          } finally {
            rmSync(directory, { recursive: true, force: true })
          }
        },
      }
  }
}

function checkPdfFile(file: string): number {
  const info = statSync(file, { throwIfNoEntry: false })
  if (info === undefined) throw new PdfTextError(`No such file: ${file}`)
  if (!info.isFile()) throw new PdfTextError(`Not a regular file: ${file}`)
  const header = Buffer.alloc(64)
  const descriptor = openSync(file, "r")
  try {
    readSync(descriptor, header, 0, header.length, 0)
  } finally {
    closeSync(descriptor)
  }
  // Only a byte-order mark or whitespace may come first; a later %PDF- can belong to another file type, such as PostScript.
  if (!/^(?:\xef\xbb\xbf)?\s*%PDF-\d/.test(header.toString("latin1"))) {
    throw new PdfTextError(`Not a PDF (does not start with %PDF-): ${file}`)
  }
  return info.size
}

const hasText = ({ text }: PageText) => /\S/.test(text)

function noTextLines(pages: readonly PageText[]): string[] {
  const missing = pages.filter(page => !hasText(page)).map(({ page }) => page)
  if (missing.length === 0) return []
  return [
    `No text layer (scanned, image-only or blank): ${formatPages(missing)}`,
    "To see those pages, render only them to images (pdftoppm -f N -l N -r 100 -png, or gs -sDEVICE=png16m -r100 -dFirstPage=N -dLastPage=N); do not read the whole PDF.",
  ]
}

const pageBlock = ({ page, text }: PageText) => `\n--- page ${page} ---\n${text}`

/** Reads pages in small batches until `maxChars` characters of headings and text are used. */
export async function readPages(
  reader: Pick<PdfReader, "pages">,
  ranges: readonly PageRange[],
  maxChars: number,
): Promise<{ shown: PageText[]; notice: string | undefined }> {
  const shown: PageText[] = []
  let remaining = maxChars
  let pending = [...ranges]
  for (let size = FIRST_BATCH_PAGES; pending.length > 0; size = Math.min(size * 2, MAX_BATCH_PAGES)) {
    const { batch, rest } = splitRanges(pending, size)
    for (const entry of await reader.pages(batch)) {
      const block = pageBlock(hasText(entry) ? entry : { page: entry.page, text: NO_TEXT })
      // The newline that ends the block counts too.
      const cost = block.length + 1
      if (cost <= remaining) {
        shown.push(entry)
        remaining -= cost
        pending = splitRanges(pending, 1).rest
        continue
      }
      const room = hasText(entry) ? Math.max(0, remaining - (cost - entry.text.length)) : 0
      // Do not cut between the two halves of a surrogate pair.
      const boundary = /[\ud800-\udbff]/.test(entry.text.charAt(room - 1)) ? room - 1 : room
      const omitted = boundary > 0 ? splitRanges(pending, 1).rest : pending
      const details = [
        ...(boundary > 0 ? [`page ${entry.page} cut at ${boundary} of ${entry.text.length} characters`] : []),
        ...(omitted.length > 0 ? [`not shown: ${formatRanges(omitted)}`] : []),
      ].join("; ")
      const advice = shown.length === 0
        ? `Page ${entry.page} alone needs --max-chars ${cost}.`
        : `Continue with --pages ${formatRanges(pending)}.`
      if (boundary > 0) shown.push({ page: entry.page, text: entry.text.slice(0, boundary) })
      return { shown, notice: `[TRUNCATED at --max-chars ${maxChars}: ${details}. ${advice}]` }
    }
    pending = rest
  }
  return { shown, notice: undefined }
}

export async function pdfInfo(file: string, choice: BackendChoice, environment: Environment): Promise<string> {
  const path = resolve(file)
  const size = checkPdfFile(path)
  const reader = openPdf(path, resolveBackend(choice, environment))
  const { pageCount, title, author } = await reader.metadata()
  const lines = [
    `File: ${path}`,
    `Size: ${size} bytes`,
    `Backend: ${reader.backend}`,
    `Pages: ${pageCount}`,
    `Title: ${title === undefined ? "(none)" : title}`,
    `Author: ${author === undefined ? "(none)" : author}`,
  ]
  if (pageCount > 0) {
    const last = Math.min(pageCount, INFO_SAMPLE_PAGES)
    const sample = await reader.pages([{ first: 1, last }])
    const characters = sample.reduce((total, { text }) => total + text.length, 0)
    lines.push(
      `Text layer, pages ${formatRanges([{ first: 1, last }])} of ${pageCount} checked: ${characters} characters; text on ${formatPages(sample.filter(hasText).map(({ page }) => page))}`,
      ...noTextLines(sample),
    )
  }
  return [...lines, ...reader.warnings.map(line => `Backend warning: ${line}`)].join("\n")
}

export async function pdfExtract(
  file: string,
  options: { ranges: readonly PageRange[]; maxChars: number; backend: BackendChoice },
  environment: Environment,
): Promise<string> {
  const path = resolve(file)
  checkPdfFile(path)
  const reader = openPdf(path, resolveBackend(options.backend, environment))
  const { pageCount } = await reader.metadata()
  if (options.ranges.some(({ last }) => last > pageCount)) {
    throw new UsageError(`--pages ${formatRanges(options.ranges)} goes past the end; the document has ${pageCount} pages.`)
  }
  const { shown, notice } = await readPages(reader, options.ranges, options.maxChars)
  return [
    `Backend: ${reader.backend}`,
    `Pages: ${formatRanges(options.ranges)} of ${pageCount}`,
    ...noTextLines(shown),
    ...reader.warnings.map(line => `Backend warning: ${line}`),
    ...shown.map(entry => pageBlock(hasText(entry) ? entry : { page: entry.page, text: NO_TEXT })),
    ...(notice === undefined ? [] : ["", notice]),
  ].join("\n")
}

function parseBackend(value: string | undefined): BackendChoice {
  if (value === undefined || value === "auto") return "auto"
  const name = BACKEND_NAMES.find(candidate => candidate === value)
  if (name === undefined) throw new UsageError(`Unknown --backend "${value}". Use auto, ${BACKEND_NAMES.join(", ")}.`)
  return name
}

function parseMaxChars(value: string | undefined): number {
  if (value === undefined) return DEFAULT_MAX_CHARS
  const parsed = Number(value)
  if (!/^\d+$/.test(value) || parsed < 1 || !Number.isSafeInteger(parsed)) {
    throw new UsageError(`Invalid --max-chars "${value}". Use a positive whole number.`)
  }
  return parsed
}

function parseCommandLine(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        backend: { type: "string" },
        pages: { type: "string" },
        "max-chars": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error))
  }
}

export async function pdfText(argv: string[], environment: Environment): Promise<string> {
  const { values, positionals } = parseCommandLine(argv)
  if (values.help === true) return USAGE
  const [command, file, ...extra] = positionals
  if (command !== "info" && command !== "extract") {
    throw new UsageError(command === undefined ? "Missing command: info or extract." : `Unknown command "${command}".`)
  }
  if (file === undefined) throw new UsageError("Missing PDF file.")
  if (extra.length > 0) throw new UsageError(`Unexpected arguments: ${extra.join(" ")}. Quote paths that contain spaces.`)
  const backend = parseBackend(values.backend)
  if (command === "info") {
    if (values.pages !== undefined || values["max-chars"] !== undefined) {
      throw new UsageError("--pages and --max-chars apply only to extract.")
    }
    return pdfInfo(file, backend, environment)
  }
  if (values.pages === undefined) {
    throw new UsageError("extract requires --pages, such as 1-3. Run pdf-text info <file> for the page count.")
  }
  return pdfExtract(
    file,
    { ranges: parsePageRanges(values.pages), maxChars: parseMaxChars(values["max-chars"]), backend },
    environment,
  )
}
