// Repository resolution, registered-worktree verification, guardrails (LFS/filters/submodules), and authorization.

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { isProjectAllowedOnMachine, type RemoteMachineConfig } from "./remote-run-registry.ts"
import { runGit, runGitStatus } from "./remote-run-ssh.ts"

export interface LocalRepoInfo {
  worktreeRoot: string
  originalCheckout: string
  gitDir: string
  gitCommonDir: string
  relativeSubdir: string
}

function runGitReadOnly(cwd: string, args: string[], input?: string): string {
  return runGit(args, { cwd, input, noOptionalLocks: true })
}

function runGitReadOnlyAllowFailure(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = runGitStatus(args, { cwd, noOptionalLocks: true })
  return { ok: res.status === 0, stdout: res.stdout }
}

function toPosixRelative(relPath: string): string {
  if (relPath === "" || relPath === ".") return ""
  return sep === "/" ? relPath : relPath.split(sep).join("/")
}

function hasActiveFilterInAttributesFile(filePath: string): boolean {
  let content: string
  try {
    content = readFileSync(filePath, "utf8")
  } catch {
    return false
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith("#")) continue
    const tokens = line.split(/\s+/).slice(1)
    for (const token of tokens) {
      if (token.startsWith("filter=")) {
        const value = token.slice("filter=".length)
        if (value.length > 0 && value !== "false") return true
      }
    }
  }
  return false
}

function listRegisteredWorktrees(gitCommonDir: string): Set<string> {
  const output = runGit(["--git-dir", gitCommonDir, "worktree", "list", "--porcelain", "-z"], {
    noOptionalLocks: true,
  })
  const registered = new Set<string>()
  for (const entry of output.split("\0")) {
    if (!entry.startsWith("worktree ")) continue
    const rawPath = entry.slice("worktree ".length)
    if (rawPath.length === 0) continue
    try {
      registered.add(realpathSync(rawPath))
    } catch {
      // Ignore prunable/missing worktrees registered elsewhere.
    }
  }
  return registered
}

