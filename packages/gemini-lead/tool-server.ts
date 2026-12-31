// The loopback MCP endpoint through which agy calls OpenCode's tools. One per chat, known only to its ACP session.
import { randomUUID } from "node:crypto"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import type { HttpMcpServer } from "./acp/client.ts"
import type { Json, Params } from "./acp/connection.ts"
import { newToken } from "./identity.ts"

/** Prefix of the random MCP server name that belongs to one chat. */
export const SERVER_NAME_PREFIX = "opencode_"
export type LeadTool = { name: string; description?: string; inputSchema: Params }
export type Resolution = { text: string; isError: boolean }
export type McpFrame = { readonly direction: "received" | "sent"; readonly method: string; readonly name?: string; readonly isError?: boolean }
export interface ToolSource {
  tools(): readonly LeadTool[]
  /** The signal aborts when agy gives up on the call. `delivered` settles once the answer is sent or cannot be. */
  call(name: string, input: Params, signal: AbortSignal, delivered: Promise<void>): Promise<Resolution>
}

const MAX_BODY = 8 * 1024 ** 2
const isObject = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value)

export class ToolServer {
  private readonly source: ToolSource
  private readonly frame: ((frame: McpFrame) => void) | undefined
  private readonly serverName: string
  private readonly token = randomUUID()
  private readonly server = createServer((request, response) => { void this.serve(request, response) })
  private active = false

  constructor(source: ToolSource, frame?: (frame: McpFrame) => void, endpoint: string = newToken()) {
    this.serverName = `${SERVER_NAME_PREFIX}${endpoint}`
    this.source = source
    this.frame = frame
  }

  /** The random MCP server name bound to this listening loopback endpoint, or `undefined` when not listening. */
  get endpointName(): string | undefined { return this.active ? this.serverName : undefined }

  async start(): Promise<HttpMcpServer> {
    await new Promise<void>((resolve, reject) => { this.server.once("error", reject); this.server.listen(0, "127.0.0.1", resolve) })
    this.active = true
    const { port } = this.server.address() as AddressInfo
    return { type: "http", name: this.serverName, url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: "Authorization", value: `Bearer ${this.token}` }] }
  }

  async close(): Promise<void> {
    this.active = false
    if (!this.server.listening) return
    await new Promise<void>(resolve => { this.server.close(() => resolve()); this.server.closeAllConnections() })
  }

  private async serve(request: IncomingMessage, response: ServerResponse) {
    const reply = (status: number, body?: Json) => {
      if (response.destroyed) return
      response.writeHead(status, body === undefined ? {} : { "content-type": "application/json" })
      response.end(body === undefined ? undefined : JSON.stringify(body))
    }
    try {
      if (request.headers.authorization !== `Bearer ${this.token}`) return reply(401)
      if (request.url !== "/mcp") return reply(404)
      if (request.method !== "POST") return reply(405)
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request as AsyncIterable<Buffer>) {
        chunks.push(chunk)
        size += chunk.length
        if (size > MAX_BODY) return reply(413)
      }
      let message: unknown
      try { message = JSON.parse(Buffer.concat(chunks).toString("utf8")) } catch { return reply(400) }
      if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") return reply(400)
      const { id, method } = message
      if (id === undefined) return reply(202)
      if (typeof id !== "string" && typeof id !== "number") return reply(400)
      const params = isObject(message.params) ? message.params : {}
      const answer = (result: Params) => reply(200, { jsonrpc: "2.0", id, result })
      if (method === "initialize" && typeof params.protocolVersion === "string")
        return answer({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: this.serverName, version: "1" } })
      if (method === "ping") return answer({})
      if (method === "tools/list") return answer({ tools: this.source.tools().map(({ name, description, inputSchema }) => ({ name, ...(description === undefined ? {} : { description }), inputSchema })) })
      if (method === "tools/call" && typeof params.name === "string") {
        this.frame?.({ direction: "received", method, name: params.name })
        const given = new AbortController()
        const delivered = new Promise<void>(resolve => {
          response.once("finish", resolve)
          response.once("close", () => {
            if (!response.writableFinished) given.abort()
            resolve()
          })
        })
        const { text, isError } = await this.source.call(params.name, isObject(params.arguments) ? params.arguments : {}, given.signal, delivered)
        this.frame?.({ direction: "sent", method, name: params.name, isError })
        return answer({ content: [{ type: "text", text }], isError })
      }
      return reply(200, { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } })
    } catch { if (response.headersSent) response.destroy(); else reply(500) }
  }
}
