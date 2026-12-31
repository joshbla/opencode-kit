import { setTimeout as delay } from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"
import {
  collectProcessDecisions,
  registerCompletionGuard,
  registerProcessDecisions,
  registerWrapUpContributor,
} from "@opencode-kit/core/capabilities"
import { createMessageID } from "@opencode-kit/core/runtime"
import { HARNESS_MACHINE, harnessBackground, hasHarnessForSession, hasHarnessRuntime, stopHarnessItem } from "@opencode-kit/core/harness-runtime"
import type { Decision, ProcessItem, ScannedItem, StopOutcome } from "../process-ownership-types.ts"

export type { Decision, ProcessItem, ScannedItem, StopOutcome } from "../process-ownership-types.ts"

// ---- Contract with the collector (process-ownership-scan.ts) ----

export type ScanResult = {
  supported: boolean
  verified?: boolean
  unverifiedReason?: string
  items: ScannedItem[]
}
export type Scanner = {
  scan(options: { since?: number; sessions?: readonly string[] }): Promise<ScanResult>
  stop(item: ScannedItem): Promise<StopOutcome>
  verify?(): Promise<{ supported: boolean; verified: boolean; reason?: string }>
}

export const NAMESPACE = "processes"
export const ENTRY_KEY = "process-ownership"
export const handUpDescription = "Processes left running"
export const trackingOffDescription = "Process ownership tracking off"
const PREFIX = "item/"
const REASON_MAX = 200
const COMMAND_MAX = 200
const LOCAL = "local"

type Clock = () => number
type SessionInfo = { parentID?: string; title?: string; agent?: string; model?: { providerID?: string } }
type Lookup = (sessionID: string) => Promise<SessionInfo | undefined>

// ---- Formatting ----

function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  return hours < 48 ? `${hours}h${minutes % 60 === 0 ? "" : `${minutes % 60}m`}` : `${Math.floor(hours / 24)}d`
}

function ownerLabel(owner: string, info: SessionInfo | undefined): string {
  if (info === undefined) return owner
  const agent = info.parentID === undefined ? "main chat" : info.agent ?? "sub-agent"
  return `${agent}${info.title === undefined || info.title === "" ? "" : ` "${info.title}"`} (${owner})`
}

/** One compact line per item. `now` undefined leaves out age and memory, which
 * change between reads, for text that must stay identical while nothing is decided. */
export function line(item: ScannedItem & { decision?: Decision }, info: SessionInfo | undefined, now: number | undefined): string {
  const parts = [item.ref, item.kind, item.executable, ownerLabel(item.owner, info), item.machine.id]
  if (now !== undefined) parts.push(age(now - item.started))
  if (now !== undefined && item.rssMB !== undefined) parts.push(`${Math.round(item.rssMB)} MB`)
  if (item.decision !== undefined) parts.push(item.decision.state === "open" ? "open" : `kept: ${item.decision.reason}`)
  if (item.machine.id === HARNESS_MACHINE) parts.push("runs inside this chat's Antigravity process: closing one closes all of them, and none survives a handoff")
  return parts.join(" · ")
}

function detailLines(item: ProcessItem): string[] {
  const out = []
  if (item.processes !== undefined) out.push(`  processes: ${item.processes}`)
  if (item.cwd !== undefined) out.push(`  cwd: ${item.cwd}`)
  if (item.origin !== undefined) out.push(`  started by: ${item.origin.command}`)
  if (item.decision.state === "kept") out.push(`  kept by ${item.decision.by}`)
  return out
}

const decideHint = `Close with ${NAMESPACE}.close({ refs }) or keep with ${NAMESPACE}.keep({ refs, reason }).`
const DEFAULT_UNVERIFIED_REASON = "process ownership could not be verified on this platform."

const SCAN_FAILED = `The process scan or record store failed; some actions may have completed. Run ${NAMESPACE}.list to check the current state.`

export function trackingOffNotice(reason?: string, harnessTracked = false): string {
  const scope = harnessTracked
    ? "Local processes are not attributed or gated until ownership can be verified; work inside Antigravity is still tracked and gated."
    : "No processes are attributed or gated until ownership can be verified."
  return `Process ownership tracking is off on this machine (${reason ?? DEFAULT_UNVERIFIED_REASON}). ${scope}`
}

