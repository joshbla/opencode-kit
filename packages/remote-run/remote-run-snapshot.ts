// Git snapshot builder and incremental SSH push using an isolated client cache.
// Never writes to or touches the local repository's .git index, refs, or object store.

import { createHash, randomBytes } from "node:crypto"
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { homedir, hostname } from "node:os"
import * as path from "node:path"
import { basename, join, resolve } from "node:path"
import {
  hasSymlinkAncestor,
  type SelectedSnapshotFiles,
  type VerifiedSnapshotBlob,
} from "./remote-run-files.ts"
import { isSafeAlias } from "./remote-run-registry.ts"
import {
  assertSafeCopyKey,
  buildGitSshCommand,
  buildReceivePackCommand,
  buildSanitizedSshEnv,
  runGit,
  runGitAsync,
  runGitStatus,
  type SshTransportConfig,
} from "./remote-run-ssh.ts"

export interface SnapshotBuildAndPushParams {
  repoRoot: string
  machineAlias: string
  remoteWorkRoot: string
  remotePath: string
  copyKey: string
  remoteTip: string
  stateDir: string
  runId: string
  selection: SelectedSnapshotFiles
  sshConfig?: SshTransportConfig
  /** Aborts when the session that holds the copy's lock ends. */
  signal: AbortSignal
}

export interface SnapshotBuildAndPushResult {
  tree: string
  commit: string
  shortCommit: string
  localHead: string | undefined
  localHeadShort: string | undefined
  hasUncommittedChanges: boolean
  committedSecretsExcluded: boolean
  pushed: boolean
  usedBridge: boolean
}

const SNAPSHOT_AUTHOR_DATE = "1700000000 +0000"

const SNAPSHOT_IDENTITY_ENV: NodeJS.ProcessEnv = {
  GIT_AUTHOR_NAME: "remote-run",
  GIT_AUTHOR_EMAIL: "remote-run@local",
  GIT_COMMITTER_NAME: "remote-run",
  GIT_COMMITTER_EMAIL: "remote-run@local",
  GIT_AUTHOR_DATE: SNAPSHOT_AUTHOR_DATE,
  GIT_COMMITTER_DATE: SNAPSHOT_AUTHOR_DATE,
}

export function defaultStateDir(homeDir: string = homedir()): string {
  return join(homeDir, ".cache", "opencode", "remote-run")
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dirPath, 0o700)
  } catch {
    // Ignore chmod failure on filesystems that do not support POSIX modes.
  }
}

export function getOrCreateClientId(stateDir: string): string {
  const file = join(stateDir, "client-id")
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim()
    if (/^[A-Za-z0-9._-]+$/.test(existing)) return existing
  }
  ensurePrivateDir(stateDir)
  const hostSlug = hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
  const prefix = hostSlug.length > 0 ? hostSlug : "client"
  const id = `${prefix}-${randomBytes(4).toString("hex")}`
  writeFileSync(file, `${id}\n`, { encoding: "utf8", mode: 0o600 })
  return id
}

export function computeCopyKey(clientId: string, canonicalWorktreeRoot: string): string {
  const baseSlug = basename(canonicalWorktreeRoot)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
  const prefix = baseSlug.length > 0 ? baseSlug : "repo"
  const digest = createHash("sha256")
    .update(`${clientId}\0${canonicalWorktreeRoot}`)
    .digest("hex")
    .slice(0, 12)
  return `${prefix}-${digest}`
}

export function snapshotCacheDirFor(
  stateDir: string,
  machineAlias: string,
  copyKey: string,
): string {
  if (!isSafeAlias(machineAlias)) {
    throw new Error(`Unsafe machine alias "${machineAlias}".`)
  }
  assertSafeCopyKey(copyKey)
  const snapshotsRoot = resolve(stateDir, "snapshots")
  const candidate = resolve(snapshotsRoot, machineAlias, copyKey)
  if (!isSnapshotPathWithinRoot(snapshotsRoot, candidate)) {
    throw new Error(`Snapshot cache path escapes cache root: ${candidate}`)
  }
  return candidate
}

/** Check path containment using the same path rules that created the paths. */
export function isSnapshotPathWithinRoot(
  root: string,
  candidate: string,
  pathApi: Pick<typeof path, "relative" | "isAbsolute" | "sep"> = path,
): boolean {
  const rel = pathApi.relative(root, candidate)
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)
}

