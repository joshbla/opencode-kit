// Check that packages, skills and core rules are complete and contain no machine-specific details.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { dirname, join, matchesGlob, posix, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { moduleReferences } from "./check-workspace-boundaries.ts"

const REPOSITORY = "github.com/joshbla/opencode-kit"
const SYNTHETIC_USERS = new Set(["test", "tester", "alice", "bob", "user", "example", "you", "name", "runner"])
const SKIPPED = new Set(["node_modules", ".git", ".tsbuild", ".DS_Store"])
export const MIT_LICENSE_TEXT = `MIT License

Copyright (c) 2026 joshbla

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`
const slash = (path: string) => path.replaceAll("\\", "/")
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)

function walk(dir: string, base = dir): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (SKIPPED.has(entry.name)) return []
    const path = join(dir, entry.name)
    return entry.isDirectory() ? walk(path, base) : [slash(relative(base, path))]
  })
}

// ---------------------------------------------------------------------------
// Leak scan
// ---------------------------------------------------------------------------

type Rule = { readonly label: string; readonly pattern: RegExp }

const RULES: readonly Rule[] = [
  { label: "machine-specific path", pattern: /\/opt\/homebrew/gi },
  { label: "real session or automation ID", pattern: /(?<![A-Za-z0-9])(?:ses|aut)_[A-Za-z0-9]{20,}/g },
]