export function shellNote(items: readonly ScannedItem[]): string {
  const list = items.map(item => `${item.ref} ${item.kind} ${item.executable}`).join("; ")
  return [
    "",
    `Left running and recorded as yours (process-ownership plugin): ${list}.`,
    `Before you finish, ${decideHint.charAt(0).toLowerCase()}${decideHint.slice(1)}`,
  ].join("\n")
}

// ---- Session tree helpers ----

/** Whether `sessionID` is `ancestor` or one of its descendants, walking parent links upward. */
export async function within(lookup: Lookup, sessionID: string, ancestor: string): Promise<boolean> {
  const seen = new Set<string>()
  let current: string | undefined = sessionID
  while (current !== undefined && !seen.has(current)) {
    if (current === ancestor) return true
    seen.add(current)
    current = (await lookup(current))?.parentID
  }
  return false
}

function cachedLookup(ctx: Plugin.Context): Lookup {
  const cache = new Map<string, Promise<SessionInfo | undefined>>()
  return sessionID => {
    let found = cache.get(sessionID)
    if (found === undefined) {
      found = ctx.session.get({ sessionID: sessionID as never }).then(
        session => ({ parentID: session.parentID ?? undefined, title: session.title, agent: session.agent, model: (session as { model?: { providerID?: string } }).model }),
        () => undefined)
      cache.set(sessionID, found)
    }
    return found
  }
}

/** The running-items line for /done, from a fresh scan of the chat's tree. Items
 * kept on purpose are listed separately without asking again; without the
 * ownership plugin loaded, every item is listed as undecided. Undefined when
 * nothing is running, the platform is unsupported or the scan fails, so the
 * wrap-up continues without it. */
export async function runningNote(ctx: Plugin.Context, sessionID: string, scan: Scanner["scan"], clock: Clock = Date.now): Promise<string | undefined> {
  try {
    const harness = harnessBackground()
    const scanned = await scan({}).catch((error: unknown): ScanResult => {
      if (harness.length === 0) throw error
      return { supported: true, verified: false, items: [] }
    })
    const local = scanned.supported && scanned.verified !== false
    if (!local && harness.length === 0) return undefined
    const result = { items: [...(local ? scanned.items : []), ...harness] }
    const lookup = cachedLookup(ctx)
    const mine: ScannedItem[] = []
    for (const item of result.items) if (await within(lookup, item.owner, sessionID)) mine.push(item)
    if (mine.length === 0) return undefined
    const decisions = await collectProcessDecisions()
    const now = clock()
    const render = (items: ScannedItem[]) => Promise.all(items.map(async item =>
      `- ${line({ ...item, decision: decisions.get(item.ref) }, await lookup(item.owner), now)}`))
    const kept = mine.filter(item => decisions.get(item.ref)?.state === "kept")
    const open = mine.filter(item => !kept.includes(item))
    const out: string[] = []
    if (open.length > 0) out.push(`Still running from this chat, undecided (process-ownership plugin). ${decideHint} Keep only what should outlive this session, with a reason.`, ...await render(open))
    if (kept.length > 0) out.push(`${open.length > 0 ? "\n" : ""}Kept on purpose and still running from this chat (process-ownership plugin); close any that are no longer wanted:`, ...await render(kept))
    return out.join("\n")
  } catch {
    console.warn(`Running-process note unavailable for /done in ${sessionID}; the wrap-up continues without it.`)
    return undefined
  }
}

// ---- Records ----

type Store = Pick<Plugin.Context["storage"], "get" | "set" | "remove" | "scan">

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

function isDecision(value: unknown): value is Decision {
  if (!isRecord(value)) return false
  if (value.state === "open") return true
  return value.state === "kept" && typeof value.reason === "string" && typeof value.by === "string" && typeof value.at === "number"
}

/** Stored records are validated before use, so malformed state is skipped rather than breaking every gate. */
export function isItem(value: unknown): value is ProcessItem {
  return isRecord(value) && typeof value.ref === "string" && typeof value.owner === "string" && typeof value.pid === "number"
    && typeof value.started === "number" && typeof value.kind === "string" && typeof value.executable === "string"
    && isRecord(value.machine) && typeof value.machine.id === "string" && isRecord(value.stop) && typeof value.stop.method === "string"
    && typeof value.firstSeen === "number" && isDecision(value.decision)
}

