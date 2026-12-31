// Sends alerts through Pushover and the Mac notifier. Shared by the page tool and the automatic Claude usage-limit alert,
// which works whether or not the page plugin is loaded.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import type { Post } from "@opencode-kit/core/openrouter-ask"

export const messagesEndpoint = "https://api.pushover.net/1/messages.json"

export const LEVELS = {
  soon: { priority: 0, label: "Needed soon", sound: { name: "Glass", gain: 1 } },
  issue: { priority: 1, label: "Real issue", sound: { name: "Hero", gain: 1 } },
  blocker: { priority: 2, label: "Blocker", sound: { name: "Sosumi", gain: 4 } },
} as const
export type Level = keyof typeof LEVELS

/** The Mac notifier `npm run page:notifier` builds: terminal-notifier under its own name, icon and notification permission. */
export const notifier = { app: join(homedir(), "Applications/OpenCode Pages.app"), name: "OpenCode Pages", bundleID: "local.opencode.pages" }
/** Clicking a banner brings stock V2 Desktop forward. */
export const desktopBundleID = "ai.opencode.desktop"

export type PageOptions = { appTokenFile: string; userKeyFile: string; desktop: boolean }
/** A built-in macOS sound; a gain above 1 amplifies it beyond the alert volume and plays it twice. */
export type Sound = { name: string; gain: number }
/** A newer banner with the same group replaces the older one. */
export type Banner = (title: string, message: string, sound: Sound, group: string) => Promise<void>

export function pageOptions(options: Readonly<Record<string, unknown>>): PageOptions {
  const { appTokenFile, userKeyFile, desktop } = options as { appTokenFile?: unknown; userKeyFile?: unknown; desktop?: unknown }
  if (typeof appTokenFile !== "string" || !isAbsolute(appTokenFile)) throw new Error("Page needs an absolute appTokenFile path")
  if (typeof userKeyFile !== "string" || !isAbsolute(userKeyFile)) throw new Error("Page needs an absolute userKeyFile path")
  if (typeof desktop !== "boolean") throw new Error("Page needs an explicit desktop setting")
  return { appTokenFile, userKeyFile, desktop }
}

/** Pushover answered and refused the request, so nothing was delivered. */
export class PushoverRefused extends Error {}

function run(file: string, args: string[]) {
  return new Promise<void>((resolve, reject) => {
    execFile(file, args, { timeout: 10000 }, error => error === null ? resolve() : reject(error))
  })
}

/** The notifier reads option values as property lists and treats a leading dash as the next flag, but first strips one
 * leading backslash, so every free-text value is prefixed with one. */
export function bannerArgs(title: string, message: string, sound: Sound, group: string) {
  const args = ["-title", `\\${title}`, "-message", `\\${message}`, "-group", `\\${group}`, "-activate", desktopBundleID]
  return sound.gain === 1 ? [...args, "-sound", sound.name] : args
}

/** A Notification Center banner from the OpenCode Pages notifier; clicking it brings OpenCode forward. Notification
 * sounds play at the alert volume, so an amplified sound plays separately through afplay with a silent banner. */
export const macBanner: Banner = async (title, message, sound, group) => {
  await run(join(notifier.app, "Contents/MacOS/terminal-notifier"), bannerArgs(title, message, sound, group))
  if (sound.gain === 1) return
  const file = `/System/Library/Sounds/${sound.name}.aiff`
  // Notification Center already accepted the banner. A missing audio device must not trigger a resend.
  try {
    for (let play = 0; play < 2; play++) await run("afplay", ["-v", String(sound.gain), file])
  } catch { console.warn("Page banner sent; amplified sound unavailable.") }
}

export async function secret(path: string) {
  const value = (await readFile(path, "utf8")).trim()
  if (value === "") throw new Error(`Pushover key file is empty: ${path}`)
  return value
}

export async function pushover(post: Post, url: string, fields: Record<string, string>, signal?: AbortSignal) {
  const response = await post(url, { method: "POST", body: new URLSearchParams(fields), signal })
  const body = await response.json().catch(() => undefined) as { status?: unknown; errors?: unknown } | undefined
  if (!response.ok || body?.status !== 1) {
    const errors = Array.isArray(body?.errors) ? body.errors.join("; ") : "no details"
    const message = `Pushover ${response.status}: ${errors}`
    throw response.status >= 400 && response.status < 500 ? new PushoverRefused(message) : new Error(message)
  }
}

/** Fixed-content automatic alert: no model call, account identity or conversation content. */
export async function notifyClaudeExhaustion(options: PageOptions, post: Post = fetch, banner: Banner = macBanner) {
  const title = "OpenCode: Claude interrupted"
  const message = "A Claude subscription reached its usage limit. Automatic recovery follows the configured provider recovery policy; check any work that remains interrupted."
  await pushover(post, messagesEndpoint, { token: await secret(options.appTokenFile), user: await secret(options.userKeyFile), title, message, priority: "1" }, AbortSignal.timeout(15000))
  if (options.desktop) await banner(title, message, LEVELS.issue.sound, "claude-exhaustion").catch(() => { console.warn("Automatic Claude alert delivered; desktop banner unavailable.") })
}
