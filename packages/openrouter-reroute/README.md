# `@opencode-kit/openrouter-reroute`

An OpenCode V2 plugin that adds `/reroute`, for when an OpenRouter conversation is stuck on a slow or failing upstream provider. It gives the conversation a new OpenRouter session key, so OpenRouter can choose an upstream afresh instead of staying with the previous one. It does not select or exclude a particular upstream.

## Usage

Stop the current response, then run `/reroute`. It takes no arguments.

- **The last turn was stopped or failed:** the turn is undone, including its file changes, and your last message is sent again with its original attachments, agents and skills under the new key.
- **The last turn finished:** nothing is resent. The new key applies from your next message.

The new key can cost a prompt-cache miss. Keys are kept in memory and are forgotten when the OpenCode service restarts.

## Limits

- Only main conversations using an OpenRouter provider qualify.
- The conversation must be idle, with no queued inputs and no pending undo.
- A stopped turn is retried only with the agent and model it started with.
- If a skill used by the message has changed since, the retry is refused; send the message again yourself.

Errors appear in the chat as a `Reroute failed` panel.

## Configuration

```json
["file:///<checkout>/packages/openrouter-reroute", {
  "providers": ["openrouter"],
  "server": { "registrationFile": "<absolute path to the V2 service registration file>" }
}]
```

- `providers`: the OpenCode provider IDs that route through OpenRouter. When omitted, the plugin uses the IDs another plugin registered through `@opencode-kit/core/capabilities`, or `openrouter` if there are none.
- `server`: required connection to the local OpenCode service, with the same forms as [move-session](../move-session/README.md#configuration).

## Verification

```sh
npm test
npm run typecheck
```