// Memory and process count change on every scan; they are shown from the latest
// scan but never stored, so a refresh writes only records it creates.
function stored(item: ProcessItem): ProcessItem {
  const { rssMB: _rss, processes: _processes, ...rest } = item
  return rest
}

/** Whether the process scan can speak for local processes. */
type LocalCoverage = "verified" | "unverified" | "unsupported" | "failed"
type Refreshed = { items: ProcessItem[]; created: ProcessItem[]; unrecorded: ProcessItem[]; local: LocalCoverage; unverifiedReason?: string; staleLocal?: ProcessItem[] }

/** A scan narrowed to what started during one shell call. New local processes are
 * returned as `unrecorded`, not stored, because many exit moments later. Those in
 * `settling` are stored once `confirm` is set, and forgotten if they have gone. */
type ShellScan = {
  since: number
  origin: { owner: string; callID: string; command: string }
  settling: ReadonlySet<string>
  confirm: boolean
}

/** Why local processes are missing from a refresh, or undefined when they are all there. */
function localGap(current: Refreshed, harnessTracked: boolean): string | undefined {
  if (current.local === "verified") return undefined
  if (current.local === "unverified") return trackingOffNotice(current.unverifiedReason, harnessTracked)
  return current.local === "unsupported" ? "Process ownership is not supported on this platform." : SCAN_FAILED
}

export class Records {
  private chain: Promise<unknown> = Promise.resolve()
  private readonly store: Store
  private readonly scanner: Scanner
  private readonly clock: Clock
  constructor(store: Store, scanner: Scanner, clock: Clock = Date.now) {
    this.store = store
    this.scanner = scanner
    this.clock = clock
  }

  async all(): Promise<ProcessItem[]> {
    const items: ProcessItem[] = []
    let after: string | undefined
    do {
      const page = await this.store.scan({ prefix: PREFIX, after })
      for (const entry of page.entries) if (isItem(entry.value)) items.push(entry.value)
      after = page.next
    } while (after !== undefined)
    return items
  }

  private serialized<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => {})
    return next
  }

  /** Scans and reconciles stored records. A full scan (no `shell`) also removes
   * local records whose process is gone. Returns the current records and those
   * created by this refresh. Local processes are among them only when `local` is
   * "verified". Work a harness reports itself needs no scan, so it is always
   * there and says nothing about whether local processes are tracked. */
  refresh(shell?: ShellScan) {
    return this.serialized(async (): Promise<Refreshed> => {
      const result = await this.scanner.scan(shell === undefined ? {} : { since: shell.since }).catch(() => undefined)
      const coverage: LocalCoverage = result === undefined ? "failed" : !result.supported ? "unsupported" : result.verified === false ? "unverified" : "verified"
      const local = result !== undefined && coverage === "verified" ? result.items : undefined
      const storedItems = await this.all()
      const staleLocal = coverage === "failed" ? storedItems.filter(item => item.machine.id !== HARNESS_MACHINE) : undefined
      const existing = new Map(storedItems.filter(item => local !== undefined || item.machine.id === HARNESS_MACHINE).map(item => [item.ref, item]))
      const now = this.clock()
      const created: ProcessItem[] = []
      const unrecorded: ProcessItem[] = []
      const seen = new Set<string>()
      for (const scanned of [...(local === undefined ? [] : local), ...harnessBackground()]) {
        seen.add(scanned.ref)
        const previous = existing.get(scanned.ref)
        const confirmed = shell !== undefined && shell.confirm && shell.settling.has(scanned.ref)
        const origin = confirmed && shell.origin.owner === scanned.owner
          ? { callID: shell.origin.callID, command: shell.origin.command.slice(0, COMMAND_MAX) } : undefined
        // A full scan may have recorded a settling process first, without its origin.
        const addOrigin = origin !== undefined && previous?.origin === undefined
        const item: ProcessItem = {
          ...(previous === undefined
            ? { ...scanned, firstSeen: now, decision: { state: "open" } }
            : { ...previous, rssMB: scanned.rssMB, processes: scanned.processes }),
          ...(addOrigin ? { origin } : {}),
        }
        if (previous === undefined && shell !== undefined && scanned.machine.id === LOCAL && !confirmed) {
          unrecorded.push(item)
          continue
        }
        if (previous === undefined) created.push(item)
        if (previous === undefined || addOrigin) await this.store.set(PREFIX + item.ref, stored(item) as never)
        existing.set(item.ref, item)
      }
      for (const [ref, item] of existing) {
        if (seen.has(ref)) continue
        // A narrowed scan leaves out older processes; a harness always reports all of its work.
        if (item.machine.id === LOCAL ? shell !== undefined && !shell.settling.has(ref) : item.machine.id !== HARNESS_MACHINE) continue
        await this.store.remove(PREFIX + ref)
        existing.delete(ref)
      }
      return {
        items: [...existing.values()],
        created,
        unrecorded,
        local: coverage,
        ...(staleLocal === undefined ? {} : { staleLocal }),
        ...(result?.unverifiedReason === undefined ? {} : { unverifiedReason: result.unverifiedReason }),
      }
    })
  }

  /** Applies a change to the latest stored record inside the serialized queue, so
   * concurrent decisions and hand-ups never overwrite each other. Returns false
   * when the record is gone or invalid. */
  patch(ref: string, change: (item: ProcessItem) => ProcessItem) {
    return this.serialized(async () => {
      const current = await this.store.get(PREFIX + ref)
      if (!isItem(current)) return false
      await this.store.set(PREFIX + ref, stored(change(current)) as never)
      return true
    })
  }
  remove(ref: string) { return this.serialized(() => this.store.remove(PREFIX + ref)) }
}