export function resolveLocalRepository(cwd: string): LocalRepoInfo {
  const canonicalCwd = realpathSync(cwd)

  const inside = runGitReadOnlyAllowFailure(canonicalCwd, ["rev-parse", "--is-inside-work-tree"])
  if (!inside.ok || inside.stdout.trim() !== "true") {
    throw new Error(`Not inside a Git working tree: ${canonicalCwd}`)
  }

  const bare = runGitReadOnly(canonicalCwd, ["rev-parse", "--is-bare-repository"]).trim()
  if (bare === "true") {
    throw new Error(`Bare Git repositories are not supported: ${canonicalCwd}`)
  }

  const superproject = runGitReadOnly(canonicalCwd, ["rev-parse", "--show-superproject-working-tree"]).trim()
  if (superproject.length > 0) {
    throw new Error(`Git submodules are not supported (superproject: ${superproject}).`)
  }

  const rawTopLevel = runGitReadOnly(canonicalCwd, ["rev-parse", "--show-toplevel"]).trim()
  const rawGitDir = runGitReadOnly(canonicalCwd, ["rev-parse", "--git-dir"]).trim()
  const rawGitCommonDir = runGitReadOnly(canonicalCwd, ["rev-parse", "--git-common-dir"]).trim()

  const worktreeRoot = realpathSync(rawTopLevel)
  const gitDir = realpathSync(resolve(canonicalCwd, rawGitDir))
  const gitCommonDir = realpathSync(resolve(canonicalCwd, rawGitCommonDir))

  if (basename(gitCommonDir) !== ".git") {
    throw new Error(
      `Cannot resolve original checkout from Git common directory "${gitCommonDir}" (submodules and detached gitdirs are not supported).`,
    )
  }

  const originalCheckout = realpathSync(dirname(gitCommonDir))
  const origGitEntry = lstatSync(join(originalCheckout, ".git"), { throwIfNoEntry: false })
  if (origGitEntry === undefined || !origGitEntry.isDirectory() || origGitEntry.isSymbolicLink()) {
    throw new Error(
      `Original checkout "${originalCheckout}" does not contain a real .git directory.`,
    )
  }

  // Verify this working tree is actually the original checkout or a registered linked worktree of it.
  if (gitDir === gitCommonDir) {
    if (worktreeRoot !== originalCheckout) {
      throw new Error(
        `Working tree "${worktreeRoot}" does not match original checkout "${originalCheckout}".`,
      )
    }
  } else {
    const registeredWorktrees = listRegisteredWorktrees(gitCommonDir)
    if (!registeredWorktrees.has(originalCheckout) || !registeredWorktrees.has(worktreeRoot)) {
      throw new Error(
        `Working tree "${worktreeRoot}" is not a registered worktree of "${originalCheckout}".`,
      )
    }
  }

  const relativeSubdir = toPosixRelative(relative(worktreeRoot, canonicalCwd))
  if (relativeSubdir.startsWith("..") || relativeSubdir === "..") {
    throw new Error(`Current directory ${canonicalCwd} is outside repository root ${worktreeRoot}.`)
  }

  // Refuse repositories containing submodules.
  if (existsSync(join(worktreeRoot, ".gitmodules"))) {
    throw new Error("Repositories with submodules (.gitmodules) are not supported in v1.")
  }
  const staged = runGitReadOnly(worktreeRoot, ["ls-files", "-z", "--stage"])
  for (const entry of staged.split("\0")) {
    if (entry.startsWith("160000 ")) {
      throw new Error("Repositories with Git submodules (gitlink entries) are not supported in v1.")
    }
  }

  // Refuse LFS or filter-using repositories.
  if (existsSync(join(gitCommonDir, "lfs"))) {
    throw new Error("Repositories using Git LFS are not supported in v1.")
  }
  const localFilters = runGitReadOnlyAllowFailure(worktreeRoot, [
    "config",
    "--local",
    "--get-regexp",
    "^filter\\..*\\.(clean|smudge)$",
  ])
  if (localFilters.ok && localFilters.stdout.trim().length > 0) {
    throw new Error("Repositories with local Git clean/smudge filters are not supported in v1.")
  }

  const infoAttrs = join(gitCommonDir, "info", "attributes")
  if (existsSync(infoAttrs) && hasActiveFilterInAttributesFile(infoAttrs)) {
    throw new Error("Repositories with Git filter attributes (.git/info/attributes) are not supported in v1.")
  }

  const candidateFiles = runGitReadOnly(worktreeRoot, [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ])
    .split("\0")
    .filter(item => item.length > 0)

  for (const rel of candidateFiles) {
    if (rel.endsWith("/")) {
      throw new Error(`Nested Git repository "${rel}" is not supported in v1.`)
    }
    if (basename(rel) === ".gitattributes" && hasActiveFilterInAttributesFile(join(worktreeRoot, rel))) {
      throw new Error(`Repositories using Git filter/LFS attributes (${rel}) are not supported in v1.`)
    }
  }

  if (candidateFiles.length > 0) {
    const attrOutput = runGitReadOnly(
      worktreeRoot,
      ["check-attr", "-z", "--stdin", "filter"],
      `${candidateFiles.join("\0")}\0`,
    )
    const parts = attrOutput.split("\0")
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const filePath = parts[i]
      const value = parts[i + 2]
      if (value !== "unspecified" && value !== "unset") {
        throw new Error(
          `Repositories using Git filters/LFS are not supported in v1 (${filePath} has filter=${value}).`,
        )
      }
    }
  }

  return {
    worktreeRoot,
    originalCheckout,
    gitDir,
    gitCommonDir,
    relativeSubdir,
  }
}

export function assertProjectAllowedOnMachine(
  repo: LocalRepoInfo,
  machine: RemoteMachineConfig,
): void {
  if (!isProjectAllowedOnMachine(repo.originalCheckout, machine)) {
    throw new Error(
      `project ${repo.originalCheckout} is not allowed on ${machine.alias}. Project allowances must be granted by the machine administrator in remote-machines.json and must not be edited by agents.`,
    )
  }
}

export function filterAllowedMachines(
  repo: LocalRepoInfo,
  machines: RemoteMachineConfig[],
): RemoteMachineConfig[] {
  return machines.filter(machine => isProjectAllowedOnMachine(repo.originalCheckout, machine))
}
