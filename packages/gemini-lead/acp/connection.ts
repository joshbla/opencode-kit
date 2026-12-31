// Newline-delimited JSON-RPC 2.0 peer for the Agent Client Protocol's stdio transport.
import type { Readable, Writable } from "node:stream"
import { StringDecoder } from "node:string_decoder"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Params = { [key: string]: Json }
export type Frame = { direction: "sent" | "received"; message: Json }

/** The agent answered with an error. That alone does not show the request had no effect: only a code known to be raised before any work started does. */
export class AcpRpcError extends Error {
  readonly code: number
  readonly data: Json | undefined
  constructor(method: string, code: number, message: string, data?: Json) {
    super(`${method} failed (${code}): ${message}`)
    this.code = code
    this.data = data
  }
}
/** No answer arrived. The agent may have acted on the request, so callers must not blindly repeat it. */
export class AcpUncertainError extends Error {}

export type Handlers = {
  request: (method: string, params: Params) => Promise<Json>
  notification: (method: string, params: Params) => void
  frame?: (frame: Frame) => void
}
export type Outcome = { result: Json } | { error: Error }
type Pending = { method: string; settle: (outcome: Outcome) => void; timer?: NodeJS.Timeout }

export const MAX_FRAME_CHARS = 32 * 1024 ** 2
const isObject = (value: unknown): value is Params => typeof value === "object" && value !== null && !Array.isArray(value)

export class AcpConnection {
  private readonly output: Writable
  private readonly handlers: Handlers
  private readonly pending = new Map<number, Pending>()
  private nextID = 1
  private buffer = ""
  private failure: Error | undefined

  constructor(input: Readable, output: Writable, handlers: Handlers) {
    this.output = output
    this.handlers = handlers
    const decoder = new StringDecoder("utf8")
    input.on("data", (chunk: Buffer) => this.receive(decoder.write(chunk)))
    input.once("end", () => this.close("the agent closed its output"))
    input.on("error", error => this.close(String(error)))
    output.on("error", error => this.close(String(error)))
  }

  get closed() { return this.failure !== undefined }

  /** `timeoutMs` undefined waits until the agent answers or the connection closes. `settled` runs exactly once, before
   * the next message is read: a promise callback would run only after every message in the same chunk was handled. */
  request(method: string, params: Params, timeoutMs?: number, settled?: (outcome: Outcome) => void): Promise<Json> {
    return new Promise((resolve, reject) => {
      const settle = (outcome: Outcome) => {
        settled?.(outcome)
        if ("error" in outcome) reject(outcome.error)
        else resolve(outcome.result)
      }
      if (this.failure !== undefined) return settle({ error: this.failure })
      const id = this.nextID++
      const pending: Pending = { method, settle }
      if (timeoutMs !== undefined) pending.timer = setTimeout(() => {
        this.pending.delete(id)
        settle({ error: new AcpUncertainError(`${method} had no answer within ${timeoutMs} ms; its effect is unknown`) })
      }, timeoutMs)
      this.pending.set(id, pending)
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: Params) {
    if (this.failure !== undefined) throw this.failure
    this.send({ jsonrpc: "2.0", method, params })
  }

  close(reason: string) {
    if (this.failure !== undefined) return
    this.failure = new AcpUncertainError(`ACP connection closed: ${reason}`)
    const unanswered = [...this.pending.values()]
    this.pending.clear()
    for (const { method, settle, timer } of unanswered) {
      clearTimeout(timer)
      settle({ error: new AcpUncertainError(`${method} had no answer before the connection closed (${reason}); its effect is unknown`) })
    }
  }

  /** A recorder that fails (a full disk, say) ends the connection rather than escaping into a stream callback. */
  private report(frame: Frame) {
    try { this.handlers.frame?.(frame) } catch (error) { this.close(`the message recorder failed: ${String(error)}`) }
  }

  private send(message: Params) {
    this.report({ direction: "sent", message })
    if (this.closed) return
    this.output.write(`${JSON.stringify(message)}\n`)
  }

  private receive(text: string) {
    if (this.failure !== undefined) return
    this.buffer += text
    for (let end = this.buffer.indexOf("\n"); end !== -1; end = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end + 1)
      if (line !== "") this.line(line)
      if (this.closed) return
    }
    if (this.buffer.length > MAX_FRAME_CHARS) this.close("the agent sent an oversized message")
  }

  private line(line: string) {
    if (line.length > MAX_FRAME_CHARS) return this.close("the agent sent an oversized message")
    let message: unknown
    try { message = JSON.parse(line) } catch { return this.close("the agent wrote something other than JSON to its output") }
    if (!isObject(message)) return this.close("the agent sent a message that is not an object")
    this.report({ direction: "received", message })
    if (this.closed) return
    const { id, method } = message
    const params = isObject(message.params) ? message.params : {}
    if (typeof method === "string") {
      if (typeof id === "number" || typeof id === "string") void this.answer(id, method, params)
      else {
        try { this.handlers.notification(method, params) } catch (error) { this.close(`a notification could not be handled: ${String(error)}`) }
      }
      return
    }
    if (typeof id !== "number") return
    const pending = this.pending.get(id)
    if (pending === undefined) return // Answer to a request that already timed out.
    this.pending.delete(id)
    clearTimeout(pending.timer)
    if (isObject(message.error)) {
      const { code, message: detail, data } = message.error
      pending.settle({ error: new AcpRpcError(pending.method, Number(code), String(detail), data) })
    } else if ("result" in message) pending.settle({ result: message.result })
    else pending.settle({ error: new AcpUncertainError(`${pending.method} was answered with neither a result nor an error; its effect is unknown`) })
  }

  private async answer(id: number | string, method: string, params: Params) {
    let reply: Params
    try { reply = { result: await this.handlers.request(method, params) } }
    catch (error) {
      reply = { error: error instanceof AcpRpcError ? { code: error.code, message: error.message } : { code: -32603, message: "Client failed to handle the request" } }
    }
    if (!this.closed) this.send({ jsonrpc: "2.0", id, ...reply })
  }
}
