import type { Plugin } from "@opencode/plugin"

type Storage = Plugin.Context["storage"]
type Location = Plugin.Context["location"]

// One group per project, shared by every loaded location (checkout or worktree) of it.
type Member = { readonly reload: () => void }
type Group = { readonly key: string; readonly wanted: Map<string, boolean>; readonly members: Set<Member> }

export type Groups = Map<string, Promise<Group>>

const GLOBAL_PROJECT = "global"

// V2 loads a separate copy of the plugin module for each location, so groups are shared through the process.
// Bump the key if the Group shape changes, so copies loaded before a hot reload never share with newer ones.
const sharedKey = Symbol.for("local.mcp-memory.groups.v1")
export function sharedGroups(): Groups {
  const registry = globalThis as Record<symbol, Groups | undefined>
  let groups = registry[sharedKey]
  if (groups === undefined) {
    groups = new Map()
    registry[sharedKey] = groups
  }
  return groups
}

// Locations outside any project share the "global" project ID, so they are keyed by directory instead.
export function projectKey(location: Location): string {
  return location.project.id === GLOBAL_PROJECT ? `directory/${location.directory}` : `project/${location.project.id}`
}

function decode(value: unknown): Map<string, boolean> {
  const wanted = new Map<string, boolean>()
  if (value === null || typeof value !== "object" || Array.isArray(value)) return wanted
  for (const [name, on] of Object.entries(value)) if (typeof on === "boolean") wanted.set(name, on)
  return wanted
}

export function createMcpMemoryPlugin(groups: Groups): Plugin.Plugin {
  const join = (storage: Storage, key: string) => {
    let group = groups.get(key)
    if (group === undefined) {
      group = storage.get(key).then(value => ({ key, wanted: decode(value), members: new Set<Member>() }))
      groups.set(key, group)
    }
    return group
  }

  return {
    id: "local.mcp-memory",
    async setup(ctx) {
      const group = await join(ctx.storage, projectKey(ctx.location))
      // What config alone says, and what this location was last built with after applying the remembered choices.
      const defaults = new Map<string, boolean>()
      const effective = new Map<string, boolean>()
      // Servers whose live status has matched `effective` since it last changed. Until then a status may still
      // reflect the build before the remembered choice applied, and must not be mistaken for a user toggle.
      const confirmed = new Set<string>()

      await ctx.mcp.transform(editor => {
        defaults.clear()
        for (const [name, config] of editor.list()) {
          const configured = config.disabled !== true
          const remembered = group.wanted.get(name)
          const on = remembered === undefined ? configured : remembered
          defaults.set(name, configured)
          if (effective.get(name) !== on) confirmed.delete(name)
          effective.set(name, on)
          if (on !== configured) config.disabled = !on
        }
        for (const name of effective.keys()) if (!defaults.has(name)) effective.delete(name)
      })

      const member: Member = {
        reload: () => {
          ctx.mcp.reload().catch(() => console.warn("MCP memory could not apply a toggle from another location."))
        },
      }
      group.members.add(member)

      const evaluate = async () => {
        const { data } = await ctx.mcp.list()
        let changed = false
        for (const server of data) {
          const on = effective.get(server.name)
          if (on === undefined) continue
          const live = server.status.status !== "disabled"
          if (live === on) {
            confirmed.add(server.name)
            continue
          }
          if (!confirmed.has(server.name)) continue
          if (live === defaults.get(server.name)) group.wanted.delete(server.name)
          else group.wanted.set(server.name, live)
          changed = true
        }
        if (!changed) return
        if (group.wanted.size === 0) await ctx.storage.remove(group.key)
        else await ctx.storage.set(group.key, Object.fromEntries(group.wanted))
        // Rebuild every location of the project, this one included. A panel switch changes only the live
        // connection, so without its own rebuild this location's built config would still hold the old choice
        // and a later change made elsewhere would compare equal to it and never apply here.
        for (const each of group.members) each.reload()
      }

      let queue = Promise.resolve()
      const schedule = () => {
        queue = queue.then(evaluate).catch(() => console.warn("MCP memory could not record an MCP toggle."))
      }

      const lifetime = new AbortController()
      const events = ctx.event.subscribe({ signal: lifetime.signal, types: ["mcp.status.changed"] })
      void (async () => {
        for await (const event of events) {
          if (event.type !== "mcp.status.changed") continue
          if (event.location !== undefined && event.location.directory !== ctx.location.directory) continue
          schedule()
        }
      })().catch(() => { if (!lifetime.signal.aborted) console.warn("MCP memory subscription stopped.") })
      // Statuses published before the subscription started are read once directly.
      schedule()

      return async () => {
        lifetime.abort()
        group.members.delete(member)
        await queue
      }
    },
  }
}
