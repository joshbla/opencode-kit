import type { Plugin } from "@opencode/plugin"
import { mkdir, readdir, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join } from "node:path"
import { Schema } from "effect"
import type { Post } from "@opencode-kit/core/openrouter-ask"
import { isAutomation } from "@opencode-kit/core/automation-prompt"
import { LEVELS, macBanner, messagesEndpoint, pageOptions, pushover, PushoverRefused, secret, type Banner, type Level, type PageOptions } from "./page-notify.ts"
import { provideSendPage } from "@opencode-kit/core/user-attention"

export { bannerArgs, desktopBundleID, messagesEndpoint, notifier, pageOptions } from "./page-notify.ts"

export const toolName = "page"
export const cancelEndpoint = (tag: string) => `https://api.pushover.net/1/receipts/cancel_by_tag/${encodeURIComponent(tag)}.json`
export const MAX_REASON = 200
/** Pushover repeats an emergency every `retry` seconds until acknowledged, for at most `expire` seconds. */
export const EMERGENCY = { retry: 120, expire: 3600 }
/** One emergency per conversation in this window; more are sent as high priority. */
export const EMERGENCY_INTERVAL = 30 * 60 * 1000

export const description = "Page (\"ping\") the user on their phone and Mac when you need them and they may be away from the screen. " +
  "Use it only when the user must act or decide before the work can go well: call it right before you ask a question, stop for approval, " +
  "or end your turn waiting on them. Do not page for routine progress or a finished task unless the user asked to be paged or pinged. " +
  "Choose the level by what waiting costs, not by how important the work feels: " +
  "\"soon\" = it would help if the user got back within a few minutes (normal alert); " +
  "\"issue\" = a real problem the user should look at promptly, such as a failure, a risky decision or something possibly broken (high-priority alert); " +
  "\"blocker\" = the work is completely stopped and nothing useful can continue until the user responds, or waiting risks real harm such as data loss, " +
  "an outage or wasted paid resources (emergency alert that repeats until acknowledged). Blockers are rare; when unsure, use \"issue\". " +
  `Give a one-line reason under ${MAX_REASON} characters that lets the user judge urgency from a lock screen. ` +
  "Never include code, file contents, secrets, credentials or personal data: the alert passes through an outside service."

/** The page tool's options: the shared Pushover options plus where it records emergencies. */
export function pageToolOptions(options: Readonly<Record<string, unknown>>): PageOptions & { stateDir: string } {
  const { stateDir } = options as { stateDir?: unknown }
  if (typeof stateDir !== "string" || !isAbsolute(stateDir)) throw new Error("Page needs an absolute stateDir path")
  return { ...pageOptions(options), stateDir }
}

/** One file per emergency, named by root conversation and send time. Instances for different projects never share a
 * file, and cleanup removes only the exact files it read, so it cannot remove a newer emergency's record. */
const RECORD = /^([A-Za-z0-9_-]+)\.(\d+)\.json$/

export type EmergencyRecord = { rootID: string; sent: number; path: string }

function checkedRoot(rootID: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(rootID)) throw new Error(`Unexpected conversation ID for an emergency record: ${rootID}`)
  return rootID
}

