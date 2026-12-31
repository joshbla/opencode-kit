/** One server's entry, as OpenCode renders it. Every body line is indented, so a body cannot close the entry early. */
const SERVER = /^ {2}<server name="([^\n]*)">\n((?: {4}[^\n]*\n)*) {2}<\/server>$/gm
/** OpenCode's own first line, which names the server's Code Mode namespace. */
const ROUTING = /^ {4}Use tools from this server through `execute` under `(tools\["(?:[^"\\\n]|\\.)*"\])`\.\n/
const SKILL = /^ {2}<skill>\n {4}<id>([^<>\n]*)<\/id>\n {4}<name>([^\n]*)<\/name>\n {4}<description>([\s\S]*?)<\/description>\n {2}<\/skill>$/gm
/** Exact headers OpenCode renders for MCP server guidance updates (`packages/core/src/mcp/instructions.ts`). */
const MCP_SERVER_ANNOUNCEMENT = /^(?:<mcp_instructions>\n|The available MCP server instructions have changed\. This list supersedes the previous one\.|New MCP server instructions are available in addition to those previously listed:|The following MCP server instructions have changed\. Each entry replaces the previously listed server with the same name:)/
/** Exact headers OpenCode renders for skill catalog updates (`packages/core/src/skill/instructions.ts`). */
const MCP_SKILL_ANNOUNCEMENT = /^(?:The available skills have changed\. This list supersedes the previous available skills list\.|New skills are available in addition to those previously listed:|The following skills have changed\. Each entry replaces the previously listed skill with the same ID:)/

export const isMcpServerAnnouncement = (text: string): boolean => MCP_SERVER_ANNOUNCEMENT.test(text)
export const isMcpSkillAnnouncement = (text: string): boolean => MCP_SKILL_ANNOUNCEMENT.test(text)

/** Replaces server instructions that repeat an earlier server's in the same text with a pointer to it. The entry and its
 * routing line stay, so the server remains known and callable. */
export function dedupeMcpServers(text: string): string {
  const known = new Map<string, string>()
  return text.replace(SERVER, (entry: string, server: string, body: string) => {
    const routing = ROUTING.exec(body)
    const key = routing === null ? body : body.replaceAll(routing[1], "tools[]")
    const shown = known.get(key)
    if (shown === undefined) {
      known.set(key, server)
      return entry
    }
    const kept = routing === null ? "" : routing[0]
    const pointer = `    (Same instructions as server "${shown}" above; they apply to this server's own tools.)\n`
    return pointer.length >= body.length - kept.length ? entry : `  <server name="${server}">\n${kept}${pointer}  </server>`
  })
}

/** Replaces the description of an MCP skill that another server already lists in the same text with a pointer to it.
 * OpenCode's MCP skill plugin registers each MCP skill with `<id>` and `<name>` both equal to `<server>:<skill>`
 * (`packages/core/src/plugin/mcp-skill.ts`), so requiring `name === id` avoids touching local or plugin skills. */
export function dedupeMcpSkills(text: string): string {
  const known = new Map<string, string>()
  return text.replace(SKILL, (entry: string, id: string, name: string, description: string) => {
    const colon = id.indexOf(":")
    if (colon <= 0 || name !== id) return entry
    const key = JSON.stringify([id.slice(colon + 1), description])
    const shown = known.get(key)
    if (shown === undefined) {
      known.set(key, id)
      return entry
    }
    const pointer = `Same as ${shown}, for server ${id.slice(0, colon)}.`
    return pointer.length >= description.length ? entry
      : `  <skill>\n    <id>${id}</id>\n    <name>${name}</name>\n    <description>${pointer}</description>\n  </skill>`
  })
}