/** Drops caches of unregistered machines and deleted worktrees. Decided from local state only. */
export function pruneLocalSnapshotCache(stateDir: string, registeredAliases: ReadonlySet<string>): void {
  const snapshotsRoot = join(stateDir, "snapshots")
  if (!existsSync(snapshotsRoot)) return
  for (const alias of readdirSync(snapshotsRoot)) {
    const aliasDir = join(snapshotsRoot, alias)
    if (!registeredAliases.has(alias)) {
      rmSync(aliasDir, { recursive: true, force: true })
      continue
    }
    for (const key of readdirSync(aliasDir)) {
      const worktreeFile = join(aliasDir, key, "worktree")
      if (existsSync(worktreeFile) && !existsSync(readFileSync(worktreeFile, "utf8"))) {
        rmSync(join(aliasDir, key), { recursive: true, force: true })
      }
    }
  }
}

export function buildRemoteSshRepoUrl(machineAlias: string, remoteRepoPath: string): string {
  const encodedPath = remoteRepoPath
    .split("/")
    .map(segment => encodeURIComponent(segment))
    .join("/")
  return `ssh://${machineAlias}${encodedPath}`
}

function ensureBareCacheRepo(cacheGitDir: string): void {
  if (!existsSync(join(cacheGitDir, "HEAD"))) {
    ensurePrivateDir(cacheGitDir)
    runGit(["init", "--bare", "-q", cacheGitDir])
  }
}

function hasCachedCommit(cacheGitDir: string, sha: string): boolean {
  if (!/^[0-9a-f]{40}$/.test(sha)) return false
  const res = runGitStatus(["--git-dir", cacheGitDir, "cat-file", "-e", `${sha}^{commit}`])
  return res.status === 0
}

function hasCachedBlob(cacheGitDir: string, sha: string): boolean {
  if (!/^[0-9a-f]{40}$/.test(sha)) return false
  const res = runGitStatus(["--git-dir", cacheGitDir, "cat-file", "-e", `${sha}^{blob}`])
  return res.status === 0
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0
  while (offset < data.length) {
    offset += writeSync(fd, data, offset, data.length - offset)
  }
}

function stageVerifiedBlob(
  repoRoot: string,
  cacheBase: string,
  cacheGitDir: string,
  gitEnv: NodeJS.ProcessEnv,
  runId: string,
  seq: number,
  relPath: string,
  expected: VerifiedSnapshotBlob,
  mismatchMessage: string,
): void {
  if (hasSymlinkAncestor(repoRoot, relPath)) {
    throw new Error(mismatchMessage)
  }
  const absPath = join(repoRoot, relPath)
  let srcFd: number
  try {
    srcFd = openSync(absPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT" || code === "ELOOP" || code === "EISDIR") {
      throw new Error(mismatchMessage)
    }
    throw error
  }

  const alreadyCached = hasCachedBlob(cacheGitDir, expected.sha)
  const tmpBlob = join(cacheBase, `blob.${runId}.${seq}`)
  let tmpFd: number | undefined
  try {
    const fdStats = fstatSync(srcFd)
    if (!fdStats.isFile()) throw new Error(mismatchMessage)
    const actualMode = process.platform === "win32" ? "100644" : (fdStats.mode & 0o111) !== 0 ? "100755" : "100644"
    if (actualMode !== expected.mode) throw new Error(mismatchMessage)

    if (!alreadyCached) {
      tmpFd = openSync(tmpBlob, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600)
    }

    const size = fdStats.size
    const hash = createHash("sha1").update(Buffer.from(`blob ${size}\0`, "utf8"))
    const chunkBuf = Buffer.allocUnsafe(64 * 1024)
    let offset = 0
    while (offset < size) {
      const n = readSync(srcFd, chunkBuf, 0, Math.min(chunkBuf.length, size - offset), offset)
      if (n === 0) throw new Error(mismatchMessage)
      const slice = chunkBuf.subarray(0, n)
      hash.update(slice)
      if (tmpFd !== undefined) writeAll(tmpFd, slice)
      offset += n
    }
    const extraProbe = Buffer.allocUnsafe(1)
    if (readSync(srcFd, extraProbe, 0, 1, size) !== 0) throw new Error(mismatchMessage)

    const actualSha = hash.digest("hex")
    if (actualSha !== expected.sha) throw new Error(mismatchMessage)

    if (tmpFd !== undefined) {
      closeSync(tmpFd)
      tmpFd = undefined
      const writtenSha = runGit(["hash-object", "-w", "--", tmpBlob], { cwd: repoRoot, env: gitEnv }).trim()
      if (writtenSha !== expected.sha) throw new Error(mismatchMessage)
    }

    runGit(["update-index", "--add", "--cacheinfo", expected.mode, expected.sha, relPath], {
      cwd: repoRoot,
      env: gitEnv,
    })
  } finally {
    closeSync(srcFd)
    if (tmpFd !== undefined) closeSync(tmpFd)
    if (!alreadyCached) rmSync(tmpBlob, { force: true })
  }
}

