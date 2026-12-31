import type { Plugin } from "@opencode/plugin"
import { setTimeout as delay } from "node:timers/promises"
import { destinationMatches, existingDestinations, projectChoices, type Destination } from "./move-destinations.ts"
import { publicServiceHttp, resolveServer, serviceConnection, type ServerOptions, type ServiceHttp } from "@opencode-kit/core/service-http"

export { destinationMatches, projectChoices } from "./move-destinations.ts"
export type { Destination } from "./move-destinations.ts"
export { publicServiceHttp as publicMoveHttp } from "@opencode-kit/core/service-http"

type SessionInfo = { id: string; parentID?: string; projectID: string; location: { directory: string }; outcome?: string }
type ProjectInfo = { id: string; canonical: string; name?: string }
type Field = { key: string; type: "string"; title: string; description: string; required: true; custom: false; options: { value: string; label: string; description: string }[] }
type FormInfo = { id: string; sessionID: string }
type FormState = { status: "pending" } | { status: "cancelled" } | { status: "answered"; answer: Record<string, unknown> }
type OpenForm = { sessionID: string; server: ServerOptions }
export type MoveDependencies = {
  http: (options: ServerOptions, directory: string, signal: AbortSignal) => ServiceHttp
  existing: (destinations: Destination[]) => Promise<Destination[]>
  pause: (signal: AbortSignal) => Promise<void>
  now: () => number
  /** How long an unanswered picker stays open before it is withdrawn, in milliseconds. */
  pickerTimeout: number
}

export async function knownDestinations(ctx: Plugin.Context, http: ServiceHttp, existing: MoveDependencies["existing"]): Promise<Destination[]> {
  const projects = await http.request<ProjectInfo[]>("GET", "/api/project")
  const projectByID = new Map(projects.map(project => [project.id, project]))
  const folders = new Map<string, Destination>()
  function add(projectID: string, directory: string) {
    const project = projectByID.get(projectID)
    // Project listing excludes archived projects, but session history still includes them.
    // Only listed projects supply destinations; an old association must not block the picker.
    if (project === undefined) return
    folders.set(directory, { id: project.id, name: project.name === undefined ? null : project.name, directory, worktree: project.canonical })
  }
  for (const project of projects) {
    if (project.id !== "global") add(project.id, project.canonical)
    for (const worktree of await ctx.worktree.list({ projectID: project.id })) add(project.id, worktree.directory)
  }
  // Includes non-Git folders and imported history that has no worktree inventory row.
  let cursor: string | undefined
  const seenCursors = new Set<string>()
  for (let page = 0; ; page++) {
    if (page === 1000) throw new Error("Destination catalog exceeded its bound; no move was attempted")
    const query = new URLSearchParams({ limit: "200", order: "desc" })
    if (cursor !== undefined) query.set("cursor", cursor)
    const result = await http.request<{ data: SessionInfo[]; cursor: { next?: string | null } }>("GET", `/api/session?${query}`)
    for (const session of result.data) add(session.projectID, session.location.directory)
    if (result.data.length === 0 || result.cursor.next === undefined || result.cursor.next === null) break
    cursor = result.cursor.next
    if (seenCursors.has(cursor)) throw new Error("Destination pagination repeated; run /move again")
    seenCursors.add(cursor)
  }
  // The plugin registry keeps a known non-Git source available after its last chat leaves.
  let after: string | undefined
  for (;;) {
    const result = await ctx.storage.scan({ prefix: "directory/", after, limit: 200 })
    for (const entry of result.entries) {
      const item = entry.value as { projectID: string; directory: string }
      if (!folders.has(item.directory) && projectByID.has(item.projectID)) add(item.projectID, item.directory)
    }
    if (result.next === undefined) break
    after = result.next
  }
  return existing(Array.from(folders.values()))
}

