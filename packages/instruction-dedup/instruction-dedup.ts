import { createHash } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { SessionRequest } from "@opencode/plugin/promise/session"
import { containsReservedFragmentMarker, parseGeneratedInstructions, projectGeneratedInstructions, type ProjectionTarget } from "@opencode-kit/core/instruction-fragments"
import { dedupeMcpServers, dedupeMcpSkills, isMcpServerAnnouncement, isMcpSkillAnnouncement } from "./mcp-dedup.ts"

type SystemPart = SessionRequest["system"][number]
type RequestMessage = SessionRequest["messages"][number]
type Block = { path: string; body: string }
type Source = { key: string; text: string }
/** Hash of each instruction body the model can already see, with the path it was shown under. */
type Known = Map<string, string>

const HEADER = "Instructions from: "
/** OpenCode's wording when loaded instructions change, are added or stop applying. */
const UPDATE = /^Instructions from: |\binstructions (?:from|changed|apply|no longer)\b/im

/** OpenCode's system sources that list MCP servers and skills. */
const MCP_SOURCES: Readonly<Record<string, (text: string) => string>> = { "core/mcp-guidance": dedupeMcpServers, "core/skill-guidance": dedupeMcpSkills }

const header = (path: string) => `${HEADER}${path}\n`
const render = (blocks: readonly Block[]) => blocks.map(block => header(block.path) + block.body).join("\n\n")
const hash = (body: string) => createHash("sha256").update(body.replaceAll("\r\n", "\n").trimEnd()).digest("hex")

/** OpenCode puts the global file first and groups files in a single source without a path list.
 * Only a complete generated document can establish the next boundary for projection. Once an
 * ordinary file starts, keep any tail containing fragment examples opaque, even for dedup. */
function systemBlocks(text: string): Block[] | undefined {
  if (!text.startsWith(HEADER)) return undefined
  const pieces = text.split(/\n\n(?=Instructions from: [^\n]+\n)/)
  const blocks: Block[] = []
  let leading = true
  for (const [index, piece] of pieces.entries()) {
    const end = piece.indexOf("\n")
    if (end <= HEADER.length) return undefined
    const path = piece.slice(HEADER.length, end)
    const body = piece.slice(end + 1)
    if (leading && !parseGeneratedInstructions(body).ok) {
      leading = false
      const tail = pieces.slice(index).join("\n\n").slice(end + 1)
      if (containsReservedFragmentMarker(tail)) {
        blocks.push({ path, body: tail })
        break
      }
    }
    blocks.push({ path, body })
  }
  return blocks
}

/** Splits a read-time instruction message at the paths its metadata lists, or returns undefined unless the text is
 * exactly what OpenCode renders for them. */
export function messageBlocks(text: string, paths: readonly string[]): Block[] | undefined {
  if (paths.length === 0 || !text.startsWith(header(paths[0]))) return undefined
  const blocks: Block[] = []
  let start = header(paths[0]).length
  for (let index = 0; index < paths.length; index++) {
    const next = paths[index + 1]
    if (next === undefined) {
      blocks.push({ path: paths[index], body: text.slice(start) })
      break
    }
    const separator = `\n\n${header(next)}`
    const end = text.indexOf(separator, start)
    // A second match means a body quotes the header, so the boundary is ambiguous.
    if (end === -1 || text.indexOf(separator, end + 1) !== -1) return undefined
    blocks.push({ path: paths[index], body: text.slice(start, end) })
    start = end + separator.length
  }
  return blocks
}

function instructionPaths(message: RequestMessage): string[] | undefined {
  const instruction = message.metadata?.instruction
  if (instruction === null || typeof instruction !== "object" || !("paths" in instruction)) return undefined
  const { paths } = instruction
  return Array.isArray(paths) && paths.every(path => typeof path === "string") ? paths : undefined
}

