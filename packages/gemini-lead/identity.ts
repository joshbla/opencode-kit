// What agy is told about this chat's launch: the MCP server name and the profile folder. Both end up at the front of every
// model request, so a chat that keeps them across agy processes keeps its prompt cache.
import { randomBytes } from "node:crypto"

export interface ChatIdentity {
  /** Random part of the MCP server name. Kept short: it is in the name of every tool, and tool names have a length limit. */
  readonly endpoint: string
  /** Random name of the profile folder. Apart from `endpoint`, because the folder shows in the process list. */
  readonly profile: string
}

const TOKEN = /^[0-9a-f]{16}$/
/** The value becomes a path and a server name, so nothing else is accepted. */
export const isToken = (value: unknown): value is string => typeof value === "string" && TOKEN.test(value)
export const newToken = () => randomBytes(8).toString("hex")
export const newIdentity = (): ChatIdentity => ({ endpoint: newToken(), profile: newToken() })