// ---- Gates ----

type Gate = { owners: (owner: string) => Promise<boolean> }

/** Which sessions a completion-like call would finish, or undefined when the call completes nothing. */
export async function gateFor(tool: string, input: unknown, caller: string, lookup: Lookup): Promise<Gate | undefined> {
  const value = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>
  if (tool === "orchestration") {
    if (value.action !== "complete") return undefined
    const target = typeof value.sessionID === "string" ? value.sessionID : caller
    const root = (await lookup(target))?.parentID === undefined
    if (root || value.scope === "branch") return { owners: owner => within(lookup, owner, target) }
    return { owners: async owner => owner === target }
  }
  if (tool === "subagent_keep") {
    const drop = Array.isArray(value.drop) ? value.drop.filter((id): id is string => typeof id === "string") : []
    if (drop.length === 0) return undefined
    return { owners: async owner => { for (const id of drop) if (await within(lookup, owner, id)) return true; return false } }
  }
  if (tool === "session_handoff") return { owners: owner => within(lookup, owner, caller) }
  return undefined
}

export function refusal(tool: string, lines: readonly string[], _input?: unknown): string {
  const next = tool === "session_handoff" ? `${decideHint} Name anything you keep in your handoff note.` : decideHint
  return [
    `Refused by the process-ownership plugin: ${tool} would finish sessions that still own undecided running processes. Nothing was changed.`,
    ...lines.map(text => `- ${text}`),
    next,
  ].join("\n")
}

// ---- Plugin ----

/** Waits between the scans that confirm a new process outlives its shell call: 2.5 seconds in all.
 * Command-line tools often leave a detached helper (telemetry, update check) that exits within that time. */
const SETTLE_DELAYS_MS: readonly number[] = [250, 250, 500, 500, 500, 500]

export type ProcessOwnershipOptions = {
  clock?: Clock
  /** At least one delay is needed for new processes to be recorded after a shell call. */
  settleDelaysMs?: readonly number[]
  sleep?: (ms: number) => Promise<unknown>
}

