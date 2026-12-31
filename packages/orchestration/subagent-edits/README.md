# Subagent edit list (`subagent-edits`)

OpenCode V2 plugin that appends the files modified through edit tools by configured sub-agents to their native reports in the parent's model context:

```text
<background-result kind="subagent" sessionID="ses_..." state="completed">
Fixed the login redirect. Tests pass.

Files edited through edit tools (system-recorded; shell changes are not included):
  .worktrees/login-fix/app/src/auth/login.ts
  .worktrees/login-fix/app/src/auth/session.ts
</background-result>
```

## Behavior

- Enriches reports from agents listed in the plugin's `agents` option, leaving read-only reports and reports that already contain the heading unchanged.
- Recognizes native `<background-result kind="subagent" ...>` envelopes as well as legacy `<subagent>` reports; shell background-result envelopes are ignored.
- Because native reports do not pass through a transform hook, enrichment runs in the parent's `context` and `generate` hooks without mutating stored history or emitting extra messages.
- Each report's bounded file list is frozen in plugin storage under `report-edits/<parent>/<message>` on first observation so subsequent ordinary and transient requests preserve an identical prompt prefix even if the child is later compacted or deleted.

## Source and limits

- File paths are collected from completed `edit`, `write`, `patch`, and `apply_patch` calls (as well as historical `antigravity_edit_file`/`antigravity_write_file` calls) occurring after the latest delegation/recall prompt and before the report's creation timestamp. Later recalled work cannot leak into earlier reports.
- Paths inside the child's working directory are formatted relative to it; external paths remain absolute.
- Changes made via shell commands (formatters, scripts, package installs, `sed`) are not recorded; the appended heading notes this explicitly.
- If the delegation prompt is no longer present in the child's history (for example after compaction), no list is appended rather than a partial one.
- History lookup failures fail open, leave the report unchanged, and warn once per child session.

## Configuration

Register the plugin with an explicit non-empty `agents` array (the plugin refuses to load without one):

```json
["file:///path/to/packages/orchestration/subagent-edits", {
  "agents": ["worker-a", "worker-light"]
}]
```
