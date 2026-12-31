import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, isAbsolute } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { createCommandForms, type CommandFormField } from "@opencode-kit/core/command-form"
import { withKitMetadata } from "@opencode-kit/core/messages"
import { createMessageID } from "@opencode-kit/core/runtime"
import { recordNotice } from "@opencode-kit/core/notice-origin"
import { provideIsAway } from "@opencode-kit/core/user-attention"

export const label = "AFK (OpenCode local plugin)"
export const ENTRY_KEY = "afk"
export type AfkOptions = { stateFile: string }
/** The user is away; `note` is the text typed after the command, if any. */
export type Away = { note?: string }
/** `all` applies to every main conversation, including new ones. A conversation's
 * own entry wins over it: an `Away` from /afk, or "back" from /afk back while
 * `all` is on. AFK is off everywhere when the state file is absent. */
export type AfkState = { all?: Away; sessions: { [sessionID: string]: Away | "back" } }
/** One /afk invocation: which conversations it covers, and the away state it sets, or undefined for back. */
export type AfkCommand = { all: boolean; away: Away | undefined }

export const emptyState = (): AfkState => ({ sessions: {} })

export function afkOptions(options: Readonly<Record<string, unknown>>): AfkOptions {
  if (typeof options.stateFile !== "string" || !isAbsolute(options.stateFile)) throw new Error("AFK needs an absolute stateFile path")
  return { stateFile: options.stateFile }
}

export function awayNotice(state: Away): string {
  const note = state.note === undefined ? "" : ` and left this note: "${state.note}"`
  return `${label}: The user is away from the computer${note}. Only the user's /afk command changes this: a message from the user does not mean ` +
    "they are back. While away they may check in from their phone, or pass by the computer, and send a message. Answer it in this conversation, " +
    "do not page them about anything that message already answered, and keep treating them as away afterwards: anything else written here may " +
    "go unseen until they return. When the user must act or decide before the work can go well, page them with the page tool, putting every open " +
    "question in one page, and keep going with all the work that does not depend on their answer. This applies until a notice from this plugin says the user is back; a message saying so does not count."
}

export const backNotice = `${label}: The user is back and reading this conversation again. The earlier away notice no longer applies.`

export function confirmation(command: AfkCommand): string {
  const note = command.away?.note === undefined ? "" : ` Note: "${command.away.note}".`
  if (command.all && command.away !== undefined) return `${label}: AFK is on for every main conversation on this computer, including new ones.${note} ` +
    "Each is told the user is away at its next step. Use /afk back all to turn it off everywhere."
  if (command.all) return `${label}: AFK is off for every conversation on this computer. Main conversations that were told the user is away will be told they are back at their next step.`
  if (command.away !== undefined) return `${label}: AFK is on for this conversation.${note} Use /afk back to turn it off here.`
  return `${label}: AFK is off for this conversation.`
}

function isAway(value: unknown): value is Away {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.every(key => key === "note") && (!keys.includes("note") || typeof (value as { note: unknown }).note === "string")
}

/** The state file is shared by every plugin instance and service process, so it is read fresh each time. */
export async function readState(path: string): Promise<AfkState> {
  let raw: string
  try { raw = await readFile(path, "utf8") }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState()
    throw error
  }
  const malformed = new Error(`AFK state is malformed: ${path}; /afk all or /afk back all replaces it`)
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch { throw malformed }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw malformed
  const { all, sessions } = parsed as { all?: unknown; sessions?: unknown }
  const valid = Object.keys(parsed).every(key => key === "all" || key === "sessions") && (all === undefined || isAway(all)) &&
    sessions !== null && typeof sessions === "object" && !Array.isArray(sessions) &&
    Object.values(sessions).every(entry => entry === "back" || isAway(entry))
  if (!valid) throw malformed
  return parsed as AfkState
}

/** Writes the state, or removes the file when AFK is off everywhere. */
export async function writeState(path: string, state: AfkState): Promise<void> {
  if (state.all === undefined && Object.keys(state.sessions).length === 0) { await rm(path, { force: true }); return }
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(state))
  await rename(temp, path)
}

/** The text after /afk, collapsed to one line. "back" on its own turns AFK off here, and
 * "back all" (or "all back") everywhere. Otherwise a leading "all" widens it to every
 * conversation and the rest is the note. */
export function parseCommand(text: string): AfkCommand {
  const words = text.replace(/\s+/g, " ").trim()
  const lower = words.toLowerCase()
  if (lower === "back") return { all: false, away: undefined }
  if (lower === "back all" || lower === "all back") return { all: true, away: undefined }
  const all = /^all( |$)/i.test(words)
  const note = all ? words.slice(3).trim() : words
  return { all, away: note === "" ? {} : { note } }
}