/** User folders, including separators escaped in string and regular expression literals. Placeholders such as <home> do not match. */
const USER_PATHS = [
  /(?<![\w.])\\?\/Users\\?\/([A-Za-z0-9_%][^/\\\s"'`<>),;:]*)/g,
  /(?<![\w.])\\?\/home\\?\/([A-Za-z0-9_%][^/\\\s"'`<>),;:]*)/g,
  /\b[A-Za-z]:[\\/]{1,4}Users[\\/]{1,4}([A-Za-z0-9_%][^/\\\s"'`<>),;:]*)/gi,
]

export function scanText(file: string, text: string): string[] {
  const errors: string[] = []
  const report = (index: number, label: string, match: string) => {
    errors.push(`${file}:${text.slice(0, index).split("\n").length}: ${label}: ${match.trim().replaceAll(/\s+/g, " ")}`)
  }
  for (const { label, pattern } of RULES) {
    for (const match of text.matchAll(pattern)) report(match.index, label, match[0])
  }
  for (const pattern of USER_PATHS) {
    for (const match of text.matchAll(pattern)) {
      if (!SYNTHETIC_USERS.has(match[1].replace(/\.+$/, "").toLowerCase())) report(match.index, "user path", match[0])
    }
  }
  for (const { label, pattern } of RULES) {
    for (const match of file.matchAll(pattern)) errors.push(`${file}: ${label} in file name: ${match[0]}`)
  }
  return errors
}

/** The repository's or a package's own license. Deeper ones belong to vendored code. */
const OWN_LICENSE = /^(?:(?:packages|@opencode-kit)\/[^/]+\/)?LICENSE$/

/** Scans one public file. The project's LICENSE names the copyright holder, so it must match the approved text exactly instead. */
export function scanContentForLeaks(relPath: string, text: string): string[] {
  if (!OWN_LICENSE.test(relPath)) return scanText(relPath, text)
  return text.replaceAll("\r\n", "\n") === MIT_LICENSE_TEXT ? [] : [`${relPath}: must be exactly the approved MIT license text`]
}

// ---------------------------------------------------------------------------
// Packaging
// ---------------------------------------------------------------------------

function matchesEntry(path: string, entry: string): boolean {
  const pattern = entry.replace(/^!/, "").replace(/^\.?\//, "").replace(/\/$/, "")
  return path === pattern || matchesGlob(path, pattern) || matchesGlob(path, `${pattern}/**`)
}

/** Whether npm ships a file: the last matching `files` entry wins, and npm always adds a few root files. */
export function isShipped(path: string, files: readonly string[]): boolean {
  if (/^(?:package\.json|(?:readme|licen[cs]e)(?:\.[^/]*)?)$/i.test(path)) return true
  const last = files.findLast(entry => matchesEntry(path, entry))
  return last !== undefined && !last.startsWith("!")
}

const NOT_SHIPPED = /(?:^|\/)(?:[^/]*\.test\.[^/]+|tsconfig[^/]*\.json|[^/]*\.tsbuildinfo|synthetic-[^/]+)$/

function targets(value: unknown): string[] {
  if (typeof value === "string") return [value]
  return object(value) ? Object.values(value).flatMap(targets) : []
}

function checkPackage(dir: string, label: string, manifest: Record<string, unknown>, privateNames: ReadonlySet<string>): string[] {
  const errors: string[] = []
  const fail = (reason: string) => errors.push(`${label}/package.json: ${reason}`)
  const repository = object(manifest.repository) ? manifest.repository : {}
  if (typeof manifest.description !== "string" || !manifest.description.trim()) fail("description required")
  if (manifest.license !== "MIT") fail("license must be MIT")
  if (repository.type !== "git" || repository.url !== `git+https://${REPOSITORY}.git` || repository.directory !== label) {
    fail(`repository must be git+https://${REPOSITORY}.git with directory ${label}`)
  }
  if (manifest.homepage !== `https://${REPOSITORY}#readme`) fail(`homepage must be https://${REPOSITORY}#readme`)
  if (!object(manifest.bugs) || manifest.bugs.url !== `https://${REPOSITORY}/issues`) fail(`bugs.url must be https://${REPOSITORY}/issues`)
  if (!object(manifest.publishConfig) || manifest.publishConfig.access !== "public") fail("publishConfig.access must be public")
  for (const group of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    const dependencies = manifest[group]
    if (object(dependencies)) for (const name of Object.keys(dependencies)) {
      if (privateNames.has(name)) fail(`${group} includes private workspace ${name}`)
    }
  }
  if (!existsSync(join(dir, "README.md"))) fail("README.md required")

  const files = manifest.files
  if (!Array.isArray(files) || !files.length || !files.every(entry => typeof entry === "string")) {
    fail("explicit files list required")
    return errors
  }
  const present = walk(dir)
  const shipped = new Set(present.filter(path => isShipped(path, files)))
  for (const entry of files as string[]) {
    if (!present.some(path => matchesEntry(path, entry)) && !entry.startsWith("!")) fail(`files entry matches nothing: ${entry}`)
  }
  for (const path of shipped) if (NOT_SHIPPED.test(path)) fail(`files includes a test or build file: ${path}`)
  const shippedDirs = (files as string[]).filter(entry => !entry.startsWith("!") && (entry.endsWith("/") || (existsSync(join(dir, entry)) && statSync(join(dir, entry)).isDirectory())))
  if (shippedDirs.length > 0) {
    for (const dirEntry of shippedDirs) {
      const prefix = dirEntry.replace(/^\.?\//, "").replace(/\/+$/, "")
      if (isShipped(`${prefix}/__probe__.test.ts`, files) || isShipped(`${prefix}/nested/__probe__.test.ts`, files)) {
        fail(`files directory ${dirEntry} must be followed by !**/*.test.ts to exclude nested tests`)
      }
      if (isShipped(`${prefix}/__probe__.system.test.ts`, files) || isShipped(`${prefix}/nested/__probe__.system.test.ts`, files)) {
        fail(`files directory ${dirEntry} must be followed by !**/*.system.test.ts to exclude nested system tests`)
      }
    }
    if (!files.includes("!**/*.test.ts")) fail("files with directories must include !**/*.test.ts")
    if (!files.includes("!**/*.system.test.ts")) fail("files with directories must include !**/*.system.test.ts")
  }

  const requireShipped = (path: string, reason: string) => {
    if (!existsSync(join(dir, path)) || !statSync(join(dir, path)).isFile()) fail(`${reason} is missing: ${path}`)
    else if (!shipped.has(path)) fail(`${reason} is not covered by files: ${path}`)
  }
  for (const target of targets(manifest.exports)) requireShipped(posix.normalize(target), "export target")
  for (const target of targets(manifest.bin)) {
    const path = posix.normalize(target)
    requireShipped(path, "bin target")
    if (existsSync(join(dir, path)) && !readFileSync(join(dir, path), "utf8").startsWith("#!/usr/bin/env node\n")) {
      fail(`bin target must start with #!/usr/bin/env node: ${path}`)
    }
  }
  // Everything a shipped file loads from its own package must ship too, including native sources.
  for (const path of shipped) {
    if (!/\.[cm]?[jt]sx?$/.test(path)) continue
    const text = readFileSync(join(dir, path), "utf8")
    const loaded = [
      ...moduleReferences(path, text).flatMap(ref => ref.specifier ?? []),
      ...[...text.matchAll(/new URL\(\s*["'](\.{1,2}\/[^"']+)["']\s*,\s*import\.meta\.url/g)].map(match => match[1]),
    ]
    for (const specifier of new Set(loaded)) {
      if (!/^\.{1,2}\//.test(specifier)) continue
      const target = posix.join(posix.dirname(path), specifier.split(/[?#]/)[0])
      if (!target.startsWith("../") && target !== ".." && /\.[^/]+$/.test(target) && !target.startsWith(".")) requireShipped(target, `file loaded by ${path}`)
    }
  }
  return errors
}

export function checkPublicReadiness(root: string): string[] {
  const errors: string[] = []
  const isFile = (path: string) => existsSync(path) && statSync(path).isFile()
  const licensePath = join(root, "LICENSE")
  if (!isFile(licensePath)) errors.push("LICENSE: root MIT LICENSE file required")
  else errors.push(...scanContentForLeaks("LICENSE", readFileSync(licensePath, "utf8")))
  // Bundled into the published core package.
  const compatPath = join(root, "opencode-compat.json")
  if (!isFile(compatPath)) errors.push("opencode-compat.json: root compatibility manifest required")
  else errors.push(...scanContentForLeaks("opencode-compat.json", readFileSync(compatPath, "utf8")))
  const workspaces: { dir: string; label: string; manifest: Record<string, unknown> }[] = []
  const labels: string[] = []
  if (existsSync(join(root, "packages"))) {
    for (const entry of readdirSync(join(root, "packages"), { withFileTypes: true })) if (entry.isDirectory()) labels.push(`packages/${entry.name}`)
  }
  for (const label of labels) {
    const file = join(root, label, "package.json")
    try {
      const manifest: unknown = JSON.parse(readFileSync(file, "utf8"))
      if (!object(manifest)) throw new Error("not an object")
      workspaces.push({ dir: dirname(file), label, manifest })
    } catch {
      errors.push(`${label}/package.json: missing or invalid manifest`)
    }
  }
  const privateNames = new Set(workspaces.filter(({ manifest }) => manifest.private === true).map(({ manifest }) => String(manifest.name)))
  const published = workspaces.filter(({ label, manifest }) => label.startsWith("packages/") && manifest.private !== true)
  if (!published.length) errors.push("packages: no public workspaces found")
  for (const { dir, label, manifest } of published) errors.push(...checkPackage(dir, label, manifest, privateNames))
  for (const label of [...published.map(workspace => workspace.label), "skills", "rules/core"]) {
    for (const path of walk(join(root, label))) errors.push(...scanContentForLeaks(`${label}/${path}`, readFileSync(join(root, label, path), "utf8")))
  }
  return errors.sort()
}

export function runPublicReadinessCheck(root = fileURLToPath(new URL("../", import.meta.url))): number {
  const errors = checkPublicReadiness(root)
  for (const message of errors) console.error(message)
  if (!errors.length) console.log("Public readiness passed.")
  return errors.length ? 1 : 0
}

if (import.meta.main) process.exitCode = runPublicReadinessCheck()
