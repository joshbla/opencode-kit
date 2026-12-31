# `@opencode-kit/machine-status`

A command that prints one fresh snapshot of machine load and process memory, so an agent or a person can decide whether there is room for heavy work. It does not need a running OpenCode service.

```sh
node packages/machine-status/cli.ts
```

It takes no arguments.

## Output

- **Memory:** pressure, available memory, swap and paging on macOS and Linux; available memory, commit and pagefile on Windows.
- **CPU:** busy percentage over about one second, run queue per core and load average, plus pressure stall information (PSI) on Linux.
- **Process memory by category:** OpenCode service, browsers, builds and tests, dev servers, MCP servers and others, split into agent, other and unattributed.
- **Process memory by OpenCode session:** grouped by the `OPENCODE_SESSION_ID` in each process's environment. Only that value is extracted.

On Windows, process memory is listed by name only, without categories or sessions.

Collection has an overall deadline of 3.5 seconds. A reading that times out or fails is named in the output instead of being reported as healthy.

## macOS helpers

Two prebuilt helpers from [`machine-guard`](../machine-guard/README.md) improve the macOS readings. Build them once, with Xcode Command Line Tools installed:

```sh
node --input-type=module -e 'import { buildFootprintHelper } from "@opencode-kit/machine-guard/footprint"; await buildFootprintHelper()'
node --input-type=module -e 'import { buildDarwinHelper } from "@opencode-kit/machine-guard/process-scan"; await buildDarwinHelper()'
```

The first reports physical footprint instead of RSS, which omits swapped pages. The second is required for the per-session breakdown.

Managed installations can build and verify both helpers through `oc-sync apply`.

## Library use

`collectMachineStatus()` returns the structured report and `formatMachineStatus(report)` renders it as text.

## Verification

```sh
npm test
npm run typecheck
```
