# Desktop Context Gauge Override

Desktop `plugins-override/context` override for OpenCode 2.7.0. Upstream fix belongs in OpenCode (`scan_usage_range` in Desktop and `lastAssistantWithUsage` in the TUI client).

## Symptom

In Gemini lead chats (and any other chat where an assistant step finishes with an all-zero token record), Desktop's header context ring, token counter, compact usage popover, and Context tab title ring drop to `0` / `0%` for much of a busy turn. The Gemini lead emits one all-zero step per follow-on tool call in a response (and for quiet finishes) because no new model request occurred in those steps; OpenCode turns missing usage into an all-zero `tokens` object, and Desktop 2.6.7's `scan_usage_range` stops at the latest assistant step that has any `tokens` object at all, including all zeros.

## Why a Desktop `plugins-override`

Two plugin-side workarounds were ruled out: copying context size onto zero-request steps inflates session token totals (`SessionTable` and `SessionStats` sum every `Step.Ended` token record), and merging sequential tool calls into one step delays delivery of steers and notes until the whole response finishes.

In OpenCode Desktop 2.6.7:

- The header context ring is drawn natively in Rust (`shell/view/header/plugins/context.rs`) only while plugin `context` is `Tier::Bundled` or `Tier::Dev` and registers no `session.header` slot (`compute_native_enabled` in `shell/view/header/plugins.rs`).
- A server-delivered package plugin (`Tier::Package` via `./gui-experimental`) cannot shadow built-in `context` (`adopt_one` refuses built-in ID collisions and keeps the bundled entry first), and a separate plugin ID cannot suppress the native ring (stable Desktop also hides healthy built-in switches, and disabling `context` would lose the Context side tab).
- Installing a `Tier::Override` folder at `<config>/plugins-override/context` replaces the bundled `context` plugin, automatically suppresses the native Rust ring (`eligible_tier = false`), preserves the Context side tab (`panel: main`), raw context dialog (`dialog: raw`), and compact popover (`popover: usage`), and supplies a JS `session.header` slot at order `10` (the native slot position, before `details` at `20`).

## How it works

`packages/context-gauge/gui/` pairs the modified `init.js` and `indicator.js` (plus `plugin.toml` targeting contract `1.23` and `id = "context"`) with the 2.6.7 Context tab modules (`tab.js`, `analyze.js`, `tab_charts.js`, `tab_ledger.js`, `tab_shared.js`, `sprites.js`, `palette.js`, `json.js`, `export.js`, `raw_modal.js`, `raw_modal_views.js`), `locales/en.json`, and the upstream MIT `LICENSE` (Copyright 2026 Anomaly).

For every session (not only Gemini lead chats):

- When `session.usage` already has a non-zero token total, `indicator.js` renders it directly with zero extra HTTP calls and caches that reading per `(serverId, sessionId)`.
- When `session.usage` is `null`/`undefined` (empty session or post-compaction window), any cached reading and pending retries are cleared.
- When `session.usage` is present with all-zero tokens, `indicator.js` holds the last positive reading when one is already known (or shows `—` while awaiting the first answer on a cold open) and scans backward through `GET /api/session/:id/message?order=desc&limit=50` (following `cursor.next` up to 10 pages, targeting `session.serverId`).
  - Scans are deduplicated by `(serverId, sessionId, usageMessageId)` so unrelated `messagesVersion` ticks (inbox activity, message completion updates) do not re-fetch history.
  - Scanning starts at `session.usageMessageId`, skipping newer messages so staged reverts (`Undo`) are respected.
  - Scanning distinguishes confirmed empty history (start of history reached with boundary seen -> `0`), completed compaction (`—`, clearing stale pre-compaction cache), and incomplete scans (page budget exhausted or boundary not found -> preserves an existing positive reading or shows `—` on cold open instead of committing a false `0`).
  - If a newer zero-step boundary arrives while an earlier scan is in flight, the older scan's result is discarded on completion so it cannot overwrite the display with a discarded or pre-compaction count.
  - Transient request failures retry with bounded exponential backoff (1 s, 2 s, 4 s, 8 s; up to 4 attempts) and also reset on `Server.Connected(true)`.
  - All three surfaces (`session.header` ring/count/cost, compact `usage` popover, and Context tab title ring) read the same resolved usage.

