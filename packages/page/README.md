# `@opencode-kit/page`

OpenCode V2 plugin that adds a `page` tool so agents can alert the user through Pushover—and optionally a macOS Notification Center banner—when human input or intervention is needed and the user may be away from the screen.

## Design

For one-shot macOS banners, set `desktopOnly: true` and `desktop: true` together. This mode needs the notifier and notification permission. It skips phone credentials, Pushover, emergency records, repeats and cancellation hooks. A failed banner is a delivery error. Existing phone configurations keep their behavior. A switch to desktop-only leaves any previous phone emergency to be acknowledged in Pushover.

Only the active agent knows what waiting costs, so the agent chooses an urgency level and provides a single-line reason that can be triaged from a lock screen. Sub-agent roles should deny `page` in their agent permission configuration so child agents escalate to their orchestrator instead of paging the user directly.

## Urgency levels

| Level | Meaning | Pushover priority |
| --- | --- | --- |
| `soon` | Helpful if the user responds within a few minutes | `0` (normal) |
| `issue` | A real problem to inspect promptly | `1` (high / time-sensitive) |
| `blocker` | Work is fully stopped, or waiting risks real harm | `2` (emergency) |

### Emergency handling and reply cancellation

- An emergency (`blocker`) repeats every 120 seconds until acknowledged in Pushover, for up to one hour, tagged with the root conversation ID.
- Each pending emergency is stored as its own file in `stateDir` (named by root conversation ID and timestamp) before sending, so cancellation survives plugin reloads and service restarts without cross-project overwrites. If Pushover refuses the send (4xx), the record is removed immediately.
- When a user prompt arrives in a root conversation with an unexpired emergency record, the plugin cancels that tag in Pushover in the background. Sub-agent prompts and automation prompts (`metadata.automation`) do not cancel emergencies.
- Blocker sends and reply cancellations are serialized per root conversation so an in-flight cancel cannot cancel a newer emergency and a reply stops a queued blocker. Failed cancels keep the record for retry on the next reply and warn via desktop banner if enabled.
- Rate limit: at most one emergency per root conversation every 30 minutes; additional `blocker` calls during that window are downgraded to `issue` (high priority) until a reply cancels the emergency or the window elapses.

## Message content

- Title: `OpenCode: <level label>`
- Body: the agent's single-line reason (under 200 characters), followed by the conversation title lineage (for example `Release prep › Run migrations`).
- Because alerts travel through Pushover's servers and mobile push infrastructure, the tool description forbids code, file contents, secrets, credentials, and personal data. Note that conversation titles are included.

## Cross-plugin paging and exhaustion alerts

- Other plugins in the same service can trigger `soon` or `issue` pages (never `blocker`) via `sendPage` from `@opencode-kit/core/user-attention` without duplicating Pushover options.
- `@opencode-kit/page/notify` also exports `notifyClaudeExhaustion`, which sends a fixed-content high-priority usage-limit alert using `appTokenFile`, `userKeyFile`, and `desktop` without requiring `stateDir` or a loaded `page` tool.

## Configuration

For desktop-only delivery use `{ "desktopOnly": true, "desktop": true }`. Successful banners count as delivery for channel requests too, so they can suppress a phone alert from the host. Enable phone delivery instead if alerts must reach you away from the Mac.

For Pushover delivery register the plugin with all four options:

```json
["file:///path/to/packages/page", {
  "appTokenFile": "/path/to/secrets/pushover-app-token",
  "userKeyFile": "/path/to/secrets/pushover-user-key",
  "desktop": true,
  "stateDir": "/path/to/state/opencode/page-emergencies"
}]
```

- `appTokenFile` (required, absolute path): file containing your Pushover application API token (read on each send).
- `userKeyFile` (required, absolute path): file containing your Pushover user key (read on each send).
- `desktop` (required, boolean): enables or disables optional macOS Notification Center banners. Set `false` on Linux, Windows, or headless hosts.
- `stateDir` (required, absolute path): directory holding pending emergency records; expired records are swept at startup.

## Optional macOS desktop banners

When `desktop` is `true` on macOS, banners are posted via a dedicated notifier bundle at `~/Applications/OpenCode Pages.app` (bundle ID `local.opencode.pages`, built around `terminal-notifier` so macOS shows the OpenCode icon and clicking the banner activates `ai.opencode.desktop`).

- A newer banner for the same root conversation replaces the older one via `-group`.
- Built-in macOS alert sounds scale with severity (`Glass` for `soon`, `Hero` for `issue`, and amplified `Sosumi` via `afplay` beside a silent banner for `blocker`), respecting system output volume and mute.
- A failed or unavailable banner never fails Pushover delivery.

## Recommended mobile notification settings

For reliable emergency alerts on iOS/Android:

- Disable notification summaries and scheduled delivery for Pushover so alerts arrive immediately.
- Keep Pushover out of Do Not Disturb / Sleep Focus allowlists while enabling Critical Alerts in the Pushover app for emergency priority, so only `blocker` pages break through Focus modes and silent switches.
