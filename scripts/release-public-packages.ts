// Publish every package version that npm does not have yet, always from compiled output.
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { buildPublicPackages, discoverPublicWorkspaces } from "./build-public-packages.ts"

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)))
/** The version of a package that no changeset has versioned yet. */
const UNRELEASED = "0.0.0"

type Versioned = { readonly name: string; readonly version: string }

/** Whether there is anything to release. Packages depend on exact versions of each other, so a partly versioned set cannot be installed. */
export function isReleasable(packages: readonly Versioned[]): boolean {
  const unreleased = packages.filter(pkg => pkg.version === UNRELEASED)
  if (unreleased.length === packages.length) return false
  if (unreleased.length > 0) {
    throw new Error("Add a changeset for these packages first; they are still at " + UNRELEASED + ": " + unreleased.map(pkg => pkg.name).join(", "))
  }
  return true
}

/** Reads an "npm view <name>@<version> version --json" result. Anything but a clear answer throws, so an outage never looks like a missing version. */
export function isPublished(pkg: Versioned, result: { readonly status: number | null; readonly stdout: string; readonly stderr: string }): boolean {
  if (result.status === 0) {
    const output = result.stdout.trim()
    if (output === "") return false
    if (JSON.parse(output) === pkg.version) return true
  } else if (/\bE404\b/.test(result.stdout + result.stderr)) return false
  throw new Error("Cannot tell whether " + pkg.name + "@" + pkg.version + " is published: " + (result.stderr + result.stdout).trim())
}

function npm(args: readonly string[], cwd: string, capture: boolean) {
  const result = spawnSync("npm", [...args], { cwd, encoding: "utf8", shell: process.platform === "win32", stdio: capture ? "pipe" : "inherit" })
  if (result.error !== undefined) throw result.error
  return result
}

function run(args: readonly string[], cwd: string): void {
  const { status } = npm(args, cwd, false)
  if (status !== 0) throw new Error("npm " + args.join(" ") + " failed with exit code " + status)
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } })
  if (!isReleasable(discoverPublicWorkspaces(ROOT))) {
    console.log("No package has been versioned yet. Add a changeset with: npm run changeset")
    return
  }
  const temp = mkdtempSync(join(tmpdir(), "opencode-kit-release-"))
  try {
    // Built in dependency order, so a package is published after the packages it needs.
    const { packages } = await buildPublicPackages(ROOT, join(temp, "stage"))
    for (const pkg of packages) {
      const id = pkg.name + "@" + pkg.version
      if (isPublished(pkg, npm(["view", id, "version", "--json"], temp, true))) console.log("Already published: " + id)
      else if (values["dry-run"] === true) console.log("Would publish: " + id)
      else run(["publish", "--access", "public"], pkg.stagedDir)
    }
    // Also creates tags missing after an interrupted release, and reports them to the release workflow through CHANGESETS_OUTPUT.
    if (values["dry-run"] !== true) run(["exec", "--no", "--", "changeset", "git-tag"], ROOT)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (import.meta.main) await main()
