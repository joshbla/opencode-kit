# `@opencode-kit/move-session`

An OpenCode V2 plugin that adds `/move`, which moves the current conversation to another project folder. Sub-agent chats in the same folder move with it.

## Usage

- `/move` opens a picker of known project folders in the chat. An unanswered picker is withdrawn after 10 minutes, and running `/move` again replaces it.
- `/move <name or path>` moves directly when exactly one known folder matches the project name, folder name or path. Several matches open the picker with just those.

Reopen the chat in the destination project to continue.

Destinations are folders OpenCode already knows: listed projects, their worktrees, and folders used by earlier sessions of those projects. Folders that no longer exist are left out. To move to a new folder, open it in OpenCode once first.

## Limits

- Only a main conversation can be moved, and only from its current project folder.
- The conversation must be idle, with no queued inputs.
- The conversation and the destination are checked again just before the move. If something fails afterwards, the error says that the move was already admitted, so check the chat's location before retrying.
- Files are not moved or copied; only the conversation's location changes.

## Configuration

The plugin calls the local OpenCode service's HTTP API and needs an explicit connection. Point it at the service's registration file, which holds the current address and password:

```json
["file:///<checkout>/packages/move-session", {
  "server": { "registrationFile": "<absolute path to the V2 service registration file>" }
}]
```

The registration must describe the same OpenCode version and process that loaded the plugin. Alternatively, give a fixed loopback address:

```json
{ "server": { "url": "http://127.0.0.1:<port>", "auth": { "type": "none" } } }
```

For a password-protected service, use `"auth": { "type": "basic", "username": "...", "password": "..." }`. Do not commit the password.

## Verification

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.
