# `@opencode-kit/mcp-plugins`

OpenCode V2 plugins that improve how agents work with MCP servers. Each is independent and is registered by its own directory.

| Plugin | What it does |
| --- | --- |
| [firecrawl-guard](firecrawl-guard/README.md) | Stops repeated Firecrawl calls across an agent and its sub-agents once credits run out, then probes for recovery. |
| [mcp-memory](mcp-memory/README.md) | Remembers per project which MCP servers were switched on or off in the MCP panel. |
| [supabase-rows](supabase-rows/README.md) | Turns the text returned by the Supabase MCP's `execute_sql` into an array of rows in Code Mode. |

```json
"file:///<checkout>/packages/mcp-plugins/mcp-memory"
```

None of them installs or configures an MCP server; set those up in your OpenCode configuration.