### Known differences and limitations

- **Desktop auto-updates:** The installer's version check runs only when repository tests or install/check commands run. Desktop updates itself automatically in the background and will keep loading an already-installed `<config>/plugins-override/context` across newer 1.x plugin-contract releases — silently retaining the vendored Context tab and continuing to suppress Desktop's native ring even after upstream fixes `scan_usage_range`.
- **Visual/behavior differences from the native Rust ring:** No rolling odometer digit animation on the header numbers (the JS contract draws plain tabular text). On a completed compaction with no subsequent assistant step (`session.usage == null`), the wide header shows `0` rather than `—` because the GUI `Session` record does not distinguish `Empty` from `Compacted` when `usage` is absent; once a zero-token step follows a compaction, the backward scan detects the compaction and shows `—`.
- **Locale:** Only `locales/en.json` is bundled with the override; Desktop falls back to English for other UI locales.
- **TUI:** The TUI counter (`packages/client/src/solid/usage.ts`) is unaffected by Desktop overrides and still reads `0` on all-zero steps.

## Installing and checking

`packages/context-gauge` is **not** registered as a package plugin (package plugins cannot override built-in IDs). Instead, install it from the published original checkout into Desktop's `plugins-override/context` folder:

```bash
node packages/context-gauge/installer.ts install
node packages/context-gauge/installer.ts check
node packages/context-gauge/installer.ts uninstall
```

The installer writes a `.opencode-context-gauge-override` marker inside the target folder and refuses to overwrite or delete any nonempty directory that lacks it (preventing accidental removal of an unrelated folder or a third-party `context` override). It checks again once the folder is moved aside, and puts it back instead of deleting it if the marker is gone or anything was added or changed meanwhile. `--check` and `--remove` work as other names for `check` and `uninstall`.

The files are first written to a hidden folder beside the target and then renamed into place, so a failed install leaves the previous copy as it was. If Windows reports the files as in use, close OpenCode Desktop completely and try again.

The installer and checker compare the installed OpenCode with the pinned version on macOS, Windows and Linux. They look in Desktop's usual place, then on `PATH`; `V2_TEST_APP_PATH` (the app's folder or its CLI program) or `V2_TEST_BINARY_PATH` names another installation. A different version is refused. The version is reported as **unverified** when no OpenCode CLI can be found or read, or when `--target` names a folder other than the default one below.

Default target paths (stable Desktop channel; pass `--target <dir>` for other channels or scratch checks):

- macOS: `<home>/Library/Application Support/rune-opencode.stable/plugins-override/context`
- Windows: `%APPDATA%\rune-opencode.stable\plugins-override\context`
- Linux: `$XDG_CONFIG_HOME/rune-opencode.stable/plugins-override/context` (or `<home>/.config/...`)

After installing, **restart Desktop** (no background service restart is needed; the override runs entirely in Desktop's window host) and accept Desktop's one-time `plugins-override` trust prompt. Any later edit to the override files changes their SHA-256 and triggers the trust prompt again on reload.

## Offline verification

From the public repository root, validate with:

```sh
npm test
npm run typecheck
```

To exercise the installer directly, use the `install`, `check` and `uninstall`
commands above. The checker reports the OpenCode version as unverified when it
cannot inspect the installed app.

## Removal and updates

The installer reads its OpenCode pin from the package compatibility metadata. On an OpenCode upgrade:

- **If upstream fixed `scan_usage_range`:** run `node packages/context-gauge/installer.ts uninstall`, restart Desktop, and remove the package override and its documentation.
- **If still unfixed:** keep the package compatibility pin. Desktop supports older minor plugin contracts (`1.x`), so refresh the vendored Context tab modules or `contract` in `plugin.toml` only when an upstream Context API or tab change requires it; otherwise rerun the installer only if package files changed.