export function createProcessOwnershipPlugin(scanner: Scanner, options: ProcessOwnershipOptions = {}): Plugin.Plugin {
  const { clock = Date.now, settleDelaysMs = SETTLE_DELAYS_MS, sleep = (ms: number) => delay(ms) } = options
  return {
    id: "local.process-ownership",
    async setup(ctx) {
      const records = new Records(ctx.storage, scanner, clock)
      const lifetime = new AbortController()
      const running = new Set<string>()
      const reminderHasHarness = new Set<string>()
      const shellStarts = new Map<string, number>()
      const warned = new Set<string>()
      const warn = (what: string) => { if (warned.has(what)) return; warned.add(what); console.warn(`Process ownership: ${what} failed; work continues.`) }
      let unverifiedLogged = false
      let unverifiedAnnounced = false
      const noteUnverified = (reason?: string) => {
        if (unverifiedLogged) return
        unverifiedLogged = true
        console.warn(trackingOffNotice(reason, hasHarnessRuntime()))
      }
      const clearUnverified = () => {
        unverifiedLogged = false
        unverifiedAnnounced = false
      }
      /** Reports what a refresh says about tracking local processes. Harness work never stands in for it. */
      const noteLocal = (current: Refreshed, what: string) => {
        if (current.local === "verified") clearUnverified()
        if (current.local === "unverified") noteUnverified(current.unverifiedReason)
        if (current.local === "failed") warn(what)
      }
      if (scanner.verify !== undefined) {
        try {
          const check = await scanner.verify()
          if (check.supported && !check.verified) noteUnverified(check.reason)
        } catch {
          warn("startup verification")
        }
      }

      const lines = async (items: readonly ProcessItem[], lookup: Lookup, detail = false, stable = false) => {
        const now = stable ? undefined : clock()
        const out: string[] = []
        for (const item of items) {
          out.push(line(item, await lookup(item.owner), now))
          if (detail) out.push(...detailLines(item))
        }
        return out
      }

      const inTree = async (items: readonly ProcessItem[], lookup: Lookup, root: string) => {
        const out: ProcessItem[] = []
        for (const item of items) if (await within(lookup, item.owner, root)) out.push(item)
        return out
      }

      const chatHasHarness = async (sessionID: string, items: readonly ProcessItem[], lookup: Lookup) =>
        hasHarnessForSession(sessionID, await lookup(sessionID))
        || (await inTree(items, lookup, sessionID)).some(item => item.machine.id === HARNESS_MACHINE)

      /** Items the caller may decide on: its own tree, or any item for a main conversation. */
      const decidable = async (caller: string, refs: readonly string[], lookup: Lookup) => {
        // Main-conversation permission needs a positively identified top-level session.
        const self = await lookup(caller)
        if (self === undefined) return { error: "Your session could not be identified, so nothing was changed. Try again." }
        const root = self.parentID === undefined
        const current = await records.refresh()
        noteLocal(current, "the process scan")
        const byRef = new Map(current.items.map(item => [item.ref, item]))
        // Walks every item's session ancestry, so it runs only when a tracking-off notice needs its wording.
        const harnessTracked = async () => refs.some(ref => byRef.get(ref)?.machine.id === HARNESS_MACHINE)
          || await chatHasHarness(caller, current.items, lookup)
        const gap = localGap(current, current.local === "unverified" && await harnessTracked())
        if (gap !== undefined && !refs.some(ref => byRef.has(ref))) return { error: gap }
        const found: ProcessItem[] = []
        const problems: string[] = []
        for (const ref of refs) {
          const item = byRef.get(ref)
          if (item === undefined) problems.push(gap === undefined ? `${ref}: not recorded (already gone or never found)` : `${ref}: unknown (${gap})`)
          else if (!root && !(await within(lookup, item.owner, caller))) problems.push(`${ref}: owned outside your tree; only main conversations may decide for other chats`)
          else found.push(item)
        }
        return { found, problems, unverifiedReason: current.unverifiedReason, harnessTracked }
      }

      // Tool results never carry collector or storage error text, and never claim
      // nothing changed when a scan, stop or record update may have run partway.
      const safe = <I, C>(run: (input: I, context: C) => Promise<{ content: string }>) => async (input: I, context: C) => {
        try { return await run(input, context) }
        catch { return { content: SCAN_FAILED } }
      }

      await ctx.tool.transform(editor => {
        editor.namespace({ name: NAMESPACE, description: "Long-lived processes agents started (browsers, dev servers, jobs) that outlived their command: list them, close them or keep them with a reason." })
        editor.add({
          name: "list",
          description: "List recorded long-lived processes. scope: tree (default; you and your sub-agents), mine, or machine (everything on this computer). detail adds cwd, starting command and process count.",
          input: {
            type: "object",
            properties: {
              scope: { type: "string", enum: ["tree", "mine", "machine"] },
              detail: { type: "boolean" },
            },
            additionalProperties: false,
          },
          options: { namespace: NAMESPACE, codemode: true },
          execute: safe(async (input: unknown, context: { sessionID: string }) => {
            const { scope = "tree", detail = false } = input as { scope?: "tree" | "mine" | "machine"; detail?: boolean }
            const current = await records.refresh()
            noteLocal(current, "the process scan")
            const lookup = cachedLookup(ctx)
            const items = scope === "machine" ? current.items
              : scope === "mine" ? current.items.filter(item => item.owner === context.sessionID)
              : await inTree(current.items, lookup, context.sessionID)
            const harnessTracked = items.some(item => item.machine.id === HARNESS_MACHINE)
              || hasHarnessForSession(context.sessionID, await lookup(context.sessionID))
            const gap = localGap(current, harnessTracked)
            if (items.length === 0) return { content: gap === undefined ? "No recorded long-lived processes in that scope." : gap }
            const listed = await lines(items.sort((a, b) => a.started - b.started), lookup, detail)
            if (gap !== undefined) listed.push(`Only work inside Antigravity is listed. For all other processes: ${gap}`)
            return { content: listed.join("\n") }
          }),
        })
        editor.add({
          name: "close",
          description: "Stop recorded processes by ref (SIGTERM to the process tree, then SIGKILL after five seconds). Sub-agents may close items in their own tree; main conversations may close any recorded item.",
          input: {
            type: "object",
            properties: { refs: { type: "array", items: { type: "string" }, minItems: 1 } },
            required: ["refs"],
            additionalProperties: false,
          },
          options: { namespace: NAMESPACE, codemode: true },
          execute: safe(async (input: unknown, context: { sessionID: string }) => {
            const { refs } = input as { refs: string[] }
            const checked = await decidable(context.sessionID, refs, cachedLookup(ctx))
            if ("error" in checked) return { content: checked.error as string }
            const out = [...checked.problems]
            let errored = false
            for (const item of checked.found) {
              let outcome: StopOutcome
              try {
                outcome = item.machine.id === HARNESS_MACHINE ? await stopHarnessItem(item) : await scanner.stop(item)
              } catch {
                out.push(`${item.ref}: failed (stop errored)`)
                errored = true
                break
              }
              if (outcome === "unverified") {
                noteUnverified(checked.unverifiedReason)
                out.push(`${item.ref}: refused (${trackingOffNotice(checked.unverifiedReason, await checked.harnessTracked())})`)
                continue
              }
              if (outcome === "busy") {
                out.push(`${item.ref}: not closed (the chat that owns it is in the middle of a reply; try again when it is idle)`)
                continue
              }
              if (outcome !== "failed") {
                try {
                  await records.remove(item.ref)
                } catch {
                  out.push(`${item.ref}: ${outcome} (removing its record failed)`)
                  errored = true
                  break
                }
              }
              out.push(`${item.ref}: ${outcome}`)
            }
            if (errored) out.push(`Stopped after an error; some actions may have completed. Run ${NAMESPACE}.list to check the current state.`)
            return { content: out.join("\n") }
          }),
        })
        editor.add({
          name: "keep",
          description: `Keep recorded processes running on purpose, with a short reason (at most ${REASON_MAX} characters). Kept items stay listed until they exit or are closed. Same scope rules as close.`,
          input: {
            type: "object",
            properties: {
              refs: { type: "array", items: { type: "string" }, minItems: 1 },
              reason: { type: "string", minLength: 1, maxLength: REASON_MAX },
            },
            required: ["refs", "reason"],
            additionalProperties: false,
          },
          options: { namespace: NAMESPACE, codemode: true },
          execute: safe(async (input: unknown, context: { sessionID: string }) => {
            const { refs, reason } = input as { refs: string[]; reason: string }
            const trimmed = reason.trim()
            if (trimmed === "" || trimmed.length > REASON_MAX) return { content: `A reason of 1 to ${REASON_MAX} characters is required. Nothing was changed.` }
            const checked = await decidable(context.sessionID, refs, cachedLookup(ctx))
            if ("error" in checked) return { content: checked.error as string }
            const out = [...checked.problems]
            let errored = false
            for (const item of checked.found) {
              try {
                const kept = await records.patch(item.ref, latest => ({ ...latest, decision: { state: "kept", reason: trimmed, by: context.sessionID, at: clock() } }))
                out.push(`${item.ref}: ${kept ? "kept" : "no longer recorded"}`)
              } catch {
                out.push(`${item.ref}: failed (updating its record failed)`)
                errored = true
                break
              }
            }
            if (errored) out.push(`Stopped after an error; some actions may have completed. Run ${NAMESPACE}.list to check the current state.`)
            return { content: out.join("\n") }
          }),
        })
      })

      const checkCompletionGate = async (targetCtx: Plugin.Context, tool: string, input: unknown, sessionID: string): Promise<string | undefined> => {
        const lookup = cachedLookup(targetCtx)
        const gate = await gateFor(tool, input, sessionID, lookup)
        if (gate === undefined) return undefined
        // Failures while evaluating fail open; only the deliberate refusal below blocks.
        try {
          const current = await records.refresh()
          noteLocal(current, "the completion check")
          const blocking: ProcessItem[] = []
          for (const item of current.items) if (item.decision.state === "open" && await gate.owners(item.owner)) blocking.push(item)
          if (blocking.length > 0) return refusal(tool, await lines(blocking, lookup), input)
        } catch { warn("the completion check") }
        return undefined
      }

      await ctx.tool.hook("execute.before", async event => {
        if (event.tool === "shell") { shellStarts.set(event.id, clock()); return }
        const message = await checkCompletionGate(ctx, event.tool, event.input, event.sessionID)
        if (message !== undefined) throw new Error(message)
      })

      // Processes some shell call is already confirming, so parallel calls in one session never report the same one twice.
      const claimed = new Set<string>()

      /** What a finished shell call left running, recorded once it has outlived the settle delays.
       * Another session's new processes are left to that session's own call and to full scans. */
      const leftRunning = async (since: number, origin: ShellScan["origin"]): Promise<ProcessItem[]> => {
        const settling = new Set<string>()
        const harnessWork: ProcessItem[] = []
        const scan = async (confirm: boolean) => {
          const current = await records.refresh({ since, origin, settling, confirm })
          noteLocal(current, "the shell-call scan")
          harnessWork.push(...current.created.filter(item => item.owner === origin.owner && item.machine.id === HARNESS_MACHINE))
          return current
        }
        try {
          let current = await scan(false)
          for (const [index, ms] of settleDelaysMs.entries()) {
            // A failed scan says nothing about whether a process has gone.
            if (current.local === "verified") {
              const alive = new Set([...current.items, ...current.unrecorded].map(item => item.ref))
              for (const ref of settling) if (!alive.has(ref)) { settling.delete(ref); claimed.delete(ref) }
              // Also picks up a process whose short-lived launcher was all the previous scan saw.
              for (const item of current.unrecorded) {
                if (item.owner !== origin.owner || claimed.has(item.ref)) continue
                settling.add(item.ref)
                claimed.add(item.ref)
              }
            }
            if (settling.size === 0) break
            await sleep(ms)
            if (lifetime.signal.aborted) return harnessWork
            current = await scan(index === settleDelaysMs.length - 1)
          }
          return [...harnessWork, ...current.items.filter(item => settling.has(item.ref) && item.decision.state === "open")]
        } finally {
          for (const ref of settling) claimed.delete(ref)
        }
      }

      await ctx.tool.hook("execute.after", async event => {
        if (event.tool !== "shell") return
        const started = shellStarts.get(event.id)
        shellStarts.delete(event.id)
        if (started === undefined) return
        const command = (event.input as { command?: unknown }).command
        try {
          const mine = await leftRunning(started - 1000,
            { owner: event.sessionID, callID: event.id, command: typeof command === "string" ? command : "" })
          if (event.status !== "completed" || mine.length === 0) return
          const note = shellNote(mine)
          const result = event.result
          const content = result.content === undefined ? note.trimStart()
            : typeof result.content === "string" ? result.content + note
            : [...result.content, { type: "text" as const, text: note.trimStart() }]
          event.result = { ...result, content }
        } catch { warn("the shell-call scan") }
      })

      // A sub-agent's last message is its report, so undecided items pass to the
      // parent as a non-waking note instead of a further turn here. Driven by the
      // execution event: the experimental.idle hook did not reach this plugin for
      // sub-agents in the native probe.
      const handUp = async (sessionID: string) => {
        const lookup = cachedLookup(ctx)
        const parent = (await lookup(sessionID))?.parentID
        if (parent === undefined) return
        const current = await records.refresh()
        noteLocal(current, "the sub-agent hand-up")
        const pending = current.items.filter(item => item.owner === sessionID && item.decision.state === "open" && item.handedUpTo !== parent)
        if (pending.length === 0) return
        const text = [
          `Sub-agent ${sessionID} finished and left these running without deciding; the decision is now yours (process-ownership plugin). ${decideHint}`,
          ...(await lines(pending, lookup)).map(entry => `- ${entry}`),
        ].join("\n")
        await ctx.session.synthetic({ sessionID: parent as never, id: createMessageID(), text, description: handUpDescription, resume: false })
        for (const item of pending) await records.patch(item.ref, latest => ({ ...latest, handedUpTo: parent }))
      }

      // A main conversation reaches a decision point at the user's next prompt.
      await ctx.session.hook("prompt", async event => {
        try {
          const lookup = cachedLookup(ctx)
          if ((await lookup(event.sessionID))?.parentID !== undefined) return
          const current = await records.refresh()
          noteLocal(current, "the prompt-time reminder")
          const harnessInTree = current.local === "failed" || current.local === "unverified"
            ? (await inTree(current.items, lookup, event.sessionID)).some(item => item.machine.id === HARNESS_MACHINE)
            : false
          if (current.local === "failed" && !harnessInTree && !reminderHasHarness.has(event.sessionID)) return
          const existing = (await ctx.session.instructions.entry.list({ sessionID: event.sessionID })).find(entry => entry.key === ENTRY_KEY)
          // A failed scan says nothing new about local processes, so previously recorded local items stay when updating a reminder that involves Antigravity work.
          const items = current.local === "failed" && existing !== undefined && current.staleLocal !== undefined
            ? [...current.items, ...current.staleLocal]
            : current.items
          const open = (await inTree(items, lookup, event.sessionID))
            .filter(item => item.decision.state === "open" && (item.owner === event.sessionID || !running.has(item.owner)))
            .sort((a, b) => a.ref.localeCompare(b.ref))
          const text = open.length === 0 ? undefined
            : [
                `Still running from this chat as of the user's latest message, undecided (process-ownership plugin). ${decideHint} Keep only what should stay up, with a reason.`,
                ...(await lines(open, lookup, false, true)).map(entry => `- ${entry}`),
              ].join("\n")
          if (text === undefined) {
            if (existing !== undefined) await ctx.session.instructions.entry.remove({ sessionID: event.sessionID, key: ENTRY_KEY })
            reminderHasHarness.delete(event.sessionID)
          } else {
            if (existing?.value !== text) {
              await ctx.session.instructions.entry.put({ sessionID: event.sessionID, key: ENTRY_KEY, value: text })
            }
            if (open.some(item => item.machine.id === HARNESS_MACHINE)) reminderHasHarness.add(event.sessionID)
            else reminderHasHarness.delete(event.sessionID)
          }
          if (current.local === "unverified" && !unverifiedAnnounced) {
            unverifiedAnnounced = true
            const harnessTracked = harnessInTree || hasHarnessForSession(event.sessionID, await lookup(event.sessionID))
            const notice = trackingOffNotice(current.unverifiedReason, harnessTracked)
            await ctx.session.synthetic({
              sessionID: event.sessionID as never,
              id: createMessageID(),
              text: notice,
              description: trackingOffDescription,
              resume: false,
            })
          }
        } catch { warn("the prompt-time reminder") }
      })

      void (async () => {
        for await (const event of ctx.event.subscribe({ signal: lifetime.signal, types: ["session.execution.started", "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] })) {
          const sessionID = (event.data as { sessionID: string }).sessionID
          if (event.type === "session.execution.started") running.add(sessionID)
          else running.delete(sessionID)
          if (event.type === "session.execution.succeeded") void handUp(sessionID).catch(() => warn("the sub-agent hand-up"))
        }
      })().catch(() => { if (!lifetime.signal.aborted) warn("the execution-event subscription") })

      // These outlive this location's hooks, so they come last: a setup that fails earlier leaves none behind.
      const disposeDecisions = registerProcessDecisions({
        decisions: async () => new Map((await records.all()).map(item => [item.ref, item.decision])),
      })
      const disposeGuard = registerCompletionGuard({
        check: ({ ctx: targetCtx, tool, input, sessionID }) => checkCompletionGate(targetCtx, tool, input, sessionID),
      })
      const disposeWrapUp = registerWrapUpContributor({
        id: "process-ownership",
        order: 20,
        contribute: ({ ctx: targetCtx, sessionID }) => runningNote(targetCtx, sessionID, scanner.scan, clock),
      })

      return () => {
        lifetime.abort()
        disposeDecisions()
        disposeGuard()
        disposeWrapUp()
      }
    },
  }
}
