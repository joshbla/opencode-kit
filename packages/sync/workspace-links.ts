// Workspace symlink verification and Node `--preserve-symlinks` guard.
// Validates that `node_modules/@opencode-kit/*` symlinks match the checkout's declared npm workspaces.

import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs"
import { join, resolve } from "node:path"

export type WorkspacePackageEntry = {
  readonly name: string
  readonly dir: string
}

export type WorkspaceLinkIssueStatus = "missing" | "dangling" | "wrong-target"

export type WorkspaceLinkIssue = {
  readonly name: string
  readonly linkPath: string
  readonly expectedDir: string
  readonly status: WorkspaceLinkIssueStatus
  readonly actualTarget?: string
  readonly detail: string
}

export type WorkspaceLinksVerification = {
  readonly ok: boolean
  readonly configuredWorkspaces: boolean
  readonly expectedCount: number
  readonly issues: readonly WorkspaceLinkIssue[]
}

export type PreserveSymlinksCheck = {
  readonly active: boolean
  readonly sources: readonly string[]
}

const PRESERVE_SYMLINKS_RE = /(?:^|\s)--preserve-symlinks(?:-main)?(?=$|\s|=)/

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"))
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function sameCanonicalPath(a: string, b: string): boolean {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase()
  }
  return a === b
}

/**
 * Discovers expected npm workspace packages from root `<checkoutDir>/package.json`'s `"workspaces"` list.
 * Only expands declared workspace entries (ignoring non-workspace nested `package.json` files).
 */
export function discoverWorkspacePackages(checkoutDir: string): {
  readonly configured: boolean
  readonly packages: readonly WorkspacePackageEntry[]
} {
  const rootDir = resolve(checkoutDir)
  const rootPkg = readJsonObject(join(rootDir, "package.json"))
  if (rootPkg === null) {
    return { configured: false, packages: [] }
  }
  const rawWorkspaces = Array.isArray(rootPkg.workspaces)
    ? rootPkg.workspaces
    : rootPkg.workspaces !== null &&
        typeof rootPkg.workspaces === "object" &&
        Array.isArray((rootPkg.workspaces as Record<string, unknown>).packages)
      ? ((rootPkg.workspaces as Record<string, unknown>).packages as unknown[])
      : null
  if (rawWorkspaces === null) {
    return { configured: false, packages: [] }
  }

  const patterns = rawWorkspaces.filter((item): item is string => typeof item === "string" && item.trim() !== "")
  if (patterns.length === 0) {
    return { configured: false, packages: [] }
  }

  const seenNames = new Set<string>()
  const packages: WorkspacePackageEntry[] = []

  const addCandidateDir = (candidateDir: string): void => {
    const pkgPath = join(candidateDir, "package.json")
    const pkgStat = lstatSync(pkgPath, { throwIfNoEntry: false })
    if (pkgStat === undefined || pkgStat.isSymbolicLink() || !pkgStat.isFile()) return
    const pkg = readJsonObject(pkgPath)
    if (pkg === null || typeof pkg.name !== "string" || pkg.name.trim() === "") return
    const name = pkg.name.trim()
    if (seenNames.has(name)) return
    seenNames.add(name)
    packages.push({ name, dir: resolve(candidateDir) })
  }

  for (const rawPattern of patterns) {
    const normalized = rawPattern.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "")
    if (normalized === "" || normalized.startsWith("!")) continue
    if (normalized.endsWith("/*")) {
      const parentRel = normalized.slice(0, -2)
      const parentDir = resolve(rootDir, ...parentRel.split("/").filter(Boolean))
      const parentStat = lstatSync(parentDir, { throwIfNoEntry: false })
      if (parentStat === undefined || !parentStat.isDirectory()) continue
      const children = readdirSync(parentDir).sort()
      for (const child of children) {
        if (child.startsWith(".")) continue
        const childDir = join(parentDir, child)
        const childStat = lstatSync(childDir, { throwIfNoEntry: false })
        if (childStat === undefined || childStat.isSymbolicLink() || !childStat.isDirectory()) continue
        addCandidateDir(childDir)
      }
    } else {
      const targetDir = resolve(rootDir, ...normalized.split("/").filter(Boolean))
      const targetStat = lstatSync(targetDir, { throwIfNoEntry: false })
      if (targetStat === undefined || targetStat.isSymbolicLink() || !targetStat.isDirectory()) continue
      addCandidateDir(targetDir)
    }
  }

  packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { configured: true, packages }
}

/**
 * Verifies every declared workspace package link in `<checkoutDir>/node_modules/<name>` exists
 * and resolves via `realpathSync` to the corresponding directory inside `checkoutDir`.
 */
export function verifyWorkspaceLinks(checkoutDir: string): WorkspaceLinksVerification {
  const rootDir = resolve(checkoutDir)
  const discovered = discoverWorkspacePackages(rootDir)
  if (!discovered.configured) {
    return { ok: true, configuredWorkspaces: false, expectedCount: 0, issues: [] }
  }

  const issues: WorkspaceLinkIssue[] = []
  for (const pkg of discovered.packages) {
    const linkPath = join(rootDir, "node_modules", ...pkg.name.split("/"))
    const st = lstatSync(linkPath, { throwIfNoEntry: false })
    if (st === undefined) {
      issues.push({
        name: pkg.name,
        linkPath,
        expectedDir: pkg.dir,
        status: "missing",
        detail: `Missing workspace link ${linkPath} (expected -> ${pkg.dir}).`,
      })
      continue
    }

    let realLink: string
    try {
      realLink = realpathSync(linkPath)
    } catch {
      issues.push({
        name: pkg.name,
        linkPath,
        expectedDir: pkg.dir,
        status: "dangling",
        detail: `Dangling workspace link ${linkPath} (expected -> ${pkg.dir}).`,
      })
      continue
    }

    let realExpected: string
    try {
      realExpected = realpathSync(pkg.dir)
    } catch {
      realExpected = pkg.dir
    }

    if (!sameCanonicalPath(realLink, realExpected)) {
      issues.push({
        name: pkg.name,
        linkPath,
        expectedDir: realExpected,
        status: "wrong-target",
        actualTarget: realLink,
        detail: `Workspace link ${linkPath} resolves to ${realLink} instead of ${realExpected}.`,
      })
    }
  }

  return {
    ok: issues.length === 0,
    configuredWorkspaces: true,
    expectedCount: discovered.packages.length,
    issues,
  }
}

/** Detects `--preserve-symlinks` / `--preserve-symlinks-main`, which breaks Node 24 TypeScript type-stripping through workspace links. */
export function detectPreserveSymlinks(options?: {
  readonly execArgv?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
}): PreserveSymlinksCheck {
  const execArgv = options?.execArgv ?? process.execArgv
  const env = options?.env ?? process.env
  const sources: string[] = []

  for (const arg of execArgv) {
    if (arg === "--preserve-symlinks" || arg === "--preserve-symlinks-main") {
      sources.push(`process.execArgv (${arg})`)
    }
  }
  const nodeOptions = env.NODE_OPTIONS
  if (typeof nodeOptions === "string" && PRESERVE_SYMLINKS_RE.test(nodeOptions)) {
    sources.push("NODE_OPTIONS")
  }

  return { active: sources.length > 0, sources }
}
