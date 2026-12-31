# V2 cache-miss note

When a model request in a main conversation loses its prompt cache, this package adds a note to the chat so the user can see it then and scroll back to it later:

> Cache miss (OpenCode local plugin): A model request re-sent about 146,000 tokens of this conversation without using the prompt cache. Likely cause: 1 hour 12 minutes passed since the previous request. This note is for the user; no action is needed.

Desktop collapses the note under an "Updates" heading and shows only its label, so the label carries the essentials on its own, for example `Cache miss on reply above · 146k tokens · 1 hour 12 minutes pause`. Causes in the label are short forms (`system update`, `model change`, `agent change`, `<duration> pause`, or `cause unknown`); the note text keeps the full detail. "Reply above" is accurate because the note always follows the request that missed, even when it appears only once the next message is sent (see Delivery). Notes pending from before labels described the miss keep the plain `Cache miss` label.

A plugin has no supported way to show a toast or pop-up, and the terminal interface's toasts disappear. A note in the chat is visible, persistent and kept by replays and moves. The model also sees it; the closing sentence keeps it from acting on it. The note is added to the end of the conversation, so it does not invalidate the cache itself.

## Detection

Each completed request is compared with the one before it in the same session, after the latest completed compaction. It counts as a miss when it read less than half of the previous request's prompt (normalized `input + cache.read + cache.write`) from the cache, leaving at least 20,000 tokens uncached. A session's first request and the first request after a compaction have nothing to compare with. Requests without usage, such as unfinished ones, are skipped.

The note names every likely cause it can find between the two requests:

- a system update in the history, quoted by its first sentence. V2 adds these when tools, instructions, skills or the date change; the tool and Code Mode catalog changes regularly coincide with misses on Claude routes.
- a model or reasoning-level change (`providerID/model (variant)`), since either can start a separate prompt cache.
- an agent change.
- a pause since the previous request finished that is long enough for that request's model to have lost its cache, from 5 to 55 minutes depending on the model (`missPauseSeconds` in `@opencode-kit/core/model-policy`). A shorter pause is not blamed.

Otherwise it says the cause is unknown. Provider-side eviction, an OpenRouter request served by a different upstream, and a proxy rebuilding a conversation after a restart all look like this.

[Gemini lead](../gemini-lead/README.md#usage-and-the-prompt-cache) steps do not map one to one to model requests, so four rules apply to them:

- A step without a request records zeros and is skipped.
- A step whose cache split could not be read records its total as uncached input and no output. It is skipped too; compared, it would look like a complete miss. The pause still counts from it, since it used the cache.
- A step with several requests records their average cached share at the size of the last one. That cannot turn hits into a miss while the context grows, but a miss followed by hits in the same step can go unreported.
- Antigravity compacts a chat without an entry in OpenCode's history. A context more than a tenth smaller than the previous one is taken as that and sets a new baseline. A compaction that frees less can still be reported as a miss.

Only root sessions are tracked; subagent transcripts are rarely read. A session the plugin sees for the first time records its latest request as a baseline without a note, so history from before installation is never reported.

For example, suppose the previous request had a 150,000-token prompt. A next request that reads 4,000 tokens from the cache and sends 148,000 uncached is a miss. One that reads 140,000 and sends 12,000 uncached is not. After a 30,000-token prompt, a request that reads nothing but sends only 15,000 uncached tokens stays below the 20,000-token minimum and gets no note.

## Delivery

Usage is known only after a request finishes, so detection runs when V2 prepares the next model request (`session` `context` hook) and when a new steering prompt arrives (`session` `prompt` hook). Notes are saved through native `session.synthetic` (`resume: false`, default steer delivery, description set to the label above) at the same points as the context checkpoint, where another model request is already certain:

- after a tool call completes (`tool` `execute.after`), reaching the next step of the same turn; or
- with a new steering prompt, placed just ahead of it.

A miss on a request that ended its turn is therefore shown just ahead of the user's next message. Saving it at the end of the turn would make V2 run an extra step in which the model replies to the note. Queued prompts are skipped for the reason given in the context checkpoint README.

## Durability

Native plugin storage holds `cache-miss/<sessionID>` records, scoped to plugin `local.cache-miss`: the latest request already compared and any notes waiting to be saved, each with a pre-allocated message ID. Native admission is idempotent per message ID, so a save retried after a failure never duplicates a note, and pending notes survive a service restart. Storage, history and save failures leave the request unchanged and warn once per session per plugin instance.

## Configuration and verification

Add the package directory to the OpenCode plugin list:

```json
"file:///<repository>/packages/cache-miss"
```

```sh
npm test
npm run typecheck
```

These public repository checks cover the package test suite and TypeScript types.

## Pinned API evidence

Same native APIs as the [context checkpoint](../compaction/context-checkpoint/README.md#pinned-api-evidence): the `context`, `prompt` and tool `execute.after` hooks, native `context`, `get` and `synthetic` session operations, and persistent plugin storage. History entry shapes (`assistant` model/agent/time/tokens, `system`, `compaction`) are from the installed `@opencode/client` generated types.