async function buildSnapshotCommit(
  repoRoot: string,
  cacheBase: string,
  cacheGitDir: string,
  tmpIndex: string,
  runId: string,
  selection: SelectedSnapshotFiles,
  signal: AbortSignal,
): Promise<{ tree: string; commit: string }> {
  const gitEnv: NodeJS.ProcessEnv = {
    ...SNAPSHOT_IDENTITY_ENV,
    GIT_DIR: cacheGitDir,
    GIT_WORK_TREE: repoRoot,
    GIT_INDEX_FILE: tmpIndex,
  }

  rmSync(tmpIndex, { force: true })
  const hasVerified = selection.templateBlobs.size > 0 || selection.keynoteBlobs.size > 0
  const ordinaryPaths = hasVerified
    ? selection.included.filter(path => !selection.templateBlobs.has(path) && !selection.keynoteBlobs.has(path))
    : selection.included
  if (ordinaryPaths.length > 0) {
    await runGitAsync(["update-index", "--add", "-z", "--stdin"], {
      cwd: repoRoot,
      env: gitEnv,
      input: `${ordinaryPaths.join("\0")}\0`,
      signal,
    })
  }
  // Stage verified exception files only after confirming their bytes still match what was approved,
  // so a raced replacement never enters the local Git object cache or any push.
  let seq = 0
  for (const [path, expected] of selection.templateBlobs) {
    stageVerifiedBlob(
      repoRoot,
      cacheBase,
      cacheGitDir,
      gitEnv,
      runId,
      seq++,
      path,
      expected,
      `${path} no longer matches HEAD; it may hold secrets, so nothing was sent`,
    )
  }
  for (const [path, expected] of selection.keynoteBlobs) {
    stageVerifiedBlob(
      repoRoot,
      cacheBase,
      cacheGitDir,
      gitEnv,
      runId,
      seq++,
      path,
      expected,
      `${path} changed before snapshot; it may hold secrets, so nothing was sent`,
    )
  }
  const tree = runGit(["write-tree"], { cwd: repoRoot, env: gitEnv }).trim()
  const commit = runGit(["commit-tree", tree, "-m", "remote-run snapshot"], {
    cwd: repoRoot,
    env: gitEnv,
  }).trim()
  return { tree, commit }
}

function createBridgeCommit(
  repoRoot: string,
  cacheGitDir: string,
  tree: string,
  parentCommit: string,
): string {
  return runGit(["commit-tree", tree, "-p", parentCommit, "-m", "remote-run bridge"], {
    cwd: repoRoot,
    env: {
      ...SNAPSHOT_IDENTITY_ENV,
      GIT_DIR: cacheGitDir,
      GIT_WORK_TREE: repoRoot,
    },
  }).trim()
}

function readLocalGitRev(repoRoot: string, rev: string): string | undefined {
  const res = runGitStatus(["rev-parse", "--verify", "-q", rev], {
    cwd: repoRoot,
    noOptionalLocks: true,
  })
  if (res.status !== 0) return undefined
  const sha = res.stdout.trim()
  return /^[0-9a-f]{40}$/.test(sha) ? sha : undefined
}

async function hasNonExcludedWorkingTreeChanges(
  repoRoot: string,
  excludedPaths: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<boolean> {
  const status = await runGitAsync(
    ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd: repoRoot, signal },
  )
  const entries = status.split("\0")
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]
    if (entry.length < 4) continue
    const status = entry.slice(0, 2)
    const filePath = entry.slice(3)
    // Renamed/copied entries in porcelain -z have a second NUL-terminated path right after.
    const isRenameOrCopy = status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C"
    const prevPath = isRenameOrCopy ? entries[++i] : undefined
    if (!excludedPaths.has(filePath)) return true
    if (prevPath !== undefined && !excludedPaths.has(prevPath)) return true
  }
  return false
}