// Commands sharing a state file in this process run one at a time, so two chats'
// /afk cannot both read the same state and drop each other's entry.
const updates = new Map<string, Promise<void>>()

/** Applies a command to the state file. The all forms replace everything without
 * reading it, so they also recover from a malformed file. */
export function runCommand(path: string, sessionID: string, command: AfkCommand): Promise<void> {
  const previous = updates.get(path)
  const run = (async () => {
    if (previous !== undefined) await previous.catch(() => {})
    await writeState(path, applyCommand(command.all ? emptyState() : await readState(path), sessionID, command))
  })()
  updates.set(path, run)
  return run.finally(() => { if (updates.get(path) === run) updates.delete(path) })
}

/** /afk all and /afk back all replace every conversation's own choice. */
export function applyCommand(state: AfkState, sessionID: string, command: AfkCommand): AfkState {
  if (command.all) return command.away === undefined ? emptyState() : { all: command.away, sessions: {} }
  const sessions = { ...state.sessions }
  if (command.away !== undefined) sessions[sessionID] = command.away
  else if (state.all !== undefined) sessions[sessionID] = "back"
  else delete sessions[sessionID]
  return { ...state, sessions }
}

/** What a conversation should currently be told: away with a note, or present. */
export function awayFor(state: AfkState, sessionID: string): Away | undefined {
  const own = state.sessions[sessionID]
  if (own === "back") return undefined
  return own === undefined ? state.all : own
}

/** The form answer that stands for `/afk` with nothing after it, since a form cannot return an empty choice. */
const ON_HERE = "__afk_on__"
const turnOnHere = { value: ON_HERE, label: "Turn AFK on (this chat)" }
const turnOnAll = { value: "all", label: "Turn AFK on (all chats)" }
const backHere = { value: "back", label: "I'm back (this chat)" }
const backAll = { value: "back all", label: "I'm back (all chats)" }

/** What /afk asks when nothing follows it, likeliest choice first. `state` is undefined when the file could not be read. */
export function afkField(state: AfkState | undefined, sessionID: string): CommandFormField {
  const cancel = { value: "cancel", label: "Cancel" }
  // Only the all forms replace an unreadable file, so a note for this chat is not offered.
  if (state === undefined) return {
    key: "action", title: "AFK status",
    description: "The saved AFK state could not be read. Turning AFK on or off for all chats replaces it.",
    options: [turnOnAll, backAll, cancel],
  }
  const field = (summary: string, options: CommandFormField["options"]): CommandFormField => ({
    key: "action", title: "AFK status", custom: true,
    description: `${summary} Choose an option or type a custom away note.`,
    options: [...options, cancel],
  })
  const away = awayFor(state, sessionID)
  if (away === undefined) return state.all === undefined
    ? field("AFK is off for this chat.", [turnOnHere, turnOnAll])
    : field("AFK is off for this chat but on for all others.", [turnOnHere, turnOnAll, backAll])
  const note = away.note === undefined ? "" : ` Note: "${away.note}".`
  return state.all === undefined
    ? field(`AFK is on for this chat.${note}`, [backHere, backAll, turnOnAll])
    : field(`AFK is on for this chat and by default for all others.${note}`, [backHere, backAll])
}

type EntryHost = {
  list(input: { sessionID: string }): Promise<readonly { key: string; value: unknown }[]>
  put(input: { sessionID: string; key: string; value: string }): Promise<void>
}

/** Keeps each main conversation's AFK entry in step with the state file. A
 * session is told only when it takes a step or receives a prompt, so idle chats
 * are never woken. A session that was never told the user is away gets no
 * back notice. */
export class Notices {
  // The entry value each session currently holds, or null when it has none.
  private told = new Map<string, string | null>()
  private roots = new Map<string, boolean>()
  private chains = new Map<string, Promise<void>>()
  private readonly options: AfkOptions
  private readonly entries: EntryHost
  private readonly isRoot: (sessionID: string) => Promise<boolean>
  constructor(options: AfkOptions, entries: EntryHost, isRoot: (sessionID: string) => Promise<boolean>) {
    this.options = options
    this.entries = entries
    this.isRoot = isRoot
  }

