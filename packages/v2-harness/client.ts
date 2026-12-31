// Direct loopback HTTP + SSE client for disposable OpenCode V2 servers.
// Replaces per-call `opencode-cli api` subprocess spawning and 100ms polling loops.
import assert from "node:assert/strict"
import { Agent, request as httpRequest, type ClientRequest } from "node:http"
import { setTimeout as delay } from "node:timers/promises"

export type HttpMethod = "GET" | "POST" | "PATCH" | "PUT" | "DELETE"

export type HarnessClientOptions = {
  readonly url: string
  readonly directory: string
  readonly password?: string
  readonly username?: string
  readonly timeoutMs?: number
  readonly redact?: (text: string) => string
}

export type RequestOptions = {
  readonly directory?: string | null
  readonly query?: Readonly<Record<string, string | undefined>>
  readonly headers?: Readonly<Record<string, string>>
  readonly auth?: string | null
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly label?: string
}

export type RawResponse = {
  readonly status: number
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
  readonly text: string
  readonly json: unknown
}

export type SseEvent = {
  readonly id?: string
  readonly type: string
  readonly data?: Record<string, unknown>
  readonly location?: unknown
  readonly [key: string]: unknown
}

export type SessionInfo = {
  readonly id: string
  readonly parentID?: string
  readonly title?: string
  readonly slug?: string
  readonly agent?: string
  readonly model?: { readonly providerID: string; readonly id: string; readonly variant?: string }
  readonly location: { readonly directory: string; readonly [key: string]: unknown }
  readonly outcome?: "succeeded" | "failed" | "interrupted"
  readonly time: {
    readonly created?: number
    readonly updated?: number
    readonly busy?: number
    readonly idle?: number
    readonly [key: string]: unknown
  }
  readonly revert?: { readonly messageID: string; readonly [key: string]: unknown }
  readonly metadata?: Record<string, unknown>
  readonly [key: string]: unknown
}

export type PluginInfo = {
  readonly id: string
  readonly state: { readonly status: string; readonly [key: string]: unknown }
  readonly [key: string]: unknown
}

export type McpServerInfo = {
  readonly name: string
  readonly status: { readonly status: string; readonly [key: string]: unknown }
  readonly [key: string]: unknown
}

export type FormInfo = {
  readonly id: string
  readonly title: string
  readonly metadata?: Record<string, unknown>
  readonly fields: readonly {
    readonly key: string
    readonly description: string
    readonly custom?: boolean
    readonly options?: readonly { readonly value: string; readonly label: string }[]
    readonly [key: string]: unknown
  }[]
  readonly [key: string]: unknown
}

export type WaitForEventOptions = {
  readonly timeoutMs?: number
  readonly includeBuffered?: boolean
  readonly signal?: AbortSignal
  readonly checkError?: () => void
  readonly label?: string
}

export type WaitForIdleOptions = {
  readonly since?: number
  readonly timeoutMs?: number
  readonly directory?: string
  readonly expectOutcome?: "succeeded" | "failed" | "interrupted"
  readonly signal?: AbortSignal
  readonly checkError?: () => void
  readonly accept?: (state: SessionInfo) => boolean | Promise<boolean>
}

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_WAIT_TIMEOUT_MS = 60_000
const DEFAULT_RECONCILE_INTERVAL_MS = 500
const MAX_BUFFERED_EVENTS = 2_000

export class HarnessHttpError extends Error {
  readonly status: number
  readonly method: HttpMethod
  readonly path: string
  readonly body: string
  readonly json: unknown

  constructor(method: HttpMethod, path: string, status: number, body: string, json: unknown) {
    super(`V2 ${method} ${path} failed (HTTP ${status}): ${body.slice(0, 1000)}`)
    this.name = "HarnessHttpError"
    this.status = status
    this.method = method
    this.path = path
    this.body = body
    this.json = json
  }
}

/** Incremental parser for `text/event-stream` framing. Handles partial chunks, CRLF, comments, and multi-line data. */
export class SseParser {
  private buffer = ""
  private eventName: string | undefined
  private eventId: string | undefined
  private dataLines: string[] = []
  private readonly onEvent: (event: SseEvent) => void

  constructor(onEvent: (event: SseEvent) => void) {
    this.onEvent = onEvent
  }

  feed(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf("\n")
    while (index !== -1) {
      let line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      if (line.endsWith("\r")) line = line.slice(0, -1)
      this.processLine(line)
      index = this.buffer.indexOf("\n")
    }
  }

  flush(): void {
    if (this.buffer.length > 0) {
      const line = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer
      this.buffer = ""
      this.processLine(line)
    }
    this.dispatch()
  }

