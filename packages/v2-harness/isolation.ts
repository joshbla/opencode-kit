import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"

// Disposable verification storage only. Production uses the stock environment.
export function isolatedEnvironment(input: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const env = { ...input }
  for (const key of Object.keys(env)) {
    if (key.startsWith("OPENCODE_") || key.startsWith("XDG_") || key.startsWith("ELECTRON_") || key === "NODE_OPTIONS" || key === "NODE_PATH") delete env[key]
  }
  Object.assign(env, {
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_RUNTIME_DIR: join(root, "run"),
    OPENCODE_CONFIG_DIR: join(root, "config/opencode"),
    OPENCODE_DB: join(root, "data/opencode/opencode.db"),
    OPENCODE_DISABLE_PROJECT_CONFIG: "0",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
    npm_config_cache: join(root, "npm-cache"),
  })
  return env
}

// OpenCode 2.4.4+ asks an authenticated OpenRouter provider for the account's model list; a 404 keeps the configured catalog.
export function declineOpenRouterModelList(request: IncomingMessage, response: ServerResponse): boolean {
  if (request.method !== "GET" || new URL(request.url!, "http://mock").pathname !== "/models/user") return false
  response.writeHead(404).end()
  return true
}