/** Every recorded emergency still within Pushover's repeat window, optionally for one root. Expired records are removed. */
export async function readEmergencies(dir: string, at: number, rootID?: string): Promise<EmergencyRecord[]> {
  let names: string[]
  try { names = await readdir(dir) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
  const root = rootID === undefined ? undefined : checkedRoot(rootID)
  const live: EmergencyRecord[] = []
  for (const name of names) {
    const match = RECORD.exec(name)
    if (match === null || (root !== undefined && match[1] !== root)) continue
    const record = { rootID: match[1], sent: Number(match[2]), path: join(dir, name) }
    if (at - record.sent < EMERGENCY.expire * 1000) live.push(record)
    else await rm(record.path, { force: true })
  }
  return live
}

/** Records an emergency about to be sent and returns its file. */
export async function writeEmergency(dir: string, rootID: string, sent: number) {
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${checkedRoot(rootID)}.${sent}.json`)
  await writeFile(path, "")
  return path
}

export function createPagePlugin(post: Post = fetch, banner?: Banner, now: () => number = Date.now): Plugin.Plugin {
  const usesDefaultBanner = banner === undefined
  const showMacBanner = banner ?? macBanner
  return {
    id: "local.page",
    async setup(ctx) {
      const desktopOnly = ctx.options.desktopOnly === true
      if (ctx.options.desktopOnly !== undefined && typeof ctx.options.desktopOnly !== "boolean") throw new Error("Invalid desktopOnly setting")
      if (desktopOnly && ctx.options.desktop !== true) throw new Error("Desktop-only paging needs desktop banners")
      if ((ctx.options.desktop === true || desktopOnly) && usesDefaultBanner && process.platform !== "darwin") {
        throw new Error("Desktop banners are currently supported only on macOS")
      }
      const options = desktopOnly ? undefined : pageToolOptions(ctx.options)
      /** Per root conversation, the blocker sends and reply cancels still queued or running, and their queue. */
      const queues = new Map<string, { pending: number; tail: Promise<unknown> }>()
      /** Runs a root conversation's blocker sends and reply cancels one at a time, in order. */
      function serial<T>(rootID: string, work: () => Promise<T>): Promise<T> {
        let queue = queues.get(rootID)
        if (queue === undefined) {
          queue = { pending: 0, tail: Promise.resolve() }
          queues.set(rootID, queue)
        }
        const current = queue
        current.pending++
        const run = current.tail.then(work, work)
        current.tail = run.catch(() => {}).then(() => { if (--current.pending === 0) queues.delete(rootID) })
        return run
      }

      async function lineage(sessionID: string) {
        const titles: string[] = []
        let id = sessionID
        for (;;) {
          const session = await ctx.session.get({ sessionID: id as Parameters<typeof ctx.session.get>[0]["sessionID"] })
          titles.unshift(session.title === undefined || session.title === "" ? "Untitled conversation" : session.title)
          if (session.parentID === undefined || session.parentID === null) return { rootID: id, titles }
          id = session.parentID
        }
      }

      const pageText = (text: string, titles: string[]) => `${text}\n${titles.join(" › ")}`
      const pageFields = async (phone: PageOptions, level: Level, message: string): Promise<Record<string, string>> => ({
        token: await secret(phone.appTokenFile), user: await secret(phone.userKeyFile), title: `OpenCode: ${LEVELS[level].label}`, message, priority: String(LEVELS[level].priority),
      })
      /** Shows the Mac banner when enabled. False if it could not be shown. */
      const showBanner = async (level: Level, message: string, rootID: string) => options?.desktop === false ||
        await showMacBanner(`OpenCode: ${LEVELS[level].label}`, message, LEVELS[level].sound, rootID).then(() => true, () => false)
      async function desktopPage(level: Level, message: string, rootID: string) {
        if (!await showBanner(level, message, rootID)) throw new Error("Mac banner failed. Check notification permissions for OpenCode Pages. Phone delivery is off.")
      }

      await ctx.tool.transform(tools => {
        tools.add({
          name: toolName,
          description: desktopOnly ? "Show one Mac notification when the user must act or decide. No phone delivery or repeats. No code, file contents, secrets or personal data." : description,
          input: Schema.Struct({
            level: Schema.Literals(["soon", "issue", "blocker"]).annotate({ description: "soon = back within a few minutes; issue = a real problem; blocker = work fully stopped until the user responds" }),
            reason: Schema.String.annotate({ description: `One line, under ${MAX_REASON} characters, saying what you need and why. No code, secrets or personal data.` }),
          }),
          options: { codemode: false },
          async execute({ level, reason }, context) {
            const text = reason.trim()
            if (text === "" || /[\r\n\0]/.test(text)) throw new Error("Give the reason as a single non-empty line")
            if (text.length > MAX_REASON) throw new Error(`Keep the reason under ${MAX_REASON} characters`)
            const { rootID, titles } = await lineage(context.sessionID)
            const message = pageText(text, titles)
            if (options === undefined) {
              if (context.sessionID !== rootID) throw new Error("Only main chats can page")
              await desktopPage(level, message, rootID)
              return { content: "Sent one Mac notification. Phone delivery is off." }
            }
            const send = async () => {
              let chosen: Level = level
              let note = ""
              const recent = level === "blocker" && (await readEmergencies(options.stateDir, now(), rootID)).some(record => now() - record.sent < EMERGENCY_INTERVAL)
              if (recent) {
                chosen = "issue"
                note = " An emergency was already sent for this conversation in the last 30 minutes, so this one went out as high priority."
              }
              const fields = await pageFields(options, chosen, message)
              if (LEVELS[chosen].priority !== 2) {
                await pushover(post, messagesEndpoint, fields, context.signal)
                return { chosen, note }
              }
              Object.assign(fields, { retry: String(EMERGENCY.retry), expire: String(EMERGENCY.expire), tags: rootID })
              // Recorded before sending, so a delivered emergency is always cancellable. Only a refusal proves nothing
              // was delivered; after any other failure the record stays, because cancelling a missing tag is harmless.
              const record = await writeEmergency(options.stateDir, rootID, now())
              try {
                await pushover(post, messagesEndpoint, fields, context.signal)
              } catch (error) {
                if (error instanceof PushoverRefused) await rm(record, { force: true })
                throw error
              }
              return { chosen, note }
            }
            // A blocker waits behind any cancel still in flight, so that cancel cannot stop the new emergency.
            const { chosen, note } = level === "blocker" ? await serial(rootID, send) : await send()
            const desktopNote = await showBanner(chosen, message, rootID) ? "" : " The Mac banner could not be shown."
            const repeat = LEVELS[chosen].priority === 2 ? " It repeats until the user acknowledges it or replies in the main conversation." : ""
            return { content: `Paged the user (${chosen}).${repeat}${note}${desktopNote}` }
          },
        })
      })

      if (options === undefined) return provideSendPage(ctx.location.directory, async ({ sessionID, level, text }) => {
        const { rootID, titles } = await lineage(sessionID)
        await desktopPage(level, pageText(text, titles), rootID)
      })

      const cancel = async (rootID: string) => {
        const records = await readEmergencies(options.stateDir, now(), rootID)
        if (records.length === 0) return
        try {
          await pushover(post, cancelEndpoint(rootID), { token: await secret(options.appTokenFile) }, AbortSignal.timeout(15000))
        } catch {
          const message = "Could not stop a repeating OpenCode alert. Acknowledge it in Pushover; it otherwise stops after an hour."
          console.warn(`${message} (${rootID})`)
          if (options.desktop) await showMacBanner("OpenCode: Alert still repeating", message, LEVELS.issue.sound, `cancel-${rootID}`).catch(() => {})
          return
        }
        for (const record of records) await rm(record.path, { force: true })
      }

      await readEmergencies(options.stateDir, now()).catch(error => { console.warn(`Could not sweep expired page records: ${error}`) })

      // A reply in the main conversation means the user is back: stop any emergency still repeating for it. Emergencies
      // are kept in files because a plugin reload or service restart would otherwise forget them while Pushover keeps
      // repeating. Prompts into sub-agents never match, because emergencies are recorded by root conversation. The local
      // check runs before the prompt continues; the network cancel runs without delaying it, in the conversation's queue,
      // after any blocker already queued (so the reply stops that blocker too) and before any later one (so it cannot
      // stop a newer emergency).
      await ctx.session.hook("prompt", async event => {
        if (isAutomation(event.metadata)) return
        try {
          if (!queues.has(event.sessionID) && (await readEmergencies(options.stateDir, now(), event.sessionID)).length === 0) return
        } catch (error) {
          console.warn(`Page cancel check failed for ${event.sessionID}: ${error}`)
          return
        }
        void serial(event.sessionID, () => cancel(event.sessionID)).catch(error => { console.warn(`Page cancel failed for ${event.sessionID}: ${error}`) })
      })

      return provideSendPage(ctx.location.directory, async ({ sessionID, level, text }) => {
        const { rootID, titles } = await lineage(sessionID)
        const message = pageText(text, titles)
        await pushover(post, messagesEndpoint, await pageFields(options, level, message), AbortSignal.timeout(15000))
        if (!await showBanner(level, message, rootID)) console.warn(`Page delivered for ${rootID}; desktop banner unavailable.`)
      })
    },
  }
}
