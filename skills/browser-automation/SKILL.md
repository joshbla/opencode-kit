---
name: browser-automation
description: Use before any browser automation, web app visual inspection, or opening pages in Playwright CLI, the built-in Desktop browser, or browser MCPs. Covers when to prefer direct fetch or Firecrawl, headless Playwright CLI defaults, 60 FPS video recording with visual_diff, built-in Desktop browser and bot-check rules, Code Mode execute timer pitfalls, and required browser cleanup.
---

# Browser automation

Use direct fetching, APIs, documentation tools, or Firecrawl for website information whenever they can meet the task. A website URL alone is not a reason to open a browser. Use a real browser when the task needs real-browser behavior, interaction, or visual inspection, such as testing an app; do not mechanically try every other tool when its limitations are already known.

## Default: headless Playwright CLI

The default for all browser work, including testing web apps, is a headless browser driven by the Playwright CLI (`playwright-cli` in the shell). It runs in the background without windows, so it needs no user attention.

- The `playwright-cli` launcher defaults `open` to Playwright's isolated Chrome for Testing (`chromium`) rather than system Chrome, so headless sessions survive long multi-step flows without colliding with everyday Chrome or macOS background-app policies. Pass `--browser=<name>` explicitly only when you specifically need another engine.
- `run-code` suppresses the echoed script block by default (`PLAYWRIGHT_MCP_CODEGEN=none`) while preserving normal results, errors, `--raw`, and `--json`.
- The launcher isolates each OpenCode session, including each sub-agent. Never pass `-s=` or set a session name. A per-session lock serializes calls to protect the daemon socket and recordings. Avoid parallel `open` calls: each restarts the browser. Use `goto` or `tab-new` instead.
- For an ordinary browser identity, `playwright-cli open --real-ua <url>` sends installed Chrome's normal user agent instead of `HeadlessChrome`. This applies only at launch; close and reopen to change it.
- Check the page visually by saving a screenshot and reading the image file.
- For animations, loading states, transitions, or brief flickers and glitches that screenshots or ~1 FPS video sampling would miss, record the flow and scan it with `visual_diff` (see below).
- For uploads in `run-code`, use `await page.locator('input[type=file]').setInputFiles(path)` on the intended input. Clicking the upload button can leave the script waiting on a file chooser.
- Emulate phones and other screen sizes with `open --device` or `--mobile`, or with `resize`. The launcher matches device names case-insensitively and rejects unknown names.
- Keep using the same browser for the task rather than reopening it, and keep it isolated from everyday browsers and profiles.
- Never pass `--headed` unless the user asks to watch the browser.
- Keep automated playback silent unless the user asks to hear it. Headless browsers can play ads even when the target video is muted. Mute the isolated browser at launch (Chromium `--mute-audio`, Firefox preference `media.volume_scale` set to `"0.0"`), never the computer.
- It refuses `file:` URLs. To preview a local HTML file, serve its folder on a free port (for example `python3 -m http.server <port> --bind 127.0.0.1`), open the `http://127.0.0.1` URL, and stop the server afterwards.

## Video recording and `visual_diff`

- **60 FPS default:** Both the `playwright-cli` launcher (`video-start`, injecting `--fps 60` unless `--fps` is passed explicitly) and `window_capture` default to 60 FPS (bounded by `maxFps`). That matches headless Chromium's 60 Hz virtual compositor as well as macOS ScreenCaptureKit and Windows Graphics Capture's compositor-pushed delivery — staying cheap during static stretches and catching 16.7 ms single-frame paints when capture is not starved, though compositor timing or dropped frames can still miss a frame. For generalized sources animating faster than 60 Hz (such as 120 Hz displays) or at non-60 Hz cadences, capture remains bounded by the 60 FPS ceiling unless raised, and `visual_diff` scans 100% of whatever frames were captured.
- **Match the viewport size:** Always pass `--size <W>x<H>` matching the browser viewport on `playwright-cli video-start` (Playwright defaults to fitting `800×800`, which downscales larger viewports).
- **Scan `.webm` directly:** Pass the raw `.webm` from `playwright-cli video-start` straight into `visual_diff` — no `.mp4` conversion is needed — then inspect the extracted PNGs with `read`.
- **Keep clips short and unthrottled:** Frame recordings tightly around the transitions or loading states being checked. Avoid artificial CPU or network throttling by default unless reproducing a specific slow-device or slow-network bug.
- **Read `FPS average` by source:** Follow the shared machine-load rules before running parallel recordings, and read `visual_diff`'s reported `FPS average` (`avg_frame_rate`) by capture source: Playwright writes a constant-rate `.webm` that duplicates frames across gaps (so `60 FPS` confirms the setting rather than proving zero CPU drops — also watch for uneven motion and re-record with more headroom if load was high), whereas `window_capture` naturally reports lower whole-clip averages across static holds.