export async function buildAndPushSnapshot(params: SnapshotBuildAndPushParams): Promise<SnapshotBuildAndPushResult> {
  const { selection, signal } = params
  const localHead = readLocalGitRev(params.repoRoot, "HEAD")
  const localHeadShort = localHead?.slice(0, 12)
  const localHeadTree = localHead !== undefined ? readLocalGitRev(params.repoRoot, "HEAD^{tree}") : undefined

  ensurePrivateDir(params.stateDir)
  const cacheBase = snapshotCacheDirFor(params.stateDir, params.machineAlias, params.copyKey)
  const cacheGitDir = join(cacheBase, "git")
  const tmpIndex = join(cacheBase, `index.${params.runId}`)
  const remoteRepoPath = `${params.remoteWorkRoot}/${params.copyKey}/repo`
  const remoteUrl = buildRemoteSshRepoUrl(params.machineAlias, remoteRepoPath)

  ensurePrivateDir(cacheBase)
  writeFileSync(join(cacheBase, "worktree"), params.repoRoot, "utf8")
  ensureBareCacheRepo(cacheGitDir)

  try {
    const { tree, commit: orphanCommit } = await buildSnapshotCommit(
      params.repoRoot,
      cacheBase,
      cacheGitDir,
      tmpIndex,
      params.runId,
      selection,
      signal,
    )

    let hasUncommittedChanges: boolean
    let committedSecretsExcluded = false
    if (localHead === undefined || localHeadTree === undefined) {
      hasUncommittedChanges = true
    } else if (tree === localHeadTree) {
      hasUncommittedChanges = false
    } else if (!selection.excludedCommitted) {
      hasUncommittedChanges = true
    } else {
      const excludedSet = new Set(selection.excluded.map(item => item.path))
      hasUncommittedChanges = await hasNonExcludedWorkingTreeChanges(params.repoRoot, excludedSet, signal)
      committedSecretsExcluded = true
    }

    const baseResult = {
      tree,
      commit: orphanCommit,
      shortCommit: orphanCommit.slice(0, 12),
      localHead,
      localHeadShort,
      hasUncommittedChanges,
      committedSecretsExcluded,
    }

    if (params.remoteTip === orphanCommit && hasCachedCommit(cacheGitDir, orphanCommit)) {
      return {
        ...baseResult,
        pushed: false,
        usedBridge: false,
      }
    }

    // Measured on Git 2.51.2: pushing a parentless commit resends every object even when the target has the
    // previous snapshot (202 objects for a one-file edit of 200 files); a temporary child of that previous
    // snapshot pushed alongside it reduces that to 4. Never reread the working tree on failure.
    const canBridge =
      params.remoteTip.length > 0 && hasCachedCommit(cacheGitDir, params.remoteTip)
    const refspecs = canBridge
      ? [
          `${createBridgeCommit(params.repoRoot, cacheGitDir, tree, params.remoteTip)}:refs/remote-run/bridge`,
          `${orphanCommit}:refs/remote-run/snapshot`,
        ]
      : [`${orphanCommit}:refs/remote-run/snapshot`]

    try {
      await runGitAsync(
        ["push", "--force", "--no-progress", `--receive-pack=${buildReceivePackCommand(params.remotePath)}`, remoteUrl, ...refspecs],
        {
          cwd: params.repoRoot,
          baseEnv: buildSanitizedSshEnv(process.env),
          env: {
            GIT_DIR: cacheGitDir,
            GIT_WORK_TREE: params.repoRoot,
            GIT_SSH_COMMAND: buildGitSshCommand(params.sshConfig),
            GIT_SSH_VARIANT: "ssh",
          },
          signal,
        },
      )
    } catch (error) {
      throw new Error(`git push to ${params.machineAlias} failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    // Keep only the latest parentless snapshot reachable in local cache and prune unreachable objects.
    runGit(["--git-dir", cacheGitDir, "update-ref", "refs/heads/last", orphanCommit])
    await runGitAsync(["--git-dir", cacheGitDir, "prune", "--expire=now"], { cwd: params.repoRoot, signal })

    return {
      ...baseResult,
      pushed: true,
      usedBridge: canBridge,
    }
  } finally {
    rmSync(tmpIndex, { force: true })
  }
}
