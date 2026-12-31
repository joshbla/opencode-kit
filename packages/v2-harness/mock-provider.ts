// Shared loopback OpenAI-compatible HTTP + SSE streaming mock LLM provider for V2 smokes.
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { declineOpenRouterModelList } from "./isolation.ts"

export type WireMessage = {
  readonly role: string
  readonly content: unknown
  readonly tool_calls?: unknown
  readonly [key: string]: unknown
}

export type MockToolCall = {
  readonly id?: string
  readonly name: string
  readonly arguments: unknown
}

export type MockUsage = {
  readonly promptTokens: number
  readonly completionTokens?: number
  readonly cachedTokens?: number
}

export type MockChatReply =
  | {
      readonly content?: string
      readonly toolCalls?: readonly MockToolCall[]
      readonly finishReason?: string
      readonly usage?: MockUsage
    }
  | {
      readonly status: number
      readonly body: unknown
      readonly headers?: Readonly<Record<string, string>>
    }
  | {
      readonly handled: true
    }

export type MockChatRequest = {
  readonly index: number
  readonly id: string
  readonly method: string
  readonly url: string
  readonly pathname: string
  readonly headers: IncomingMessage["headers"]
  readonly model: string
  readonly messages: readonly WireMessage[]
  readonly tools: readonly unknown[] | undefined
  readonly body: Record<string, unknown>
  readonly text: string
  readonly receivedAt: number
}

export type MockProviderOptions = {
  readonly name?: string
  readonly maxRequests?: number
  /** Return true if a non-chat HTTP request was handled directly. */
  readonly onRequest?: (request: IncomingMessage, response: ServerResponse) => boolean | Promise<boolean>
  /** Produce a scripted chat completion reply, HTTP error, or `{ handled: true }` when writing to `response` directly. */
  readonly handler?: (
    context: MockChatRequest,
    raw: { readonly request: IncomingMessage; readonly response: ServerResponse },
  ) => MockChatReply | Promise<MockChatReply>
  /** Record requests that omit `tools` (such as title/summary). Defaults to false. */
  readonly recordWithoutTools?: boolean
}

export type ChatCompletionSseOptions = {
  readonly id: string
  readonly model: string
  readonly content?: string
  readonly toolCalls?: readonly MockToolCall[]
  readonly finishReason?: string
  readonly usage?: MockUsage
}

/** Writes one OpenAI Chat Completions SSE response (`chat.completion.chunk` + usage + `[DONE]`). */
export function writeChatCompletionSse(response: ServerResponse, options: ChatCompletionSseOptions): void {
  response.writeHead(200, { "content-type": "text/event-stream" })
  const writeChunk = (delta: object, finish: string | null) => {
    response.write(
      `data: ${JSON.stringify({
        id: options.id,
        object: "chat.completion.chunk",
        created: 1,
        model: options.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      })}\n\n`,
    )
  }

  const hasTools = options.toolCalls !== undefined && options.toolCalls.length > 0
  if (options.content !== undefined) {
    writeChunk({ role: "assistant", content: options.content }, null)
  }
  if (hasTools) {
    const toolCalls = options.toolCalls!.map((call, index) => ({
      index,
      id: call.id !== undefined ? call.id : `call_${options.id}_${index}`,
      type: "function",
      function: {
        name: call.name,
        arguments: typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments),
      },
    }))
    writeChunk(options.content === undefined ? { role: "assistant", tool_calls: toolCalls } : { tool_calls: toolCalls }, null)
  } else if (options.content === undefined) {
    writeChunk({ role: "assistant", content: "PROBE_OK" }, null)
  }

  const finishReason = options.finishReason !== undefined ? options.finishReason : hasTools ? "tool_calls" : "stop"
  writeChunk({}, finishReason)

  const promptTokens = options.usage !== undefined ? options.usage.promptTokens : 100
  const completionTokens = options.usage !== undefined && options.usage.completionTokens !== undefined
    ? options.usage.completionTokens
    : 4
  const usagePayload: Record<string, unknown> = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
  if (options.usage?.cachedTokens !== undefined) {
    usagePayload.prompt_tokens_details = { cached_tokens: options.usage.cachedTokens }
  }
  response.end(
    `data: ${JSON.stringify({
      id: options.id,
      object: "chat.completion.chunk",
      model: options.model,
      choices: [],
      usage: usagePayload,
    })}\n\ndata: [DONE]\n\n`,
  )
}

