---
name: task-worktree
description: Use before creating a git task worktree, committing or pushing to a feature branch, staging, or main, deploying, fast-forwarding original checkouts, or cleaning up finished worktrees and branches. Covers coordination roots, worktree layout, the single-session quick-edit rule, decision-gated feature parking vs. staging/main publication, and OpenCode location eviction.
---

# Task worktrees and concurrent Git workflow

## 1. Establishing the coordination root and worktrees

For Git work, establish the coordination root: the original repository checkout for a standalone repository, or the shared workspace root when project instructions declare a multi-repository workspace. A session opened inside one of that workspace's repositories uses the same shared root. Do not infer a shared workspace merely because unrelated repositories share a parent directory. Read the applicable workspace and repository instructions. Read-only research needs no worktree.

- **Never edit original repository folders.** Every editing task creates fresh worktrees under a unique `.worktrees/<task-name>/` at the coordination root, using uniquely named task branches based on the latest fetched remote `staging` (or the repository's declared target branch, such as `main` when a repository has no `staging`).
- **Quick single-session edits vs. tracked tasks:**
  - For a quick single-session edit (no delegated sub-agents, committed, pushed, and cleaned up before the session ends), still create and work in a fresh worktree, but skip `owner.json` and skip adding a throwaway `TODO.md` entry.
  - For any task that persists across sessions or involves delegated sub-agents, write `.worktrees/<task-name>/owner.json` once when creating the task folder with your `session` ID (from `OPENCODE_SESSION_ID` in the shell), a one-line `task` description, and a `ref` naming the root `TODO.md` item (by its text) or effort plan that tracks the work; if no such entry exists yet, add one first. It needs no later updates.
  - Keep ownership records and worktree directories local and untracked; never include them in commits.
- Never reuse another task's worktrees. Resume an existing task's worktrees only when continuing that task and the prior session is no longer working there; ask the user if that is uncertain.
- Place each repository worktree beneath the task folder using its familiar repository name; a standalone task has just one. Create worktrees only for repositories the task needs to edit, adding others as needed; do not bootstrap all repositories by default.
- In multi-repository workspaces, other repositories may be linked for reference. Reference links are not physically read-only; replace a reference link with a worktree before editing that repository. Keep the session rooted at its original repository or workspace and use its existing instructions; do not generate another task-root `AGENTS.md`.
- Edit only your task's worktrees. Do not edit the original folders, switch their branches, or update their checked-out local `staging`/`main` branches.
- Bootstrap each worktree according to its repository instructions, with its own local `.env.local`, dependencies, and build output as required. Never commit credentials or share dependency/build directories between worktrees.
- Worktrees isolate working files, not shared databases or external services. Existing service-access, database-approval, and sub-agent rules still apply. Check all participating repositories when changing shared APIs or other cross-repository contracts.
- The lead owns worktree creation, selection, and setup. Give sub-agents absolute checkout paths and explicit file scopes; they work only there and never create, select, or reuse worktrees independently.

## 2. Committing, parking, pushing, and deploying

Existing Git approval requirements still apply. When committing is authorized, commit and push the task branch.

- **Decision-gated feature parking:** When a task does not qualify for `staging` under the global release-lane rule, commit and push it only to its remote feature branch (`origin/<task-branch>`) as pseudo-staging, record the remote branch name and open decisions in `TODO.md` or the effort plan, and report the work as parked (not merged to `staging`). Once those decisions clear, integrate the branch into `staging` normally.
- **Release-ready `push` and `deploy`:** For release-ready work, a `push` request includes committing intended changes, integrating with the latest remote `staging`, checking the combined result, and pushing it to remote `staging`. A task-branch push alone is not completion for release-ready work; handle integration without a separate request. A `deploy` request includes that same workflow, then fast-forwarding and pushing `main`. Do not request separate authorization for these integration steps. (If a repository explicitly declares `main` as its only branch, substitute `main` for `staging`.)
- Fetch and account for the latest remote `staging` before publishing. Resolve straightforward conflicts and run the required checks on the combined result. Do not include unrelated local changes in the task's commits or deployment.
- Integration sequence: commit and push the task branch, merge remote `staging` into that branch, check the result, push the updated task branch, and publish that exact tested commit to remote `staging` using a normal, non-force push to the explicit destination `refs/heads/staging`.
- After publishing to `staging`, bring each affected original repository folder up to date with remote `staging` by fast-forwarding it. Do this only when the original folder is on `staging`, has no uncommitted or untracked changes, and can fast-forward; otherwise leave it untouched and tell the user why. This is the only change agents make to the original folders.
- If another agent advances `staging` and your push is rejected, fetch, merge, check, and retry. Investigate other push failures rather than blindly retrying. Never force-push or use a force-with-lease push to bypass concurrent updates. Ask the user when resolving a conflict requires choosing between different intended behaviors.
- For `deploy` only, fast-forward and push `main` to the exact tested commit successfully published to `staging`. Do not accidentally deploy a newer, untested commit by using a moving branch reference. From a task worktree, use the explicit remote destination `refs/heads/main` without switching or updating a branch checked out in another worktree. Stop and report if `main` cannot fast-forward. Preserve existing Git hooks and the rules about hosted repository checks and platform deployment commands.
- For cross-repository work, verify the participating changes together and report any partially completed publication. Separate repository pushes are not atomic.

## 3. Finishing and cleanup

Clean up your own local task without asking once all of its commits are pushed (either integrated into remote `staging` / `main` for published work, or pushed to its remote feature branch and recorded in `TODO.md` or the effort plan for parked decision-gated work) and its worktrees have no uncommitted changes.

1. Check ignored and local-only files for anything worth keeping first.
2. OpenCode keeps a loaded location, with its own MCP server processes running inside the folder, for every directory a session has worked in; on Windows those processes stop the folder from being deleted. Before removing each worktree, evict its location and confirm it is no longer listed:
   ```bash
   opencode api delete "/api/debug/location?location[directory]=<URL-encoded absolute worktree path>"
   opencode api get /api/debug/location
   ```
3. Remove each worktree with `git worktree remove` rather than deleting folders directly.
4. For published work (merged to `staging` or `main`), delete the task branch locally and on the remote. For parked decision-gated work, delete only the local branch ref if no longer needed and **keep the remote feature branch** until it is integrated or abandoned.
5. Remove the task folder and its `owner.json` (if present).

If any of those conditions fail, keep the worktree and tell the user what remains.