## Built-in Desktop browser and bot checks

Use the built-in Desktop browser (the Code Mode `browser` tools, which open tabs in the Review pane) only when the user asks to see something there or to work in it themselves, such as signing in.

- If a page needs the user's login or shows a human-verification check (such as Cloudflare's "Verify you are human"), tell the user and ask how they want to handle it rather than trying to get past it or opening the Review pane on your own.
- An invisible bot check, such as Cloudflare Turnstile, can reject a headless browser with no visible challenge, typically as a "verification failed" error in the app. On the user's own sites, present an ordinary browser identity instead of headless (for example via `playwright-cli open --real-ua`, or any project-configured automation route). On other sites, ask first.
- Preview files in the Review pane only when asked.
- When you do use the built-in Desktop browser, close the tabs you opened once finished unless the user is still using them.
- Its screenshots fail unless the user is viewing the tab; if one fails, switch the Review pane to that tab and retry once.

## Code Mode timer pitfall

Code Mode has no timers, and an `execute` call runs until something it awaits settles. Never improvise a pause there, such as `await new Promise(r => r)`: it never resolves and hangs the session until cancelled. To wait for a page to change, use `browser.wait` with an explicit timeout. If an `execute` call hangs, check your own script for a never-settling await before blaming the dev server or environment.

## Other browser MCPs

- Use the Playwright Firefox MCP only when a bug report suggests a browser-specific problem that needs a non-Chromium check. Ordinary code changes do not need cross-browser verification.
- Use Playwright Chrome or Chrome DevTools MCPs only for an explicit requirement the Playwright CLI cannot meet, and explain that reason before launching them.
- Use the Safari MCP (the `safari` tools) only when the task needs real Safari, such as a Safari-specific bug or a check the user asks for in Safari; it opens a visible window. Its `screenshot` saves a PNG and returns only the path; read that file to see it. Its website data is fresh and lasts only while the server runs, and it refuses untrusted certificates, so it cannot open self-signed local HTTPS. Every session in the same project directory shares its window and most of its tools act on the current tab, so do not use it while another agent there is using it (other tabs in `list_tabs` are a sign that one is).

## Cleanup

Close your browser as soon as the browser work is complete, including after an error, unless explicitly asked to leave it open: `playwright-cli close`, `browser_close` for a Playwright MCP browser, or `close_tab` on each tab you opened for the Safari MCP, which has no close-browser tool. For any other browser, closing a tab or finishing your response is not browser cleanup.

- Never use `close-all` or `kill-all`; other agents' browsers may be running.
- Where the process-ownership plugin is loaded, a browser left running after its command is recorded against your session; `processes.list` in Code Mode shows it, and `processes.close` stops it if `playwright-cli close` did not.
- If closing fails, report it and identify only the automation-owned process before attempting targeted cleanup; never quit or kill all Chrome/Firefox/Safari processes. The Safari MCP closes its own automation process when the server stops; a `Safari ... --automation` process with no `safaridriver` running is an orphan you may terminate by its process ID.
- Idle cleanup is a backstop, not a substitute for closing your browser. If idle cleanup ends a session, its cookies, logins, and unsaved state are gone; do not assume they survived a relaunch.