function sourcesOf(part: SystemPart): Source[] | undefined {
  const experimental = part.metadata?.experimental
  if (experimental === null || typeof experimental !== "object" || !("instructions" in experimental)) return undefined
  const { instructions } = experimental
  if (!Array.isArray(instructions) || !instructions.every(item => item !== null && typeof item === "object" &&
    typeof item.key === "string" && typeof item.text === "string")) return undefined
  // Another plugin may have edited the text without the metadata; then neither describes the other.
  return instructions.map(item => item.text).join("\n\n") === part.text ? instructions : undefined
}

function project(block: Block, target: ProjectionTarget): Block {
  const result = projectGeneratedInstructions(block.body, target)
  return result.changed ? { ...block, body: result.text } : block
}

function dedupeSystem(system: readonly SystemPart[], known: Known, target: ProjectionTarget): SystemPart[] {
  return system.map(part => {
    const sources = sourcesOf(part)
    if (sources === undefined) return part
    let changed = false
    const instructions = sources.map(source => {
      if (Object.hasOwn(MCP_SOURCES, source.key)) {
        const text = MCP_SOURCES[source.key](source.text)
        if (text === source.text) return source
        changed = true
        return { ...source, text }
      }
      const blocks = systemBlocks(source.text)
      if (blocks === undefined) return source
      const kept = blocks.map(original => {
        const block = project(original, target)
        const key = hash(block.body)
        const shown = known.get(key)
        if (shown === undefined) {
          known.set(key, block.path)
          return block
        }
        // The path stays, because OpenCode may later send a diff against it.
        const body = `(Identical to the instructions from ${shown}; they apply here too.)`
        if (body.length >= block.body.length) return block
        return { path: block.path, body }
      })
      if (kept.every((block, index) => block === blocks[index])) return source
      changed = true
      return { ...source, text: render(kept) }
    })
    if (!changed) return part
    return { ...part, text: instructions.map(item => item.text).join("\n\n"),
      metadata: { ...part.metadata, experimental: { ...part.metadata!.experimental as object, instructions } } }
  })
}

// Only whole documents in known update envelopes qualify. Never search inside a diff or quoted example.
function projectUpdate(text: string, target: ProjectionTarget): string {
  const prefix = /^(?:The instructions changed:|New instructions apply from:)\n\n?/.exec(text)
  const start = prefix === null ? 0 : prefix[0].length
  const payload = text.slice(start)
  const blocks = systemBlocks(payload)
  if (blocks === undefined) return text.slice(0, start) + projectGeneratedInstructions(payload, target).text
  const projected = blocks.map(block => project(block, target))
  return projected.every((block, index) => block === blocks[index]) ? text : text.slice(0, start) + render(projected)
}

function dedupeMessages(messages: readonly RequestMessage[], known: Known, target: ProjectionTarget): RequestMessage[] {
  return messages.flatMap((message): RequestMessage[] => {
    if (message.role === "system") {
      // Text shown earlier may no longer be what applies, so a later copy of it is news again.
      // Servers or skills connected during a chat are announced here with OpenCode's exact list-update headers.
      const content = message.content.map(part => {
        if (part.type !== "text") return part
        const text = isMcpServerAnnouncement(part.text) ? dedupeMcpServers(part.text)
          : isMcpSkillAnnouncement(part.text) ? dedupeMcpSkills(part.text) : projectUpdate(part.text, target)
        if (UPDATE.test(part.text) || (text !== part.text && part.text.startsWith("<!-- opencode:instructions"))) known.clear()
        return text === part.text ? part : { ...part, text }
      })
      return [content.some((part, index) => part !== message.content[index]) ? { ...message, content } : message]
    }
    if (message.role !== "user" || message.content.length !== 1) return [message]
    const paths = instructionPaths(message)
    const [part] = message.content
    if (paths === undefined || part.type !== "text") return [message]
    const blocks = messageBlocks(part.text, paths)
    if (blocks === undefined) return [message]
    const kept = blocks.map(block => project(block, target)).filter(block => {
      const key = hash(block.body)
      if (known.has(key)) return false
      known.set(key, block.path)
      return true
    })
    if (kept.length === blocks.length && kept.every((block, index) => block === blocks[index])) return [message]
    return kept.length === 0
      ? []
      : [{
          ...message,
          metadata: {
            ...message.metadata,
            instruction: {
              ...(message.metadata?.instruction as object),
              paths: kept.map(block => block.path),
            },
          },
          content: [{ ...part, text: render(kept) }],
        }]
  })
}

