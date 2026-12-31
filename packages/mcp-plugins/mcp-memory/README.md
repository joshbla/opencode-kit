# MCP memory

Makes the MCP panel's switches stick per project. Without it, a switch changes only the live connection in that folder's loaded backend; when V2 unloads the folder (by default after an hour without session activity) or the service restarts, the folder is rebuilt from configuration and only the servers enabled there come back. A later chat in the same project would then be missing servers that were switched on earlier.

## Behavior

- Switching a server on or off in the panel records that choice for the folder's project. Whenever a folder of that project is built again, the remembered choices are applied over the configured defaults, so the servers come back as they were left.
- Switching a server back to its configured default (for example turning a default-off server off again) forgets the choice; a project with no choices left has no stored record.
- A server that was switched on but fails or needs authentication still counts as on.
- The project is V2's project ID, which a repository's original checkout and its task worktrees share, so sub-agents working in worktrees get the same servers. A choice made in one loaded folder of the project is applied immediately to the project's other loaded folders. Folders outside any project are remembered per directory.
- Recording a choice rebuilds the server once in every loaded folder of the project, including the one where it was switched, so a server just switched on reconnects once. V2 loads a separate copy of the plugin per folder, so the project groups are shared through a process-wide registry. Without that rebuild, a later change made in another folder would compare equal to the stale built configuration there and not apply.
- Configuration still decides which servers exist. A remembered choice for a server that is no longer configured is ignored. Agent tool permissions are unchanged.

## How a switch is recognized

There is no plugin hook on the panel's connect/disconnect requests, so the plugin watches MCP status changes. A server is treated as switched when its live status (anything other than `disabled` counts as on) differs from what the folder was last built with. Right after a folder loads or rebuilds, statuses can still reflect the build from before the remembered choices applied, so a server's status counts only after it has once matched its current build. A switch flipped in the brief moment before that first match is ignored.

## Storage and reset

Choices live in the plugin's own V2 storage under `project/<project ID>` (or `directory/<path>`), as a map of server name to on/off; no repository or configuration files are written. To reset a project, switch its servers back to their defaults in the panel.

## Configuration and verification

No options. Add the package directory to the OpenCode plugin list:

```json
"file:///<checkout>/packages/mcp-plugins/mcp-memory"
```

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.