/** Standard OpenRouter-backed loopback provider block for disposable V2 config files. */
export function openRouterProviderConfig(
  baseURL: string,
  modelID: string,
  options: {
    readonly providerID?: string
    readonly apiKey?: string
    readonly modelName?: string
    readonly contextLimit?: number
    readonly outputLimit?: number
  } = {},
): Record<string, unknown> {
  const providerID = options.providerID !== undefined ? options.providerID : "openrouter"
  const apiKey = options.apiKey !== undefined ? options.apiKey : "synthetic-harness-only"
  const modelName = options.modelName !== undefined ? options.modelName : "Synthetic mock"
  const contextLimit = options.contextLimit !== undefined ? options.contextLimit : 1_000_000
  const outputLimit = options.outputLimit !== undefined ? options.outputLimit : 1_000
  return {
    [providerID]: {
      npm: "@openrouter/ai-sdk-provider",
      options: { baseURL, apiKey },
      models: {
        [modelID]: {
          name: modelName,
          limit: { context: contextLimit, output: outputLimit },
        },
      },
    },
  }
}

export type MockProvider = {
  readonly url: string
  readonly port: number
  readonly server: Server
  readonly requests: readonly MockChatRequest[]
  readonly failures: readonly Error[]
  readonly totalRequests: () => number
  readonly assertNoFailures: () => void
  readonly close: () => Promise<void>
}

export async function startMockProvider(options: MockProviderOptions = {}): Promise<MockProvider> {
  const label = options.name !== undefined ? options.name : "mock-provider"
  const maxRequests = options.maxRequests !== undefined ? options.maxRequests : 60
  const recordWithoutTools = options.recordWithoutTools === true
  const requests: MockChatRequest[] = []
  const failures: Error[] = []
  let sequence = 0

  const server = createServer(async (request, response) => {
    try {
      if (options.onRequest !== undefined) {
        const handled = await options.onRequest(request, response)
        if (handled) return
      }
      if (declineOpenRouterModelList(request, response)) return

      const seq = ++sequence
      assert.ok(seq <= maxRequests, `${label} exceeded its request budget (${maxRequests})`)
      let raw = ""
      for await (const chunk of request) raw += chunk
      const body = JSON.parse(raw) as Record<string, unknown>
      const messages = Array.isArray(body.messages) ? (body.messages as WireMessage[]) : []
      const tools = Array.isArray(body.tools) ? (body.tools as unknown[]) : undefined
      const model = typeof body.model === "string" ? body.model : "mock-model"
      const requestUrl = request.url !== undefined ? request.url : "/"
      const pathname = new URL(requestUrl, "http://mock").pathname
      const id = `mock-${seq}`

      const entry: MockChatRequest = {
        index: seq - 1,
        id,
        method: request.method !== undefined ? request.method : "POST",
        url: requestUrl,
        pathname,
        headers: request.headers,
        model,
        messages,
        tools,
        body,
        text: JSON.stringify(messages),
        receivedAt: Date.now(),
      }

      if (recordWithoutTools || tools !== undefined) {
        requests.push(entry)
      }

      const reply: MockChatReply = options.handler !== undefined
        ? await options.handler(entry, { request, response })
        : { content: "PROBE_OK" }

      if ("handled" in reply) return
      if ("status" in reply) {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          ...(reply.headers !== undefined ? reply.headers : {}),
        }
        response.writeHead(reply.status, headers)
        response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body))
        return
      }

      writeChatCompletionSse(response, {
        id,
        model,
        content: reply.content,
        toolCalls: reply.toolCalls,
        finishReason: reply.finishReason,
        usage: reply.usage,
      })
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      failures.push(err)
      if (!response.headersSent) {
        response.writeHead(500, { "content-type": "text/plain" })
      }
      if (!response.writableEnded) {
        response.end(`Synthetic mock failure: ${err.message}`)
      }
    }
  })

  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  assert.ok(address !== null && typeof address !== "string", "Mock provider failed to bind a loopback port")

  let closing: Promise<void> | undefined
  const close = () => {
    if (closing !== undefined) return closing
    closing = (async () => {
      server.closeAllConnections()
      if (server.listening) {
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    })()
    return closing
  }

  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    server,
    requests,
    failures,
    totalRequests: () => sequence,
    assertNoFailures: () => {
      assert.deepEqual(failures, [], `Mock provider recorded ${failures.length} failure(s): ${failures.map(item => item.message).join("; ")}`)
    },
    close,
  }
}
