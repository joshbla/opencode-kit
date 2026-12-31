// Neutral local-service HTTP client and registration resolver for OpenCode V2 plugins.
// `command` names the calling command or plugin in configuration errors.
import { readFile } from "node:fs/promises"
import { isAbsolute } from "node:path"

export type ServerOptions = {
  url: string
  auth: { type: "none" } | { type: "basic"; username: string; password: string }
}

export type ServiceConnection = ServerOptions | { registrationFile: string }

export type ServiceHttp = {
  request: <T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) => Promise<T>
}

/** Explicit same-service connection: no environment/service-discovery/default-server guesses. */
export function serverOptions(options: Readonly<Record<string, unknown>>, command: string): ServerOptions {
  const server = options.server
  if (typeof server !== "object" || server === null || Array.isArray(server) || !("url" in server) || typeof server.url !== "string" || !("auth" in server)) {
    throw new Error(`${command} needs an explicit server.url and server.auth for this isolated V2 service`)
  }
  let url: URL
  try {
    url = new URL(server.url)
  } catch {
    throw new Error(`${command} server.url must be the exact local V2 HTTP service origin`)
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new Error(`${command} server.url must be the exact local V2 HTTP service origin`)
  }
  const auth = server.auth
  if (typeof auth !== "object" || auth === null || Array.isArray(auth) || !("type" in auth)) {
    throw new Error(`Specify ${command} server.auth explicitly`)
  }
  if (auth.type === "none") return { url: url.origin, auth: { type: "none" } }
  if (
    auth.type === "basic" &&
    "username" in auth &&
    typeof auth.username === "string" &&
    auth.username !== "" &&
    "password" in auth &&
    typeof auth.password === "string" &&
    auth.password !== ""
  ) {
    return { url: url.origin, auth: { type: "basic", username: auth.username, password: auth.password } }
  }
  throw new Error(`${command} server.auth must be none or basic with the V2 service username/password`)
}

export function serviceConnection(options: Readonly<Record<string, unknown>>, command: string): ServiceConnection {
  const server = options.server
  if (typeof server === "object" && server !== null && !Array.isArray(server) && "registrationFile" in server) {
    if (typeof server.registrationFile !== "string" || !isAbsolute(server.registrationFile) || "url" in server || "auth" in server) {
      throw new Error(`${command} server.registrationFile must be an absolute V2 registration path, without endpoint options`)
    }
    return { registrationFile: server.registrationFile }
  }
  return serverOptions(options, command)
}

/** Public @opencode/client/service Info contract; never read a default registration. */
export function registrationServer(value: unknown, version: string, pid: number, command: string): ServerOptions {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    !("version" in value) ||
    value.version !== version ||
    !("pid" in value) ||
    value.pid !== pid ||
    !("url" in value) ||
    typeof value.url !== "string"
  ) {
    throw new Error(`${command} registration must describe this exact V2 version and service; check its configured V2 registration path`)
  }
  if (!("password" in value) || value.password === undefined) {
    return serverOptions({ server: { url: value.url, auth: { type: "none" } } }, command)
  }
  if (typeof value.password !== "string" || value.password === "") {
    throw new Error("The V2 registration password is invalid")
  }
  return serverOptions({ server: { url: value.url, auth: { type: "basic", username: "opencode", password: value.password } } }, command)
}

export async function resolveServer(connection: ServiceConnection, version: string, command: string): Promise<ServerOptions> {
  if ("registrationFile" in connection) {
    return registrationServer(JSON.parse(await readFile(connection.registrationFile, "utf8")), version, process.pid, command)
  }
  return connection
}

export function publicServiceHttp(options: ServerOptions, directory: string, signal: AbortSignal): ServiceHttp {
  return {
    async request<T>(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<T> {
      const headers = new Headers({ "x-opencode-directory": directory })
      if (options.auth.type === "basic") {
        headers.set("authorization", `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`).toString("base64")}`)
      }
      if (body !== undefined) headers.set("content-type", "application/json")
      const response = await fetch(new URL(path, options.url), {
        method,
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
      })
      if (!response.ok) {
        const text = await response.text()
        throw new Error(`V2 ${method} ${path} failed (HTTP ${response.status}): ${text}`)
      }
      if (response.status === 204) return undefined as T
      return await response.json() as T
    },
  }
}
