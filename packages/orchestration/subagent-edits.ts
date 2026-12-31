import { posix, win32 } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { extractEditedPaths, registerEditExtractor } from "@opencode-kit/core/capabilities"
import { EXPLICIT_MULTI_PATH_KEYS, EXPLICIT_SINGLE_PATH_KEYS, HEURISTIC_PATH_SUFFIX } from "@opencode-kit/core/edit-paths"

export const heading = "Files edited through edit tools (system-recorded; shell changes are not included):"
/** Names this plugin's extractor in core, where every loaded location registers one. */
const extractorID = "subagent-edits"
type History = Awaited<ReturnType<Plugin.Context["session"]["context"]>>
type Entry = History[number]
type ToolPart = Extract<Extract<Entry, { type: "assistant" }>["content"][number], { type: "tool" }>
export type SubagentEditsOptions = { agents: readonly string[] }

export function subagentEditsOptions(options: Readonly<Record<string, unknown>>): SubagentEditsOptions {
  const agents = options.agents
  if (!Array.isArray(agents) || agents.length === 0 || !agents.every(agent => typeof agent === "string" && agent !== ""))
    throw new Error("Subagent edits needs an explicit non-empty agents list")
  return { agents }
}

/** Non-empty string paths from agy's edit/write rawInput, reusing the normalized key set from `edit-paths.ts`. */
function agyEditPaths(input: Record<string, unknown>): string[] {
  const paths: string[] = []
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue
    const normalized = key.replace(/[_-]/g, "").toLowerCase()
    if (EXPLICIT_SINGLE_PATH_KEYS.has(normalized)) {
      if (typeof value === "string" && value.trim() !== "") paths.push(value)
    } else if (EXPLICIT_MULTI_PATH_KEYS.has(normalized) || HEURISTIC_PATH_SUFFIX.test(normalized)) {
      if (typeof value === "string" && value.trim() !== "") paths.push(value)
      else if (Array.isArray(value)) {
        for (const item of value) if (typeof item === "string" && item.trim() !== "") paths.push(item)
      }
    }
  }
  return paths
}

/** Paths a completed edit, write, patch or Antigravity edit/write call changed, as given in its input. */
export function editedPaths(part: ToolPart): string[] {
  if (part.state.status !== "completed") return []
  const input = part.state.input
  if ((part.name === "edit" || part.name === "write") && typeof input.path === "string") return [input.path]
  if ((part.name === "patch" || part.name === "apply_patch") && typeof input.patchText === "string")
    return [...input.patchText.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map(match => match[1].trim())
  if (part.name === "antigravity_edit_file" || part.name === "antigravity_write_file") return agyEditPaths(input)
  return []
}

/** Files edited during the run started by `prompt`: tool calls after the latest
 * user message carrying that prompt. Undefined when that message is not in the
 * history, such as after a compaction, so a partial list is never reported. */
export function runEdits(messages: History, prompt: string, directory: string): string[] | undefined {
  const start = messages.findLastIndex(entry => entry.type === "user" && entry.text.endsWith(prompt))
  if (start < 0) return undefined
  const paths = messages.slice(start + 1).flatMap(entry => entry.type === "assistant"
    ? entry.content.flatMap(part => part.type === "tool" ? [...editedPaths(part), ...extractEditedPaths(part, extractorID)] : []) : [])
  return shownPaths(paths, directory)
}

/** Unique paths as reported: relative inside the child's directory, absolute elsewhere. Windows ignores case, so there the
 * first spelling stands for all of them. */
export function shownPaths(paths: readonly string[], directory: string, platform: NodeJS.Platform = process.platform): string[] {
  const { isAbsolute, relative, resolve, sep } = platform === "win32" ? win32 : posix
  const unique = new Map<string, string>()
  for (const path of paths) {
    const absolute = resolve(directory, path)
    const inside = relative(directory, absolute)
    const outside = inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)
    const shown = (outside ? absolute : inside).split(sep).join("/")
    const key = platform === "win32" ? shown.toLowerCase() : shown
    if (!unique.has(key)) unique.set(key, shown)
  }
  return [...unique.values()]
}

