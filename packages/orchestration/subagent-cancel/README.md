# Subagent cancel (`subagent-cancel`)

OpenCode V2 plugin that adds a `subagent_cancel` tool. Given the `ses_...` session ID returned by the native `subagent` tool, an orchestrator can immediately interrupt a running direct child that has looped, gone off course, or become unnecessary.

Users can also stop sub-agents manually from the background activity popover in Desktop or via `ctrl+d` in the TUI Subagents tab.

## Behavior and limits

- **Direct children only:** Only direct children of the calling session (`parentID === caller`) can be cancelled; unrelated sessions, the caller itself, and grandchildren are refused without side effects. Unknown IDs return OpenCode's not-found error.
- **Immediate interruption:** Cancelling interrupts the in-flight run immediately rather than waiting for a graceful boundary. A background run emits a `state="cancelled"` notice.
- **Resumable history:** The session and its recorded history remain intact; the caller can still send a follow-up via `subagent` with the same `sessionID` to start a new run.
- **Retention compatibility:** Existing keep-warm decisions survive cancellation. See [`subagent-keep` coverage and cancellation](../subagent-keep/README.md#coverage-and-cancellation).
- **Idle children:** Cancelling a child that is not currently running reports that nothing was cancelled.
- **Availability:** Registered for all agents, though only agents that spawn sub-agents have children to cancel.

## Configuration

```json
"file:///path/to/packages/orchestration/subagent-cancel"
```
