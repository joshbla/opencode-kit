// OpenCode reloads a folder's plugins when anything they depend on changes there, without stopping the steps that run. The
// instance that is unloaded then keeps the chats that are in the middle of a turn, with their agy, until the turn is over.
// Its successor passes it what OpenCode now sends to the successor. Both live in this process, but perhaps not in the same
// version of this code, so they meet in the global scope and share only this interface.
import type { TextRequest, StreamEvent } from "@opencode/ai/effect"

export interface DrainingInstance {
  /** Whether this chat's agy is still here. */
  serves(sessionID: string): boolean
  /** This chat's agy while it stops. Nobody else may open the conversation before. */
  closing(sessionID: string): Promise<void> | undefined
  /** `instructions` are those of the `context` hook, which only the successor gets. */
  step(sessionID: string, request: TextRequest, signal: AbortSignal, instructions: string | undefined): AsyncGenerator<StreamEvent>
  toolEnding(sessionID: string, callID: string): Promise<void> | undefined
  /** Accepts this message as the plugin's own if agy works although no step is open. */
  continueWith(sessionID: string, messageID: string): boolean
}

const key = Symbol.for("local.gemini-lead.draining.v1")
const host = globalThis as unknown as Record<symbol, {
  draining: Set<DrainingInstance>
  loaded: Map<string, string>
  unconfirmedExits: Map<string, Set<Promise<void>>>
} | undefined>
if (host[key] === undefined) host[key] = { draining: new Set(), loaded: new Map(), unconfirmedExits: new Map() }
/** `loaded` holds the folder of each instance that is loaded, by the instance's ID. `unconfirmedExits` holds, by chat, the exits
 * of agy processes that were stopped without confirming that they are gone. No instance may reopen such a chat before they
 * settle, also once the instance that stopped them has ended. */
export const { draining, loaded, unconfirmedExits } = host[key]

export const drainingFor = (sessionID: string) => [...draining].find(item => item.serves(sessionID))
