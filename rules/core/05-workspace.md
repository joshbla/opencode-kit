---
scope: all
---
## Concurrent work

Never edit original checkouts. Each editing task gets a fresh worktree and task branch under `.worktrees/<task-name>/` at the coordination root (standalone original or declared shared workspace root). Never commit credentials or share build/dependency directories. Load `task-worktree` before creation, commit, push, deployment, original fast-forward or cleanup; follow it for integration or parking.

Require `owner.json` and tracking in root `TODO.md` or a linked plan only for delegated or multi-session work. Solo edits committed, pushed and cleaned up that session still use a fresh worktree but skip ownership files and throwaway entries.