export function withEdits(content: string, paths: readonly string[]): string {
  const closing = content.startsWith('<background-result kind="subagent" ') ? "\n</background-result>" : "\n</subagent>"
  if (paths.length === 0 || !content.endsWith(closing)) return content
  return `${content.slice(0, -closing.length)}\n\n${heading}\n${paths.map(path => `  ${path}`).join("\n")}${closing}`
}

export function createSubagentEditsPlugin(): Plugin.Plugin {
  return {
    id: "local.subagent-edits",
    async setup(ctx) {
      const options = subagentEditsOptions(ctx.options)
      const warned = new Set<string>()
      const enrich = async (event: Pick<SessionContext, "sessionID" | "messages">) => {
        for (const message of event.messages) {
          const metadata = message.metadata
          if (message.role !== "user" || metadata?.source !== "subagent" || typeof metadata.childID !== "string" ||
            typeof metadata.agent !== "string" || !options.agents.includes(metadata.agent)) continue
          const sessionID = metadata.childID as SessionContext["sessionID"]
          try {
            const key = `report-edits/${event.sessionID}/${message.id}`
            let paths = await ctx.storage.get(key) as string[] | undefined
            if (paths === undefined) {
              const parentHistory = await ctx.session.context({ sessionID: event.sessionID })
              const notice = parentHistory.find(entry => entry.id === message.id)
              if (notice === undefined) continue
              const history = (await ctx.session.context({ sessionID })).filter(entry => entry.time.created <= notice.time.created)
              const prompt = history.findLast(entry => entry.type === "user")
              if (prompt?.type !== "user") continue
              const session = await ctx.session.get({ sessionID })
              paths = runEdits(history, prompt.text, session.location.directory)
              if (paths === undefined) continue
              await ctx.storage.set(key, paths)
            }
            const recorded = paths
            event.messages = event.messages.map(item => item === message ? { ...message,
              content: message.content.map(part => part.type === "text" && !part.text.includes(heading)
                ? { ...part, text: withEdits(part.text, recorded) } : part) } : item)
          } catch {
            if (!warned.has(sessionID)) console.warn(`Subagent edit list unavailable for ${sessionID}; the result is unchanged.`)
            warned.add(sessionID)
          }
        }
      }
      await ctx.session.hook("context", enrich)
      await ctx.session.hook("generate", enrich)
      await ctx.tool.hook("execute.after", async event => {
        if (event.tool !== "subagent" || event.status !== "completed") return
        const input = event.input as { agent?: unknown; prompt?: unknown }
        if (typeof input.agent !== "string" || !options.agents.includes(input.agent) || typeof input.prompt !== "string") return
        const result = event.result
        const metadata = result.metadata as { sessionID?: unknown; status?: unknown } | undefined
        // Background launches return before any work; their results arrive later as notes.
        if (metadata?.status !== "completed" || typeof metadata.sessionID !== "string" || result.content === undefined) return
        const sessionID = metadata.sessionID as SessionContext["sessionID"]
        try {
          const session = await ctx.session.get({ sessionID })
          const paths = runEdits(await ctx.session.context({ sessionID }), input.prompt, session.location.directory)
          if (paths === undefined) return
          // Hooks see the subagent tool's text as a string or as content parts.
          const content = typeof result.content === "string" ? withEdits(result.content, paths)
            : result.content.map((part, index) => part.type === "text" && index === result.content!.length - 1 ? { ...part, text: withEdits(part.text, paths) } : part)
          event.result = { ...result, content }
        } catch {
          if (warned.has(sessionID)) return
          warned.add(sessionID)
          console.warn(`Subagent edit list unavailable for ${sessionID}; the result is unchanged.`)
        }
      })
      // It outlives this location's hooks, so it comes last: a setup that fails earlier leaves none behind.
      return registerEditExtractor({ id: extractorID, extract: editedPaths })
    },
  }
}