  reconcile(sessionID: string): Promise<void> {
    const previous = this.chains.get(sessionID)
    const run = (async () => {
      if (previous !== undefined) await previous.catch(() => {})
      await this.apply(sessionID)
    })()
    this.chains.set(sessionID, run)
    return run.finally(() => { if (this.chains.get(sessionID) === run) this.chains.delete(sessionID) })
  }

  private async apply(sessionID: string) {
    let root = this.roots.get(sessionID)
    if (root === undefined) {
      root = await this.isRoot(sessionID)
      this.roots.set(sessionID, root)
    }
    if (!root) return
    const away = awayFor(await readState(this.options.stateFile), sessionID)
    if (!this.told.has(sessionID)) {
      // After a restart, the entry already in the session says what it was told.
      const existing = (await this.entries.list({ sessionID })).find(entry => entry.key === ENTRY_KEY)
      this.told.set(sessionID, typeof existing?.value === "string" ? existing.value : null)
    }
    const told = this.told.get(sessionID)
    const wanted = away !== undefined ? awayNotice(away) : told === null || told === backNotice ? undefined : backNotice
    if (wanted === undefined || wanted === told) return
    await this.entries.put({ sessionID, key: ENTRY_KEY, value: wanted })
    this.told.set(sessionID, wanted)
  }
}

export function createAfkPlugin(): Plugin.Plugin {
  return {
    id: "local.afk",
    async setup(ctx) {
      const options = afkOptions(ctx.options)
      const notices = new Notices(options, {
        list: input => ctx.session.instructions.entry.list(input),
        put: input => ctx.session.instructions.entry.put(input),
      }, async sessionID => (await ctx.session.get({ sessionID })).parentID === undefined)
      const warned = new Set<string>()
      const reconcile = (sessionID: string) => notices.reconcile(sessionID).catch(() => {
        if (warned.has(sessionID)) return
        warned.add(sessionID)
        console.warn(`AFK notice unavailable for ${sessionID}; work continues.`)
      })
      async function notice(sessionID: string, text: string, description: string) {
        await ctx.session.synthetic({
          sessionID,
          id: recordNotice("command", sessionID, createMessageID(), text),
          text,
          description,
          metadata: withKitMetadata(undefined, { kind: "command", origin: "command" }),
          resume: false,
        })
      }
      const confirm = (sessionID: string, command: AfkCommand) =>
        notice(sessionID, confirmation(command), `AFK ${command.away === undefined ? "off" : "on"}${command.all ? " everywhere" : ""}`)
      async function afk(sessionID: string, text: string) {
        const command = parseCommand(text)
        await runCommand(options.stateFile, sessionID, command)
        await confirm(sessionID, command)
      }
      const forms = await createCommandForms(ctx, { prefix: "frm_cmd_afk_" })
      async function ask(sessionID: string) {
        const state = await readState(options.stateFile).catch(() => undefined)
        await forms.open({
          sessionID, title: "AFK", field: afkField(state, sessionID),
          async onAnswer(value) {
            const command = parseCommand(value === ON_HERE ? "" : value)
            try { await runCommand(options.stateFile, sessionID, command) }
            catch (error) {
              // A form answer has no command left to fail, so the chat is told instead. The error can name local paths.
              console.warn(`AFK could not be changed for ${sessionID}: ${String(error)}`)
              await notice(sessionID, `${label}: AFK was not changed because its saved state could not be updated. If that state is damaged, /afk all or /afk back all replaces it.`, "AFK not changed")
              return
            }
            try { await confirm(sessionID, command) }
            catch (error) { console.warn(`AFK was changed for ${sessionID}, but its confirmation could not be shown: ${String(error)}`) }
          },
        })
      }

      await ctx.command.transform(editor => {
        editor.add({
          name: "afk", description: "/afk to choose; /afk <note> or /afk back for this conversation; /afk all [note] or /afk back all for every conversation",
          async execute({ sessionID, prompt }) {
            const main = prompt.text.trim() === "" && (await ctx.session.get({ sessionID })).parentID === undefined
            await (main ? ask(sessionID) : afk(sessionID, prompt.text))
          },
        })
      })
      // A prompt sent to an idle chat is awaited so it carries the notice on its own
      // request; other steps are told at the next boundary without being delayed.
      await ctx.session.hook("prompt", event => reconcile(event.sessionID))
      await ctx.session.hook("context", event => { void reconcile(event.sessionID) })
      await ctx.tool.hook("execute.after", event => reconcile(event.sessionID))
      const withdraw = provideIsAway(ctx.location.directory, async sessionID => awayFor(await readState(options.stateFile), sessionID) !== undefined)
      return async () => { withdraw(); await forms.dispose() }
    },
  }
}