  private processLine(line: string): void {
    if (line === "") {
      this.dispatch()
      return
    }
    if (line.startsWith(":")) return
    const colon = line.indexOf(":")
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? "" : line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "data") this.dataLines.push(value)
    else if (field === "event") this.eventName = value
    else if (field === "id") this.eventId = value
  }

  private dispatch(): void {
    if (this.dataLines.length === 0) {
      this.eventName = undefined
      this.eventId = undefined
      return
    }
    const raw = this.dataLines.join("\n")
    const eventName = this.eventName
    const eventId = this.eventId
    this.dataLines = []
    this.eventName = undefined
    this.eventId = undefined
    if (raw === "" || raw === "[DONE]") return
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      const type = typeof record.type === "string"
        ? record.type
        : eventName !== undefined
          ? eventName
          : "message"
      const event: SseEvent = eventId !== undefined && record.id === undefined
        ? { ...record, id: eventId, type }
        : { ...record, type }
      this.onEvent(event)
    }
  }
}

function validateLoopbackOrigin(url: string): URL {
  const parsed = new URL(url)
  assert.ok(
    parsed.protocol === "http:"
      && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
      && parsed.username === ""
      && parsed.password === "",
    `Harness client URL must be a loopback HTTP origin without embedded credentials: ${url}`,
  )
  return parsed
}

function normalizeApiPath(path: string): string {
  if (path === "/api" || path.startsWith("/api/")) return path
  return `/api${path.startsWith("/") ? path : `/${path}`}`
}

function parseJsonOrUndefined(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === "" || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function redactUnknown(value: unknown, redact: (text: string) => string, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redact(value)
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    return value.map(item => redactUnknown(item, redact, seen))
  }
  if (typeof value === "object" && value !== null) {
    if (seen.has(value)) return "[Circular]"
    seen.add(value)
    const result: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      result[redact(key)] = redactUnknown(entry, redact, seen)
    }
    return result
  }
  return value
}

function isTerminalEventForSession(event: SseEvent, sessionID: string): boolean {
  const data = event.data
  if (typeof data !== "object" || data === null) return false
  if (data.sessionID !== sessionID) return false
  if (
    event.type === "session.execution.succeeded"
    || event.type === "session.execution.failed"
    || event.type === "session.execution.interrupted"
    || event.type === "session.idle"
  ) {
    return true
  }
  if (event.type === "session.status") {
    const status = data.status
    return typeof status === "object" && status !== null && (status as { type?: unknown }).type === "idle"
  }
  return false
}

export class HarnessClient {
  private readonly origin: URL
  private readonly defaultDirectory: string
  private readonly defaultAuthHeader: string | undefined
  private readonly defaultTimeoutMs: number
  private readonly redact: (text: string) => string
  private readonly httpAgent: Agent

  private readonly bufferedEvents: SseEvent[] = []
  private readonly listeners = new Set<(event: SseEvent) => void>()
  private readonly streamErrorListeners = new Set<(error: Error) => void>()
  private readonly streamStateListeners = new Set<() => void>()
  private readonly closeListeners = new Set<(error: Error) => void>()
  private sseRequest: ClientRequest | undefined
  private sseConnecting: Promise<void> | undefined
  private sseAbortConnect: ((error: Error) => void) | undefined
  private sseReconnectTimer: NodeJS.Timeout | undefined
  private sseReconnectAttempt = 0
  private sseGeneration = 0
  private sseConnected = false
  private sseClosed = false
  private closed = false

  constructor(options: HarnessClientOptions) {
    this.origin = validateLoopbackOrigin(options.url)
    this.defaultDirectory = options.directory
    const baseRedact = options.redact !== undefined ? options.redact : (text: string) => text
    if (options.password !== undefined && options.password !== "") {
      const username = options.username !== undefined ? options.username : "opencode"
      const basicToken = Buffer.from(`${username}:${options.password}`).toString("base64")
      this.defaultAuthHeader = `Basic ${basicToken}`
      const authSecrets = [basicToken, options.password].sort((a, b) => b.length - a.length)
      this.redact = (text: string) => {
        let out = baseRedact(text)
        for (const secret of authSecrets) out = out.replaceAll(secret, "[redacted]")
        return out
      }
    } else {
      this.redact = baseRedact
    }
    this.defaultTimeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_TIMEOUT_MS
    this.httpAgent = new Agent({ keepAlive: true, maxSockets: 16, keepAliveMsecs: 30_000 })
  }

  get url(): string {
    return this.origin.origin
  }

  get directory(): string {
    return this.defaultDirectory
  }

  get authHeader(): string | undefined {
    return this.defaultAuthHeader
  }

  get events(): readonly SseEvent[] {
    return this.bufferedEvents
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.disconnectEvents()
    this.httpAgent.destroy()
    const error = new Error("HarnessClient closed")
    for (const listener of [...this.closeListeners]) {
      listener(error)
    }
    this.closeListeners.clear()
    this.streamStateListeners.clear()
  }

