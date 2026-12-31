# V2 subagent rename guard

The built-in `session_rename` tool renames any session whose ID it is given, or the caller's own session when the ID is omitted, with no ownership check. Subagents receive it too, so a subagent can retitle its own conversation or its parent's. This package rejects those calls before they run.

## Behavior

- A primary conversation is unrestricted: it can rename itself, its subagents, or another conversation the user asks about.
- A subagent can rename only sessions below it: its own subagents and theirs. Renaming itself (including by omitting the ID), its parent or any ancestor, a sibling branch, or an unrelated conversation fails with an error telling it that nothing was renamed. Its title stays the label its parent gave it when launching it.
- The check walks the target's parent chain with `session.get`. An unknown target fails with V2's not-found error. Other tools are untouched.

If your agent instructions cover conversation titles, state the same permission there so agents do not attempt calls the guard refuses.

## Delivery

A tool `execute.before` hook throws for disallowed calls; per the plugin adapter, a rejection there fails that call alone. Agents normally reach the tool through Code Mode `execute`, which fires the same hook for each inner call. The hook receives the registry ID `opencode_session_rename`, with `codemode: true`, while Code Mode uses `tools.opencode.session.rename`.

## Configuration and verification

Add the package directory to the OpenCode plugin list:

```json
"file:///<checkout>/packages/rename-guard"
```

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.
