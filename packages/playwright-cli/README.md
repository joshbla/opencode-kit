# `@opencode-kit/playwright-cli`

A launcher for a pinned [`@playwright/cli`](https://www.npmjs.com/package/@playwright/cli) that lets several OpenCode agents automate browsers at once without interfering with each other. Commands and options pass through to the Playwright CLI.

```sh
opencode-playwright-cli open https://example.com
opencode-playwright-cli snapshot
opencode-playwright-cli close
```

The npm package installs the command as `opencode-playwright-cli`, because `@playwright/cli` itself installs `playwright-cli`. The plain `playwright-cli` command from npm runs without anything described below. From a source checkout, run `node packages/playwright-cli/cli.ts` instead.

Run it from an OpenCode agent shell: it requires `OPENCODE_SESSION_ID`, which OpenCode sets there. The default browser must be installed in Playwright's standard browser cache; the CLI's `install-browser` command does that.

## What it adds

- **A browser session per agent.** The OpenCode session ID becomes the Playwright CLI session name. An explicit `-s` or `--session` still wins.
- **One command at a time per session.** Parallel calls to the same session wait for each other, for up to two minutes. Locks left by processes that have exited are reclaimed.
- **Output outside the project.** Snapshots and screenshots go to `~/.local/share/opencode/browser-output/playwright-cli/<session>/`.
- **Isolated browser by default.** `open` uses Playwright's Chromium build rather than the installed Chrome. `--browser`, `--config` or `PLAYWRIGHT_MCP_BROWSER` override this.
- **60 FPS video.** `video-start` records at 60 FPS unless `--fps` is given.
- **Shorter output.** Generated Playwright code is not echoed unless `PLAYWRIGHT_MCP_CODEGEN` is set.
- **Checked device names.** `--device` ignores case, and an unknown name fails with suggestions instead of silently opening a desktop window.
- **`--real-ua`.** Optional flag that presents the ordinary Chrome user agent for the launched browser's version instead of `HeadlessChrome`. Use it only on sites you are permitted to automate.

## Verification

```sh
npm test
npm run typecheck
```
