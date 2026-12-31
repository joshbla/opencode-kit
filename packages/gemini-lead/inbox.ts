// Which input OpenCode has admitted to a chat and not given to any step yet. Events are the only sign of it, and they can
// arrive before the chat has an agy, and after the request that already holds the input.
export class Inboxes {
  private readonly chats = new Map<string, { readonly waiting: Set<string>; held: ReadonlySet<string> }>()

  private open(sessionID: string) {
    let inbox = this.chats.get(sessionID)
    if (inbox === undefined) this.chats.set(sessionID, inbox = { waiting: new Set(), held: new Set() })
    return inbox
  }

  /** The live set, which stays the same one until `forget`. */
  waiting(sessionID: string): Set<string> { return this.open(sessionID).waiting }

  /** Read-only check without allocating an entry for sessions that have no waiting input. */
  hasWaiting(sessionID: string): boolean {
    const inbox = this.chats.get(sessionID)
    return inbox !== undefined && inbox.waiting.size > 0
  }

  /** Whether a step has already received this message ID, so an event naming it is late. */
  isHeld(sessionID: string, id: string): boolean {
    const inbox = this.chats.get(sessionID)
    return inbox !== undefined && inbox.held.has(id)
  }

  /** A step begins with this much of the chat, so an event about any of it is late. */
  holds(sessionID: string, ids: Iterable<string>) {
    const inbox = this.open(sessionID)
    inbox.held = new Set(ids)
    for (const id of inbox.held) inbox.waiting.delete(id)
  }

  /** Returns whether the input still waits for a step. */
  admitted(sessionID: string, id: string): boolean {
    const inbox = this.open(sessionID)
    if (inbox.held.has(id)) return false
    inbox.waiting.add(id)
    return true
  }

  settled(sessionID: string, id: string) {
    const inbox = this.chats.get(sessionID)
    if (inbox === undefined) return
    inbox.waiting.delete(id)
    // Every chat's input passes through here. Only those with a Gemini step hold anything.
    if (inbox.waiting.size === 0 && inbox.held.size === 0) this.chats.delete(sessionID)
  }

  forget(sessionID: string) { this.chats.delete(sessionID) }
}