/** Removes repeated instruction files and MCP guidance from one request. Each decision depends only on what precedes it in the request,
 * so a later request that extends this one repeats the same bytes. Inputs are never edited in place. */
export function dedupeInstructions<Request extends Pick<SessionRequest, "system" | "messages">>(request: Request, target: ProjectionTarget = "full"): Pick<SessionRequest, "system" | "messages"> {
  const known: Known = new Map()
  const system = dedupeSystem(request.system, known, target)
  return { system, messages: dedupeMessages(request.messages, known, target) }
}

async function readTarget(ctx: Plugin.Context, key: string): Promise<ProjectionTarget | undefined> {
  try {
    const saved = await ctx.storage?.get(key)
    if (saved === undefined || saved === "primary" || saved === "subagent" || saved === "full") return saved
    console.warn("instruction-dedup: invalid stored session scope; retaining full instructions")
  } catch {
    console.warn("instruction-dedup: could not read stored session scope; retaining full instructions")
  }
  return "full"
}

// Storage has no conditional set. Serialize the final check and write across instances of this module.
const writes = new Map<string, Promise<void>>()

async function resolveTarget(ctx: Plugin.Context, sessionID: SessionRequest["sessionID"]): Promise<ProjectionTarget> {
  const key = `scope/${sessionID}`
  const saved = await readTarget(ctx, key)
  if (saved !== undefined) return saved
  let target: ProjectionTarget = "full"
  try {
    const session = await ctx.session.get({ sessionID })
    if (session?.id === sessionID) {
      if (session.parentID == null) target = "primary"
      else if (typeof session.parentID === "string" && session.parentID.length > 0) target = "subagent"
    }
  } catch {
    // Even a transient lookup failure fixes the prefix for the lifetime of this session.
  }
  if (ctx.storage === undefined) return target
  const previous = writes.get(key)
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  writes.set(key, promise)
  try {
    await previous
    const concurrent = await readTarget(ctx, key)
    if (concurrent !== undefined) return concurrent
    await ctx.storage.set(key, target)
  } catch {
    console.warn("instruction-dedup: could not persist session scope; retaining in memory")
  } finally {
    release()
    if (writes.get(key) === promise) writes.delete(key)
  }
  return target
}

// Share resolved session scopes across plugin hot-reloads in the same process so a transient
// storage read failure after reload cannot flip an already-established session scope.
const SHARED_TARGETS_KEY = Symbol.for("local.instruction-dedup.targets.v1")
type SharedTargets = Map<string, Promise<ProjectionTarget>>
function sharedTargets(): SharedTargets {
  const host = globalThis as Record<symbol, SharedTargets | undefined>
  let map = host[SHARED_TARGETS_KEY]
  if (map === undefined) {
    map = new Map()
    host[SHARED_TARGETS_KEY] = map
  }
  return map
}

export function createInstructionDedupPlugin(): Plugin.Plugin {
  return {
    id: "local.instruction-dedup",
    async setup(ctx) {
      const locationDir = ctx.location?.directory
      const targets = locationDir ? sharedTargets() : new Map<string, Promise<ProjectionTarget>>()
      const scopeKey = (sessionID: string) => (locationDir ? `${locationDir}\0${sessionID}` : sessionID)
      // Compaction and generation replay the chat's cached prefix, so they need the same edits as its turns.
      for (const kind of ["context", "compaction", "generate"] as const) {
        await ctx.session.hook(kind, async event => {
          const cacheKey = scopeKey(event.sessionID)
          let target = targets.get(cacheKey)
          if (target === undefined) {
            target = resolveTarget(ctx, event.sessionID)
            targets.set(cacheKey, target)
          }
          Object.assign(event, dedupeInstructions(event, await target))
        })
      }
    },
  }
}
