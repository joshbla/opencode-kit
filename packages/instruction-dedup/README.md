# V2 instruction dedup

When an agent reads a file, OpenCode also loads any `AGENTS.md` above it that the chat has not loaded from that path. It compares paths, not content, so the first read inside a task worktree sends the worktree's copy of instructions the model already has. This package removes such copies from each model request.

It also shortens repeated MCP guidance. Two MCP servers on the same backend, such as one service signed in to two accounts, otherwise send identical instructions and skill descriptions twice in every request.

## Behavior

- **Generated instructions:** before comparing files, the plugin projects complete version-1 documents identified by `<!-- opencode:instructions version="1" -->`. Root sessions receive `all` and `primary` fragments. Children at any depth receive `all` and `subagent`. The path header stays; generated comments and fences disappear. Ordinary files, malformed documents and partial update diffs pass through without projection. This applies to system sources, trusted read-time copies and complete documents in recognized system updates.
- **Metadata:** the plugin rebuilds the visible system text and `metadata.experimental.instructions` together. Gemini lead reads the individual sources from that list. A system part whose text and sources already disagree is left alone.
- **Quoted examples:** each `{ key, text }` source can group several files, global first. Without individual paths, projection stops at the first ordinary or malformed file. If the remaining text contains fragment markers, the plugin keeps it together so a quoted `Instructions from:` header cannot expose an example to projection. Read-time messages supply explicit paths, so each unambiguous file can be projected independently.
- **Read-time copies:** a file whose content already appears earlier in the request is removed. A message that loaded several files keeps the new ones, and disappears only when every file in it is a copy. Of two identical read-time files, the first stays.
- **Copies inside the system prompt:** a chat opened in a worktree nested in its repository loads both files at the start. The first stays; the other becomes one line naming it, if that is shorter. The path stays because OpenCode may later send a diff against it.
- **MCP server instructions:** when a later `<server>` entry has the same instructions as an earlier one, its body becomes one line naming the earlier server. The entry and its line saying how to call `tools["<server>"]` stay. The comparison ignores only each server's own `tools["<server>"]` reference.
- **MCP skills:** when a later `<server>:<skill>` entry in the skill list has the same skill name and description as an earlier server's, its description becomes a pointer to that ID. Its ID and name stay, so it can still be loaded. OpenCode uses the ID as an MCP skill's name, so names are compared without the server prefix. Skills whose ID has no `:` are never touched. The list is sorted by ID, so `docs_server_secondary:` entries come before `docs_server:` ones and keep the full text.
- **MCP servers connected during a chat:** OpenCode announces them in a system message in the same format, which is shortened the same way. Each announcement is handled on its own.
- **Different content is always kept.** Only line endings and trailing whitespace are ignored in the comparison.
- **After an instruction update:** when OpenCode announces changed, added or removed instructions, earlier text no longer counts as already given, so a later copy of it is kept once.
- **Everything else is untouched.** MCP guidance is recognized in the system prompt by OpenCode's `core/mcp-guidance` and `core/skill-guidance` source keys. A read-time message qualifies only if it carries OpenCode's `metadata.instruction.paths` and its text is exactly the matching `Instructions from: <path>` blocks. If a file quotes one of those headers so that the boundary is ambiguous, the message is left alone.

The stored chat history keeps every copy, so transcripts are unchanged and removing the package restores the original requests.

## Prompt cache

The first `context`, `compaction` or `generate` hook for a session shares one pending lookup with concurrent hooks. A saved `scope/<sessionID>` wins. A failed storage read or invalid value emits a warning and fixes the session at `full` in memory without replacing the saved decision. Only an absent key or unavailable storage API permits a session lookup by `parentID`. A failed lookup, malformed session or ID mismatch selects `full`, preserving the original document including fences.

Before saving `primary`, `subagent` or `full`, the plugin checks the key again and adopts any decision saved during lookup. Instances sharing the module serialize this check and write per session. The storage API has no atomic conditional write across processes. A failed write emits a warning and leaves the decision in memory for the lifetime of the plugin instance. Reload stability requires working storage.

All three hooks reuse that scope across turns and model switches. Duplicate detection starts fresh on each request and depends only on preceding content, preserving an unchanged history prefix as the chat grows. Enabling or removing the plugin can change the prefix of open chats and cost a cache miss.

## Limits

- A server connected in a later message than its twin is announced in full, because an earlier entry may have been changed or withdrawn by then.
- If the first server's instructions later change or it disconnects, the pointer still refers to its original entry, which stays in the request.
- MCP tools need no shortening: Code Mode lists each MCP server by name only, without tool descriptions, and tools are found through `search`. Servers set to `codemode: false` send their own tool definitions, which are left whole.
- If instructions change after a copy was removed, the model sees only the update, not that the removed copy still has the old text. Keeping it would need a cache-breaking edit to an earlier message.
- OpenCode's compaction can choose a removed message as the start of the part it keeps verbatim. It then cannot find that message in the request, so the summary also covers the kept part. Nothing is lost.
- Hooks run in registration order. List this package first, so others see the shortened request. The Gemini lead in particular compares compaction requests with its earlier turns.

## Configuration and verification

List the package directory before every other plugin:

```json
"file:///<repository>/packages/instruction-dedup"
```

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.

## Source evidence

In OpenCode 2.6.7:

- `packages/core/src/mcp/instructions.ts` and `packages/core/src/skill/instructions.ts`: the format of both lists, their order and their update messages.
- `packages/core/src/plugin/mcp-skill.ts`: MCP skill IDs and names.
- `packages/core/src/codemode/catalog.ts` and `packages/core/src/tool/mcp.ts`: what the Code Mode catalog shows for MCP servers.
- `packages/core/src/session/instructions.ts`: read-time discovery, its path-only check and the message metadata.
- `packages/core/src/instruction-discovery.ts`: the block format and the wording of updates.
- `packages/core/src/session/model-request.ts`: the instructions system part, which lists each source in `metadata.experimental.instructions`, and the message metadata, which is available to hooks and stripped before sending.
