import { createMcpMemoryPlugin, sharedGroups } from "./mcp-memory.ts"

export default createMcpMemoryPlugin(sharedGroups())
