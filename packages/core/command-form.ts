// Inline forms for slash commands run without arguments. Clients that cannot add arguments to a picked command, such as
// OpenCode's iOS app, still show session forms.
import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { Plugin } from "@opencode/plugin"

export type CommandFormOption = { value: string; label: string; description?: string }
export type CommandFormField = {
  key: string
  title: string
  description?: string
  options: readonly CommandFormOption[]
  /** Lets the user type an answer that is not in `options`. */
  custom?: boolean
  placeholder?: string
}
export type CommandFormInput = {
  sessionID: string
  title: string
  field: CommandFormField
  /** Runs at most once, with the chosen or typed value. Not called for a cancelled, expired or blank form. */
  onAnswer: (value: string) => Promise<void> | void
}
export type CommandFormOptions = {
  /** Starts every form ID, for example `frm_cmd_afk_`. Must begin with `frm_`. */
  prefix: string
  timeoutMs?: number
  /** Wait before subscribing again after the event stream ends. */
  reconnectMs?: number
}
export type CommandForms = {
  /** Replaces this helper's pending form in the session, if there is one. */
  open(input: CommandFormInput): Promise<void>
  /** Closes every open form. One still being created is closed once it exists. */
  dispose(): Promise<void>
}

/** An option with this value closes the form without an answer. */
export const CANCEL_VALUE = "cancel"

type Pending = { sessionID: string; key: string; created: boolean; timer?: ReturnType<typeof setTimeout>; onAnswer: CommandFormInput["onAnswer"] }

/** Whether OpenCode no longer has the form, as opposed to a request that failed. */
const isGone = (error: unknown) => typeof error === "object" && error !== null && "_tag" in error &&
  (error._tag === "Form.NotFoundError" || error._tag === "FormNotFoundError" || error._tag === "SessionNotFoundError")

export async function createCommandForms(ctx: Pick<Plugin.Context, "session" | "event" | "experimental">, options: CommandFormOptions): Promise<CommandForms> {
  const { prefix, timeoutMs = 5 * 60_000, reconnectMs = 1000 } = options
  if (!prefix.startsWith("frm_")) throw new Error(`Command form prefix must start with frm_: ${prefix}`)
  const lifetime = new AbortController()
  const pending = new Map<string, Pending>()
  const inFlightAnswers = new Set<Promise<void>>()
  // Opens in one session run one at a time, so two quick taps cannot both leave a form.
  const opening = new Map<string, Promise<void>>()
  let watching = false

  function take(id: string, sessionID: string): Pending | undefined {
    const form = pending.get(id)
    if (form === undefined || form.sessionID !== sessionID) return
    clearTimeout(form.timer)
    pending.delete(id)
    return form
  }

  function answer(id: string, sessionID: string, values: Readonly<Record<string, unknown>>) {
    const form = take(id, sessionID)
    if (form === undefined) return
    const value = values[form.key]
    if (typeof value !== "string" || value.trim() === "" || value.trim() === CANCEL_VALUE) return
    const run = (async () => form.onAnswer(value))()
      .catch(error => { console.warn(`Command form answer failed: ${String(error)}`) })
      .finally(() => { inFlightAnswers.delete(run) })
    inFlightAnswers.add(run)
  }

  /** Applies the form's stored outcome. True once nothing is left to answer. */
  async function settle(id: string, sessionID: string): Promise<boolean> {
    try {
      const { state } = await ctx.session.form.get({ sessionID, formID: id })
      if (state.status === "answered") answer(id, sessionID, state.answer)
      else if (state.status === "cancelled") take(id, sessionID)
    } catch (error) {
      if (isGone(error)) take(id, sessionID)
    }
    return !pending.has(id)
  }

  /** Cancels a form unless it was already answered, including in the instant before the cancel. A form that could still be on
   * screen stays tracked, so its answer counts, and the result is false. */
  async function close(id: string, sessionID: string): Promise<boolean> {
    if (await settle(id, sessionID)) return true
    try { await ctx.session.form.cancel({ sessionID, formID: id }) }
    catch { return settle(id, sessionID) }
    take(id, sessionID)
    return true
  }

  function expireLater(id: string, form: Pending) {
    form.timer = setTimeout(() => {
      void close(id, form.sessionID).then(closed => { if (!closed && !lifetime.signal.aborted) expireLater(id, form) })
    }, timeoutMs)
  }

  async function watch() {
    while (!lifetime.signal.aborted) {
      try {
        const events = ctx.event.subscribe({ signal: lifetime.signal, types: ["form.replied", "form.cancelled"] })
        // An answer given while disconnected has no event left to deliver.
        for (const [id, { sessionID, created }] of [...pending]) if (created) void settle(id, sessionID)
        for await (const event of events) {
          if (event.type === "form.replied") answer(event.data.id, event.data.sessionID, event.data.answer)
          else take(event.data.id, event.data.sessionID)
        }
      } catch (error) {
        if (!lifetime.signal.aborted) console.warn(`Command form events stopped: ${String(error)}`)
      }
      await delay(reconnectMs, undefined, { signal: lifetime.signal }).catch(() => {})
    }
  }

  async function replace({ sessionID, title, field, onAnswer }: CommandFormInput) {
    for (const [id, form] of [...pending]) {
      if (form.sessionID === sessionID && !await close(id, sessionID)) throw new Error("The form already open in this chat could not be replaced. Answer or cancel it, then run the command again.")
    }
    if (lifetime.signal.aborted) return
    // Subscribing on first use means a location that never opens a form holds no event stream.
    if (!watching) {
      watching = true
      void watch()
    }
    const id = `${prefix}${randomUUID().replaceAll("-", "")}`
    // Tracked before creation, so that neither its push notification nor an immediate answer is missed.
    const form: Pending = { sessionID, key: field.key, onAnswer, created: false }
    pending.set(id, form)
    try {
      await ctx.session.form.create({
        sessionID, id, title, metadata: { kind: "question" },
        fields: [{ ...field, type: "string", required: true }],
      })
    } catch (error) {
      take(id, sessionID)
      throw error
    }
    form.created = true
    if (!pending.has(id)) return
    if (lifetime.signal.aborted) {
      // Disposed while create() was in flight: cancel directly so no late onAnswer runs after teardown.
      try { await ctx.session.form.cancel({ sessionID, formID: id }) }
      catch (error) { if (!isGone(error)) console.warn(`Command form ${id} could not be closed while unloading.`) }
      take(id, sessionID)
      return
    }
    expireLater(id, form)
  }

  /** Nothing listens for answers after disposal, so the form must not stay on screen. */
  async function abandon(id: string, sessionID: string) {
    if (!await close(id, sessionID)) console.warn(`Command form ${id} could not be closed while unloading.`)
    take(id, sessionID)
  }

  await ctx.experimental.push.hook("send", event => {
    // The user has just run the command, so their phone needs no notification about its form.
    if (event.type === "form" && pending.has(event.id)) event.skip = true
  })

  return {
    open(input) {
      const previous = opening.get(input.sessionID)
      const run = (async () => {
        if (previous !== undefined) await previous.catch(() => {})
        await replace(input)
      })()
      opening.set(input.sessionID, run)
      return run.finally(() => { if (opening.get(input.sessionID) === run) opening.delete(input.sessionID) })
    },
    async dispose() {
      lifetime.abort()
      for (const { timer } of pending.values()) clearTimeout(timer)
      await Promise.all([...pending].filter(([, form]) => form.created).map(([id, { sessionID }]) => abandon(id, sessionID)))
      while (inFlightAnswers.size > 0) await Promise.all([...inFlightAnswers])
    },
  }
}