async function form(http: ServiceHttp, sessionID: string, title: string, field: Field): Promise<FormInfo> {
  // Desktop only renders session forms whose metadata kind is "question"; untagged forms stay pending but invisible.
  const result = await http.request<{ data: FormInfo }>("POST", `/api/session/${encodeURIComponent(sessionID)}/form`, { title, metadata: { kind: "question" }, fields: [field] })
  return result.data
}

async function choose(http: ServiceHttp, sessionID: string, destinations: Destination[], signal: AbortSignal, shutdown: AbortSignal, deps: MoveDependencies, openForms: Map<string, OpenForm>, server: ServerOptions) {
  const choices = projectChoices(destinations)
  const deadline = deps.now() + deps.pickerTimeout
  const created = await form(http, sessionID, "Move chat", {
    key: "destination", type: "string", title: "Destination project", required: true, custom: false,
    description: "Subagent chats in this conversation's folder move with it. Choose a folder and Submit. Dismiss cancels. Reopen the chat in the destination to continue.",
    options: choices.map(choice => ({ value: choice.destination.directory, label: choice.label, description: choice.description })),
  })
  openForms.set(created.id, { sessionID, server })
  let settled = false
  try {
    for (;;) {
      const result = await http.request<{ data: { state: FormState } }>("GET", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(created.id)}`)
      const detail = result.data
      if (detail.state.status === "cancelled") { settled = true; return undefined }
      if (detail.state.status === "answered") {
        settled = true
        const answer = detail.state.answer.destination
        const match = destinations.find(destination => destination.directory === answer)
        if (match === undefined) throw new Error("Choose one of the listed destination folders; no move was attempted")
        return match
      }
      if (deps.now() >= deadline) return undefined
      await deps.pause(signal)
    }
  } finally {
    openForms.delete(created.id)
    // Withdraw a picker that expired or was replaced; plugin shutdown withdraws its own open pickers.
    if (!settled && !shutdown.aborted) {
      try { await http.request("DELETE", `/api/session/${encodeURIComponent(sessionID)}/form/${encodeURIComponent(created.id)}`) }
      catch (error) { console.warn("Withdrawing an unanswered /move picker failed", error) }
    }
  }
}

export function createMovePlugin(dependencies?: MoveDependencies): Plugin.Plugin {
  const deps = dependencies === undefined ? {
    http: publicServiceHttp,
    existing: existingDestinations,
    pause: (signal: AbortSignal) => delay(250, undefined, { signal }),
    now: Date.now,
    pickerTimeout: 10 * 60 * 1000,
  } : dependencies
  return {
    id: "local.move-session",
    async setup(ctx) {
      const connection = serviceConnection(ctx.options, "/move")
      const lifetime = new AbortController()
      // `picker` is present only while the move waits on its destination picker; such a move can be replaced.
      const pending = new Map<string, { picker: AbortController | undefined; done: Promise<void> }>()
      const openForms = new Map<string, OpenForm>()
      async function errorPanel(http: ServiceHttp, sessionID: string, message: string) {
        await form(http, sessionID, "Move failed", { key: "close", type: "string", title: "Move failed", description: message,
          required: true, custom: false, options: [{ value: "close", label: "Close", description: "Dismiss this message" }] })
      }
      async function check(http: ServiceHttp, sessionID: string) {
        const session = await ctx.session.get({ sessionID })
        if (session.parentID !== undefined) throw new Error("Use /move from the main conversation")
        if (session.location.directory !== ctx.location.directory || session.projectID !== ctx.location.project.id) throw new Error("Reopen this chat in its current project before moving it")
        // The public service must be the service that owns this native command.
        const remote = await http.request<{ data: SessionInfo }>("GET", `/api/session/${encodeURIComponent(sessionID)}`)
        if (remote.data.id !== session.id || remote.data.location.directory !== session.location.directory || remote.data.projectID !== session.projectID) throw new Error("/move is connected to a different service or the conversation moved; reopen its current project")
        const active = await http.request<{ data: Record<string, unknown> }>("GET", "/api/session/active")
        if (Object.hasOwn(active.data, sessionID)) throw new Error("Finish or stop this conversation before using /move")
        const inbox = await http.request<{ data: unknown[] }>("GET", `/api/session/${encodeURIComponent(sessionID)}/inbox`)
        if (inbox.data.length !== 0) throw new Error("Send or cancel this conversation's queued inputs before using /move")
        return session
      }
      const registration = await ctx.command.transform(editor => editor.add({
        name: "move", description: "Move this conversation and its same-folder subagents to a known project",
        async execute(input) {
          // Registration is read at invocation, after server startup has published it.
          const options = await resolveServer(connection, ctx.app.version, "/move")
          const http = deps.http(options, ctx.location.directory, lifetime.signal)
          const previous = pending.get(input.sessionID)
          if (previous !== undefined) {
            // An unanswered picker (for example one Desktop never displayed) must not block a fresh /move.
            if (previous.picker !== undefined) { previous.picker.abort(); await previous.done }
            if (pending.has(input.sessionID)) { await errorPanel(http, input.sessionID, "This conversation already has a move in progress"); return }
          }
          let finish!: () => void
          const state: { picker: AbortController | undefined; done: Promise<void> } = { picker: undefined, done: new Promise(resolve => { finish = resolve }) }
          pending.set(input.sessionID, state)
          let admitted = false
          try {
            const source = await check(http, input.sessionID)
            const destinations = await knownDestinations(ctx, http, deps.existing)
            const argument = input.prompt.text.trim()
            const matches = argument === "" ? destinations : destinationMatches(argument, destinations)
            if (destinations.length === 0) throw new Error("No known project folders currently exist. Open an existing project in V2, then run /move again.")
            if (matches.length === 0) throw new Error(`No existing known project matches ${JSON.stringify(argument)}. Run /move to choose a known folder.`)
            let destination: Destination | undefined
            if (argument !== "" && matches.length === 1) destination = matches[0]
            else {
              state.picker = new AbortController()
              destination = await choose(http, input.sessionID, matches, AbortSignal.any([lifetime.signal, state.picker.signal]), lifetime.signal, deps, openForms, options)
              state.picker = undefined
            }
            if (destination === undefined) return
            if ((await deps.existing([destination])).length !== 1) throw new Error("The destination folder no longer exists; no move was attempted")
            const latest = await check(http, input.sessionID)
            if (latest.location.directory !== source.location.directory || latest.projectID !== source.projectID) throw new Error("This conversation moved while you were selecting. Reopen its current project.")
            if (latest.location.directory === destination.directory) return
            await ctx.storage.set(`directory/${encodeURIComponent(source.location.directory)}`, { projectID: source.projectID, directory: source.location.directory })
            await ctx.session.move({ sessionID: input.sessionID, directory: destination.directory, delivery: "steer" })
            admitted = true
            await ctx.session.wait({ sessionID: input.sessionID })
            const moved = await ctx.session.get({ sessionID: input.sessionID })
            if (moved.location.directory !== destination.directory) throw new Error("The native move did not settle at the selected destination. Reopen the chat to check its current location.")
          } catch (error) {
            if (lifetime.signal.aborted || (state.picker !== undefined && state.picker.signal.aborted)) return
            const message = error instanceof Error ? error.message : String(error)
            await errorPanel(http, input.sessionID, admitted ? `A native move was admitted. Check this chat's current project before retrying. ${message}` : message)
          } finally {
            pending.delete(input.sessionID)
            finish()
          }
        },
      }))
      return async () => {
        const forms = Array.from(openForms)
        lifetime.abort()
        for (const [id, info] of forms) {
          const cleanup = deps.http(info.server, ctx.location.directory, new AbortController().signal)
          try { await cleanup.request("DELETE", `/api/session/${encodeURIComponent(info.sessionID)}/form/${encodeURIComponent(id)}`) }
          catch (error) { console.warn("Pending /move picker cancellation failed during plugin shutdown", error) }
        }
        await registration.dispose()
      }
    },
  }
}