  disconnectEvents(): void {
    this.sseClosed = true
    this.sseGeneration++
    if (this.sseReconnectTimer !== undefined) {
      clearTimeout(this.sseReconnectTimer)
      this.sseReconnectTimer = undefined
    }
    this.sseReconnectAttempt = 0
    this.sseConnected = false
    this.sseConnecting = undefined
    const abortConnect = this.sseAbortConnect
    this.sseAbortConnect = undefined
    if (this.sseRequest !== undefined) {
      this.sseRequest.destroy()
      this.sseRequest = undefined
    }
    if (abortConnect !== undefined) {
      abortConnect(new Error(this.closed ? "HarnessClient closed" : "SSE event stream disconnected"))
    }
  }

  private notifyStreamState(): void {
    for (const listener of [...this.streamStateListeners]) {
      try { listener() } catch {}
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.sseClosed || this.sseConnected || this.sseConnecting !== undefined) return
    if (this.listeners.size === 0) return
    if (this.sseReconnectTimer !== undefined) return
    const delayMs = Math.min(1_000, 50 * Math.pow(2, Math.min(this.sseReconnectAttempt, 5)))
    this.sseReconnectAttempt++
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = undefined
      if (this.closed || this.sseClosed || this.sseConnected || this.listeners.size === 0) return
      void this.connectEvents().catch(error => {
        const err = error instanceof Error ? error : new Error(String(error))
        for (const onError of this.streamErrorListeners) onError(err)
        if (!this.closed && !this.sseClosed && this.listeners.size > 0) {
          this.scheduleReconnect()
        }
      })
    }, delayMs)
    this.sseReconnectTimer.unref()
  }

  async rawRequest(
    method: HttpMethod,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<RawResponse> {
    assert.ok(!this.closed, "HarnessClient is closed")
    const normalizedPath = normalizeApiPath(path)
    const target = new URL(normalizedPath, this.origin)
    if (options.query !== undefined) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) target.searchParams.set(key, value)
      }
    }
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), "utf8")
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : this.defaultTimeoutMs
    const signal = options.signal === undefined
      ? AbortSignal.timeout(timeoutMs)
      : AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    signal.throwIfAborted()

    const headers: Record<string, string | number> = {
      connection: "keep-alive",
    }
    const auth = options.auth === undefined ? this.defaultAuthHeader : options.auth
    if (auth !== undefined && auth !== null) headers.authorization = auth
    const directory = options.directory === undefined ? this.defaultDirectory : options.directory
    if (directory !== null) headers["x-opencode-directory"] = directory
    if (options.headers !== undefined) {
      for (const [key, value] of Object.entries(options.headers)) headers[key.toLowerCase()] = value
    }
    if (payload !== undefined) {
      headers["content-type"] = "application/json"
      headers["content-length"] = payload.byteLength
    }

    return await new Promise<RawResponse>((resolve, reject) => {
      const req = httpRequest(
        target,
        { method, headers, agent: this.httpAgent, signal },
        res => {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => chunks.push(chunk))
          res.once("error", reject)
          res.once("end", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            resolve({
              status: res.statusCode !== undefined ? res.statusCode : 0,
              headers: res.headers,
              text,
              json: parseJsonOrUndefined(text),
            })
          })
        },
      )
      req.once("error", reject)
      if (payload !== undefined) req.end(payload)
      else req.end()
    })
  }

  async request<T = any>(
    method: HttpMethod,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<T> {
    const normalizedPath = normalizeApiPath(path)
    const response = await this.rawRequest(method, normalizedPath, body, options)
    if (response.status < 200 || response.status >= 300) {
      throw new HarnessHttpError(
        method,
        this.redact(normalizedPath),
        response.status,
        this.redact(response.text),
        redactUnknown(response.json, this.redact),
      )
    }
    if (response.status === 204 || response.text.trim() === "") return undefined as T
    const parsed = response.json !== undefined ? response.json : JSON.parse(response.text)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (record.error !== undefined) {
        const label = options.label !== undefined ? options.label : `${method} ${normalizedPath}`
        throw new Error(`${label}: ${this.redact(JSON.stringify(record.error))}`)
      }
      if ("data" in record && record.data !== undefined) return record.data as T
    }
    return parsed as T
  }

  /** Connects to the server's `/api/event` SSE stream and waits for `server.connected`. Idempotent. */
  async connectEvents(options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<void> {
    assert.ok(!this.closed, "HarnessClient is closed")
    if (options.signal?.aborted) {
      throw (options.signal.reason instanceof Error ? options.signal.reason : new Error("SSE event stream connection aborted"))
    }
    if (this.sseConnected) return
    if (this.sseConnecting !== undefined) {
      if (options.signal === undefined) return this.sseConnecting
      const inflight = this.sseConnecting
      return new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(
          options.signal!.reason instanceof Error ? options.signal!.reason : new Error("SSE event stream connection aborted"),
        )
        options.signal!.addEventListener("abort", onAbort, { once: true })
        inflight.then(
          () => { options.signal!.removeEventListener("abort", onAbort); resolve() },
          error => { options.signal!.removeEventListener("abort", onAbort); reject(error) },
        )
      })
    }

    if (this.sseReconnectTimer !== undefined) {
      clearTimeout(this.sseReconnectTimer)
      this.sseReconnectTimer = undefined
    }
    this.sseClosed = false
    const gen = ++this.sseGeneration
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 10_000
    let req: ClientRequest | undefined
    const isCurrent = () => this.sseGeneration === gen && this.sseRequest === req

    const connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      let disconnectHandled = false
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener("abort", onAbort)
        this.closeListeners.delete(onClose)
        if (this.sseAbortConnect === abortConnect) this.sseAbortConnect = undefined
        if (error !== undefined) reject(error)
        else resolve()
      }
      const abortConnect = (error: Error) => {
        req?.destroy()
        finish(error)
      }
      this.sseAbortConnect = abortConnect

      const onClose = (error: Error) => {
        abortConnect(error)
      }
      const onAbort = () => {
        const err = options.signal?.reason instanceof Error ? options.signal.reason : new Error("SSE event stream connection aborted")
        if (isCurrent()) {
          this.sseConnected = false
          this.sseRequest = undefined
          this.sseConnecting = undefined
        }
        abortConnect(err)
      }
      const handleDisconnect = (error?: Error) => {
        if (disconnectHandled) return
        disconnectHandled = true
        if (!isCurrent()) {
          if (!settled) finish(error !== undefined ? error : new Error("SSE event stream disconnected"))
          return
        }
        this.sseConnected = false
        this.sseRequest = undefined
        this.sseConnecting = undefined
        if (!settled) {
          finish(error !== undefined ? error : new Error("SSE event stream ended before server.connected"))
          return
        }
        if (error !== undefined && !this.sseClosed && !this.closed) {
          for (const onError of this.streamErrorListeners) onError(error)
        }
        if (!this.closed && !this.sseClosed) {
          this.notifyStreamState()
          if (this.listeners.size > 0) this.scheduleReconnect()
        }
      }

      const timer = setTimeout(() => {
        if (isCurrent()) {
          this.sseConnected = false
          this.sseRequest = undefined
          this.sseConnecting = undefined
        }
        abortConnect(new Error(`Timed out after ${timeoutMs}ms waiting for server.connected on ${this.origin.origin}/api/event`))
      }, timeoutMs)
      timer.unref()
      options.signal?.addEventListener("abort", onAbort, { once: true })
      this.closeListeners.add(onClose)

      const target = new URL("/api/event", this.origin)
      const headers: Record<string, string> = { accept: "text/event-stream" }
      if (this.defaultAuthHeader !== undefined) headers.authorization = this.defaultAuthHeader

      req = httpRequest(target, { method: "GET", headers }, res => {
        if (!isCurrent()) {
          res.destroy()
          return
        }
        if (res.statusCode !== 200) {
          const chunks: Buffer[] = []
          res.on("data", (chunk: Buffer) => {
            if (!isCurrent()) return
            chunks.push(chunk)
          })
          res.once("end", () => {
            const text = Buffer.concat(chunks).toString("utf8")
            if (isCurrent()) {
              this.sseConnected = false
              this.sseRequest = undefined
              this.sseConnecting = undefined
            }
            finish(new HarnessHttpError(
              "GET",
              "/api/event",
              res.statusCode !== undefined ? res.statusCode : 0,
              this.redact(text),
              redactUnknown(parseJsonOrUndefined(text), this.redact),
            ))
          })
          return
        }

        res.setEncoding("utf8")
        const parser = new SseParser(event => {
          if (!isCurrent()) return
          this.bufferedEvents.push(event)
          if (this.bufferedEvents.length > MAX_BUFFERED_EVENTS) {
            this.bufferedEvents.splice(0, this.bufferedEvents.length - MAX_BUFFERED_EVENTS)
          }
          if (event.type === "server.connected" && !this.sseConnected) {
            this.sseConnected = true
            this.sseReconnectAttempt = 0
            finish()
            this.notifyStreamState()
          }
          for (const listener of [...this.listeners]) {
            try {
              listener(event)
            } catch (error) {
              const err = error instanceof Error ? error : new Error(String(error))
              for (const onError of this.streamErrorListeners) onError(err)
            }
          }
        })

        res.on("data", (chunk: string) => {
          if (!isCurrent()) return
          try {
            parser.feed(chunk)
          } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error))
            for (const onError of this.streamErrorListeners) onError(err)
          }
        })

        res.once("end", () => {
          if (isCurrent()) {
            try { parser.flush() } catch {}
          }
          handleDisconnect()
        })

        res.once("close", () => {
          handleDisconnect()
        })

        res.once("error", error => {
          handleDisconnect(error)
        })
      })

      this.sseRequest = req
      req.once("error", error => {
        handleDisconnect(error)
      })
      req.once("close", () => {
        if (!settled && isCurrent()) {
          handleDisconnect()
        }
      })
      req.end()
    })

    const tracked = connectPromise.finally(() => {
      if (this.sseGeneration === gen && !this.sseConnected && this.sseConnecting === tracked) {
        this.sseConnecting = undefined
      }
    })
    this.sseConnecting = tracked
    return tracked
  }

  onEvent(listener: (event: SseEvent) => void): () => void {
    this.listeners.add(listener)
    if (!this.closed && !this.sseClosed && !this.sseConnected && this.sseConnecting === undefined && this.sseGeneration > 0) {
      this.scheduleReconnect()
    }
    return () => {
      this.listeners.delete(listener)
    }
  }

  onStreamError(listener: (error: Error) => void): () => void {
    this.streamErrorListeners.add(listener)
    return () => {
      this.streamErrorListeners.delete(listener)
    }
  }

  async waitForEvent(
    predicate: (event: SseEvent) => boolean,
    options: WaitForEventOptions = {},
  ): Promise<SseEvent> {
    const label = options.label !== undefined ? options.label : "matching SSE event"
    assert.ok(!this.closed, "HarnessClient is closed")
    if (options.signal?.aborted) {
      throw (options.signal.reason instanceof Error ? options.signal.reason : new Error(`Aborted while waiting for ${label}`))
    }
    if (options.includeBuffered === true) {
      const existing = this.bufferedEvents.find(predicate)
      if (existing !== undefined) return existing
    }
    await this.connectEvents({ signal: options.signal })
    if (this.closed) throw new Error("HarnessClient closed")
    if (options.signal?.aborted) {
      throw (options.signal.reason instanceof Error ? options.signal.reason : new Error(`Aborted while waiting for ${label}`))
    }
    if (options.includeBuffered === true) {
      const existing = this.bufferedEvents.find(predicate)
      if (existing !== undefined) return existing
    }

    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS

    return await new Promise<SseEvent>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        settled = true
        unsubscribe()
        this.closeListeners.delete(onClose)
        clearTimeout(timer)
        if (checkTimer !== undefined) clearInterval(checkTimer)
        options.signal?.removeEventListener("abort", onAbort)
      }
      const onClose = (error: Error) => {
        if (settled) return
        cleanup()
        reject(error)
      }
      const onAbort = () => {
        if (settled) return
        cleanup()
        reject(options.signal?.reason instanceof Error ? options.signal.reason : new Error(`Aborted while waiting for ${label}`))
      }
      const timer = setTimeout(() => {
        if (settled) return
        cleanup()
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`))
      }, timeoutMs)
      timer.unref()

      const checkTimer = options.checkError === undefined
        ? undefined
        : setInterval(() => {
            if (settled) return
            try {
              options.checkError?.()
            } catch (error) {
              cleanup()
              reject(error instanceof Error ? error : new Error(String(error)))
            }
          }, 150)
      checkTimer?.unref()

      this.closeListeners.add(onClose)
      options.signal?.addEventListener("abort", onAbort, { once: true })

      const unsubscribe = this.onEvent(event => {
        if (settled) return
        try {
          if (predicate(event)) {
            cleanup()
            resolve(event)
          }
        } catch (error) {
          cleanup()
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })

      if (this.closed) {
        onClose(new Error("HarnessClient closed"))
      } else if (options.signal?.aborted) {
        onAbort()
      }
    })
  }

  /**
   * Event-driven wait until `sessionID` settles idle (with `time.idle !== since`).
   * Reconciles immediately if the session already settled before subscribing, and
   * wakes on `session.execution.*`, `session.idle`, or `session.status: idle` SSE events.
   */
  async waitForIdle(sessionID: string, options: WaitForIdleOptions = {}): Promise<SessionInfo> {
    assert.ok(!this.closed, "HarnessClient is closed")
    if (options.signal?.aborted) {
      throw (options.signal.reason instanceof Error ? options.signal.reason : new Error(`Aborted waiting for session ${sessionID} idle`))
    }
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : DEFAULT_WAIT_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    const reqOpts: RequestOptions = {
      ...(options.directory !== undefined ? { directory: options.directory } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }

    const checkSettled = async (): Promise<SessionInfo | undefined> => {
      options.checkError?.()
      const state = await this.session.get(sessionID, reqOpts)
      if (state.outcome !== undefined && state.time.idle !== options.since) {
        if (options.expectOutcome !== undefined) {
          assert.equal(
            state.outcome,
            options.expectOutcome,
            `Session ${sessionID} finished with outcome ${state.outcome}, expected ${options.expectOutcome}: ${JSON.stringify(state)}`,
          )
        }
        return state
      }
      if (options.accept !== undefined && (await options.accept(state))) {
        return state
      }
      return undefined
    }

    const initial = await checkSettled()
    if (initial !== undefined) return initial

    await this.connectEvents({ timeoutMs: Math.min(timeoutMs, 10_000), signal: options.signal })
    if (this.closed) throw new Error("HarnessClient closed")
    if (options.signal?.aborted) {
      throw (options.signal.reason instanceof Error ? options.signal.reason : new Error(`Aborted waiting for session ${sessionID} idle`))
    }

    const afterConnect = await checkSettled()
    if (afterConnect !== undefined) return afterConnect

    return await new Promise<SessionInfo>((resolve, reject) => {
      let settled = false
      let checking = false
      let recheck = false

      const finish = (error?: unknown, result?: SessionInfo) => {
        if (settled) return
        settled = true
        unsubscribe()
        this.streamStateListeners.delete(probe)
        this.closeListeners.delete(onClose)
        clearTimeout(timeoutTimer)
        clearInterval(reconcileTimer)
        options.signal?.removeEventListener("abort", onAbort)
        if (error !== undefined) reject(error)
        else resolve(result!)
      }

      const probe = () => {
        if (settled || this.closed) return
        if (checking) {
          recheck = true
          return
        }
        checking = true
        void (async () => {
          try {
            const done = await checkSettled()
            if (done !== undefined) finish(undefined, done)
          } catch (error) {
            finish(error)
          } finally {
            checking = false
            if (recheck && !settled && !this.closed) {
              recheck = false
              probe()
            }
          }
        })()
      }

      const onClose = (error: Error) => {
        finish(error)
      }

      const onAbort = () => {
        finish(options.signal?.reason instanceof Error ? options.signal.reason : new Error(`Aborted waiting for session ${sessionID} idle`))
      }

      const remainingMs = Math.max(1, deadline - Date.now())
      const timeoutTimer = setTimeout(() => {
        finish(new Error(`Session ${sessionID} did not settle idle within ${timeoutMs}ms`))
      }, remainingMs)
      timeoutTimer.unref()

      const reconcileTimer = setInterval(() => {
        if (Date.now() >= deadline) {
          finish(new Error(`Session ${sessionID} did not settle idle within ${timeoutMs}ms`))
          return
        }
        probe()
      }, DEFAULT_RECONCILE_INTERVAL_MS)
      reconcileTimer.unref()

      this.streamStateListeners.add(probe)
      this.closeListeners.add(onClose)
      options.signal?.addEventListener("abort", onAbort, { once: true })

      const unsubscribe = this.onEvent(event => {
        if (isTerminalEventForSession(event, sessionID)) probe()
      })

      if (this.closed) {
        onClose(new Error("HarnessClient closed"))
      } else if (options.signal?.aborted) {
        onAbort()
      }
    })
  }

  /** Connects SSE first, captures `before.time.idle`, sends `session.prompt`, and waits for idle. */
  async promptAndWait(
    sessionID: string,
    body: Record<string, unknown>,
    options: WaitForIdleOptions = {},
  ): Promise<SessionInfo> {
    await this.connectEvents({ signal: options.signal })
    const reqOpts: RequestOptions = {
      ...(options.directory !== undefined ? { directory: options.directory } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }
    const before = await this.session.get(sessionID, reqOpts)
    await this.session.prompt(sessionID, body, reqOpts)
    return await this.waitForIdle(sessionID, { ...options, since: before.time.idle })
  }

  /** Connects SSE first, captures `before.time.idle`, sends `session.command`, and waits for idle. */
  async commandAndWait(
    sessionID: string,
    body: { readonly name: string; readonly text: string; readonly [key: string]: unknown },
    options: WaitForIdleOptions = {},
  ): Promise<SessionInfo> {
    await this.connectEvents({ signal: options.signal })
    const reqOpts: RequestOptions = {
      ...(options.directory !== undefined ? { directory: options.directory } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }
    const before = await this.session.get(sessionID, reqOpts)
    await this.session.command(sessionID, body, reqOpts)
    return await this.waitForIdle(sessionID, { ...options, since: before.time.idle })
  }

  /** Waits until all listed plugin IDs report `state.status === "active"`. */
  async waitForPlugins(
    pluginIDs: readonly string[],
    options: { readonly directory?: string; readonly timeoutMs?: number; readonly checkError?: () => void } = {},
  ): Promise<PluginInfo[]> {
    const timeoutMs = options.timeoutMs !== undefined ? options.timeoutMs : 20_000
    const deadline = Date.now() + timeoutMs
    let last: PluginInfo[] = []
    while (Date.now() < deadline) {
      options.checkError?.()
      try {
        last = await this.plugin.list(options.directory !== undefined ? { directory: options.directory } : {})
        if (pluginIDs.every(id => last.some(item => item.id === id && item.state.status === "active"))) {
          return last
        }
      } catch (error) {
        if (!(error instanceof HarnessHttpError && error.status === 503)) throw error
      }
      await delay(100)
    }
    const summary = Object.fromEntries(
      pluginIDs.map(id => {
        const found = last.find(item => item.id === id)
        return [id, found === undefined ? "missing" : found.state.status]
      }),
    )
    throw new Error(`Plugins did not activate within ${timeoutMs}ms: ${JSON.stringify(summary)}`)
  }

  readonly session = {
    create: (body: Record<string, unknown>, options?: RequestOptions): Promise<SessionInfo> =>
      this.request<SessionInfo>("POST", "/api/session", body, { ...options, label: "session.create" }),

    get: (sessionID: string, options?: RequestOptions): Promise<SessionInfo> =>
      this.request<SessionInfo>("GET", `/api/session/${encodeURIComponent(sessionID)}`, undefined, { ...options, label: "session.get" }),

    list: (query?: Readonly<Record<string, string | undefined>>, options?: RequestOptions): Promise<SessionInfo[]> =>
      this.request<SessionInfo[]>("GET", "/api/session", undefined, { ...options, query, label: "session.list" }),

    active: (options?: RequestOptions): Promise<Record<string, { readonly type: "running" }>> =>
      this.request<Record<string, { readonly type: "running" }>>("GET", "/api/session/active", undefined, { ...options, label: "session.active" }),

    update: (sessionID: string, body: Record<string, unknown>, options?: RequestOptions): Promise<void> =>
      this.request<void>("PATCH", `/api/session/${encodeURIComponent(sessionID)}`, body, { ...options, label: "session.update" }),

    delete: (sessionID: string, options?: RequestOptions): Promise<void> =>
      this.request<void>("DELETE", `/api/session/${encodeURIComponent(sessionID)}`, undefined, { ...options, label: "session.delete" }),

    messages: (
      sessionID: string,
      query?: Readonly<Record<string, string | undefined>>,
      options?: RequestOptions,
    ): Promise<any[]> =>
      this.request<any[]>("GET", `/api/session/${encodeURIComponent(sessionID)}/message`, undefined, { ...options, query, label: "session.messages" }),

    context: (sessionID: string, options?: RequestOptions): Promise<any[]> =>
      this.request<any[]>("GET", `/api/session/${encodeURIComponent(sessionID)}/context`, undefined, { ...options, label: "session.context" }),

    prompt: (sessionID: string, body: Record<string, unknown>, options?: RequestOptions): Promise<any> =>
      this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, body, { ...options, label: "session.prompt" }),

    command: (
      sessionID: string,
      body: { readonly name: string; readonly text: string; readonly [key: string]: unknown },
      options?: RequestOptions,
    ): Promise<void> =>
      this.request<void>("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, body, { ...options, label: "session.command" }),

    synthetic: (sessionID: string, body: Record<string, unknown>, options?: RequestOptions): Promise<any> =>
      this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/synthetic`, body, { ...options, label: "session.synthetic" }),

    compact: (sessionID: string, body: Record<string, unknown> = {}, options?: RequestOptions): Promise<any> =>
      this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/compact`, body, { ...options, label: "session.compact" }),

    generate: (sessionID: string, body: Record<string, unknown>, options?: RequestOptions): Promise<any> =>
      this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/generate`, body, { ...options, label: "session.generate" }),

    abort: (sessionID: string, query?: Readonly<Record<string, string | undefined>>, options?: RequestOptions): Promise<{ readonly interrupted: boolean }> =>
      this.request<{ readonly interrupted: boolean }>("POST", `/api/session/${encodeURIComponent(sessionID)}/interrupt`, undefined, { ...options, query, label: "session.abort" }),

    wait: (sessionID: string, options?: RequestOptions): Promise<void> =>
      this.request<void>("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, undefined, { ...options, label: "session.wait" }),

    fork: (sessionID: string, body: Record<string, unknown> = {}, options?: RequestOptions): Promise<SessionInfo> =>
      this.request<SessionInfo>("POST", `/api/session/${encodeURIComponent(sessionID)}/fork`, body, { ...options, label: "session.fork" }),

    switchModel: (sessionID: string, model: { readonly providerID: string; readonly id: string; readonly variant?: string }, options?: RequestOptions): Promise<void> =>
      this.request<void>("POST", `/api/session/${encodeURIComponent(sessionID)}/model`, { model }, { ...options, label: "session.switchModel" }),

    switchAgent: (sessionID: string, agent: string, options?: RequestOptions): Promise<void> =>
      this.request<void>("POST", `/api/session/${encodeURIComponent(sessionID)}/agent`, { agent }, { ...options, label: "session.switchAgent" }),

    inbox: {
      list: (sessionID: string, options?: RequestOptions): Promise<any[]> =>
        this.request<any[]>("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`, undefined, { ...options, label: "session.inbox.list" }),

      cancel: (sessionID: string, inboxID: string, options?: RequestOptions): Promise<void> =>
        this.request<void>("DELETE", `/api/session/${encodeURIComponent(sessionID)}/inbox/${encodeURIComponent(inboxID)}`, undefined, { ...options, label: "session.inbox.cancel" }),
    },

    revert: {
      stage: (sessionID: string, body: { readonly messageID: string; readonly files?: boolean }, options?: RequestOptions): Promise<any> =>
        this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, body, { ...options, label: "session.revert.stage" }),

      clear: (sessionID: string, options?: RequestOptions): Promise<void> =>
        this.request<void>("DELETE", `/api/session/${encodeURIComponent(sessionID)}/revert`, undefined, { ...options, label: "session.revert.clear" }),

      commit: (sessionID: string, options?: RequestOptions): Promise<void> =>
        this.request<void>("POST", `/api/session/${encodeURIComponent(sessionID)}/revert/commit`, {}, { ...options, label: "session.revert.commit" }),
    },

    form: {
      list: (sessionID: string, options?: RequestOptions): Promise<FormInfo[]> =>
        this.request<FormInfo[]>("GET", `/api/session/${encodeURIComponent(sessionID)}/form`, undefined, { ...options, label: "session.form.list" }),

      reply: (sessionID: string, formID: string, body: Record<string, unknown>, options?: RequestOptions): Promise<void> =>
        this.request<void>("POST", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}/reply`, body, { ...options, label: "session.form.reply" }),

      cancel: (sessionID: string, formID: string, query?: Readonly<Record<string, string | undefined>>, options?: RequestOptions): Promise<void> =>
        this.request<void>("DELETE", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(formID)}`, undefined, { ...options, query, label: "session.form.cancel" }),
    },
  }

  readonly plugin = {
    list: (options?: RequestOptions): Promise<PluginInfo[]> =>
      this.request<PluginInfo[]>("GET", "/api/plugin", undefined, { ...options, label: "plugin.list" }),

    gui: (id: string, query?: Readonly<Record<string, string | undefined>>, options?: RequestOptions): Promise<any> =>
      this.request("GET", "/api/plugin/gui", undefined, { ...options, query: { ...query, id }, label: "plugin.gui" }),
  }

  readonly model = {
    list: (options?: RequestOptions): Promise<any[]> =>
      this.request<any[]>("GET", "/api/model", undefined, { ...options, label: "model.list" }),
  }

  readonly provider = {
    list: (options?: RequestOptions): Promise<any[]> =>
      this.request<any[]>("GET", "/api/provider", undefined, { ...options, label: "provider.list" }),
  }

  readonly agent = {
    list: (options?: RequestOptions): Promise<any[]> =>
      this.request<any[]>("GET", "/api/agent", undefined, { ...options, label: "agent.list" }),
  }

  readonly integration = {
    list: (options?: RequestOptions): Promise<any[]> =>
      this.request<any[]>("GET", "/api/integration", undefined, { ...options, label: "integration.list" }),
  }

  readonly credential = {
    create: (body: Record<string, unknown>, options?: RequestOptions): Promise<any> =>
      this.request("POST", "/api/credential", body, { ...options, label: "credential.create" }),
  }

  readonly mcp = {
    list: (options?: RequestOptions): Promise<McpServerInfo[]> =>
      this.request<McpServerInfo[]>("GET", "/api/mcp", undefined, { ...options, label: "mcp.list" }),

    connect: (server: string, options?: RequestOptions): Promise<void> =>
      this.request<void>("POST", `/api/experimental/mcp/${encodeURIComponent(server)}/connect`, undefined, { ...options, label: "mcp.connect" }),

    disconnect: (server: string, options?: RequestOptions): Promise<void> =>
      this.request<void>("POST", `/api/experimental/mcp/${encodeURIComponent(server)}/disconnect`, undefined, { ...options, label: "mcp.disconnect" }),
  }

  readonly rpc = {
    call: async <T = any>(rpcID: string, method: string, input: Record<string, unknown>, options?: RequestOptions): Promise<T> => {
      const result = await this.request<{ output: T }>(
        "POST",
        `/api/rpc/${encodeURIComponent(rpcID)}/${encodeURIComponent(method)}`,
        { input },
        { ...options, label: `rpc.call(${rpcID}.${method})` },
      )
      return result.output
    },

    raw: (
      rpcID: string,
      method: string,
      input: Record<string, unknown>,
      options: RequestOptions = {},
    ): Promise<RawResponse> => {
      const dir = options.directory === undefined ? this.defaultDirectory : options.directory
      const query: Record<string, string | undefined> = { ...options.query }
      if (dir !== null && query["location[directory]"] === undefined) {
        query["location[directory]"] = dir
      }
      return this.rawRequest(
        "POST",
        `/api/rpc/${encodeURIComponent(rpcID)}/${encodeURIComponent(method)}`,
        { input },
        { ...options, query },
      )
    },
  }

  readonly config = {
    reload: (options?: RequestOptions): Promise<void> =>
      this.request<void>("POST", "/api/location/reload", undefined, { ...options, label: "config.reload" }),
  }

  readonly debug = {
    location: {
      evict: (options?: RequestOptions): Promise<void> =>
        this.request<void>("DELETE", "/api/debug/location", undefined, { ...options, label: "debug.location.evict" }),
    },
  }
}

export function createHarnessClient(options: HarnessClientOptions): HarnessClient {
  return new HarnessClient(options)
}
