# `@opencode-kit/machine-guard`

Two OpenCode V2 plugins that keep agents from overloading the computer they share, plus the process and memory probes behind them.

| Plugin | What it does |
| --- | --- |
| [machine-load](machine-load/README.md) | Watches memory, CPU and service responsiveness, tells agents when the machine is under pressure, and adds `machine.status` and `machine.wait`. |
| [process-ownership](process-ownership/README.md) | Records long-lived processes that agents start and asks for each to be closed or deliberately kept. Adds `processes.list`, `processes.close` and `processes.keep`. |

The plugins are independent; register either or both by directory:

```json
["file:///<checkout>/packages/machine-guard/machine-load", { "mode": "notify", "log": "<state-directory>/machine-load.jsonl" }]
```

```json
"file:///<checkout>/packages/machine-guard/process-ownership"
```

## macOS helpers

On macOS each plugin uses a small C helper, built ahead of time with Xcode Command Line Tools and verified before every use. Nothing is compiled at runtime.

```sh
node --input-type=module -e 'import { buildFootprintHelper } from "@opencode-kit/machine-guard/footprint"; await buildFootprintHelper()'
node --input-type=module -e 'import { buildDarwinHelper } from "@opencode-kit/machine-guard/process-scan"; await buildDarwinHelper()'
```

Without the first, memory is measured as RSS instead of physical footprint. Without the second, ownership tracking of local processes is off. Linux needs no helper. On Windows, machine-load works with fewer readings and process ownership is unsupported.

Managed installations can build and verify the helpers through `oc-sync apply`.

## Exports

| Path | Contents |
| --- | --- |
| `./probes` | Platform memory, CPU and process readings |
| `./footprint` | macOS physical-footprint helper: build, verification and parsing |
| `./process-scan` | Process collector and verified stop actions |
| `./process-types` | Shared process types |
| `./machine-load`, `./process-ownership` | The plugin modules |

The [`machine-status`](../machine-status/README.md) command uses the same probes without a running OpenCode service.
