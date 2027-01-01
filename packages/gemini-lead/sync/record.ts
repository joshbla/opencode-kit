// Durable per-chat ACP session record stored in OpenCode's plugin storage (`ctx.storage`).
import type { Plugin } from "@opencode/plugin"
import type { Schema } from "effect"
import { isToken, type ChatIdentity } from "../identity.ts"

export type TurnStatus = "idle" | "parked" | "running" | "interrupted"

export interface Checkpoint {
  readonly hash: string
  /** ACP `messageId` settled on `acpSessionID` through this group. */
  readonly messageId?: string
  /** True when answered locally (quiet finish) without contacting agy. */
  readonly local?: boolean
}

export interface ReceiptedCall {
  readonly id: string
  readonly name: string
}

export interface SessionRecord {
  readonly version: 1
  readonly acpSessionID: string
  readonly directory: string
  readonly instructionsSent: boolean
  readonly checkpoints: readonly Checkpoint[]
  /** OpenCode history entry IDs already delivered or intentionally filtered out. */
  readonly handled: readonly string[]
  readonly status: TurnStatus
  /** Latest ACP `messageId` cleanly settled on `acpSessionID` (safe fork point). */
  readonly lastSettledMessageId?: string
  /** Slow OpenCode tool calls already answered with a receipt whose result has not arrived yet. */
  readonly receipted?: readonly ReceiptedCall[]
  /** Calls OpenCode was running when a turn was stopped. A success among them is still due with the next real input, even
   * where `checkpoints` already covers it, because a step that reached no agy may have recorded it. */
  readonly unheard?: readonly ReceiptedCall[]
  /** History ID of the newest Stop when the step that saved this began. A newer one in the history means that the user
   * stopped the turn or its recovery, so only real input goes on with it. `status` can stay unsettled meanwhile. */
  readonly lastStop?: string
  /** Reused by every agy process of this chat. Absent in records from before it was kept. */
  readonly identity?: ChatIdentity
  /** Antigravity account email that owns `acpSessionID`. Absent in records from before account tracking. */
  readonly account?: string
}

const VALID_STATUS = new Set<string>(["idle", "parked", "running", "interrupted"])

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function decodeCheckpoint(value: unknown): Checkpoint | undefined {
  if (!isObject(value) || typeof value.hash !== "string") return undefined
  if (value.messageId !== undefined && typeof value.messageId !== "string") return undefined
  if (value.local !== undefined && typeof value.local !== "boolean") return undefined
  return {
    hash: value.hash,
    ...(value.messageId === undefined ? {} : { messageId: value.messageId }),
    ...(value.local === undefined ? {} : { local: value.local }),
  }
}

function decodeCalls(value: unknown): ReceiptedCall[] | undefined {
  if (!Array.isArray(value)) return undefined
  const calls: ReceiptedCall[] = []
  for (const item of value) {
    if (!isObject(item) || typeof item.id !== "string" || typeof item.name !== "string") return undefined
    calls.push({ id: item.id, name: item.name })
  }
  return calls
}

function decodeIdentity(value: unknown): ChatIdentity | undefined {
  if (!isObject(value) || !isToken(value.endpoint) || !isToken(value.profile)) return undefined
  return { endpoint: value.endpoint, profile: value.profile }
}

export function decodeRecord(value: unknown): SessionRecord | undefined {
  if (!isObject(value) || value.version !== 1) return undefined
  if (typeof value.acpSessionID !== "string" || value.acpSessionID === "") return undefined
  if (typeof value.directory !== "string" || value.directory === "") return undefined
  if (typeof value.instructionsSent !== "boolean") return undefined
  if (typeof value.status !== "string" || !VALID_STATUS.has(value.status)) return undefined
  if (!Array.isArray(value.checkpoints) || !Array.isArray(value.handled)) return undefined
  if (value.lastSettledMessageId !== undefined && typeof value.lastSettledMessageId !== "string") return undefined
  if (value.lastStop !== undefined && typeof value.lastStop !== "string") return undefined
  if (value.account !== undefined && (typeof value.account !== "string" || value.account.trim() === "")) return undefined

  const checkpoints: Checkpoint[] = []
  for (const item of value.checkpoints) {
    const decoded = decodeCheckpoint(item)
    if (decoded === undefined) return undefined
    checkpoints.push(decoded)
  }
  if (!value.handled.every((item): item is string => typeof item === "string")) return undefined

  const receipted = value.receipted === undefined ? undefined : decodeCalls(value.receipted)
  const unheard = value.unheard === undefined ? undefined : decodeCalls(value.unheard)
  if (value.receipted !== undefined && receipted === undefined || value.unheard !== undefined && unheard === undefined) return undefined

  const identity = value.identity === undefined ? undefined : decodeIdentity(value.identity)
  if (value.identity !== undefined && identity === undefined) return undefined

  return {
    version: 1,
    acpSessionID: value.acpSessionID,
    directory: value.directory,
    instructionsSent: value.instructionsSent,
    checkpoints,
    handled: [...value.handled],
    status: value.status as TurnStatus,
    ...(value.lastSettledMessageId === undefined ? {} : { lastSettledMessageId: value.lastSettledMessageId }),
    ...(receipted === undefined ? {} : { receipted }),
    ...(unheard === undefined ? {} : { unheard }),
    ...(value.lastStop === undefined ? {} : { lastStop: value.lastStop }),
    ...(identity === undefined ? {} : { identity }),
    ...(value.account === undefined ? {} : { account: value.account }),
  }
}

const storageKey = (sessionID: string) => `sessions/${sessionID}`

export class SessionRecords {
  private readonly storage: Plugin.Context["storage"]

  constructor(storage: Plugin.Context["storage"]) {
    this.storage = storage
  }

  async get(sessionID: string): Promise<SessionRecord | undefined> {
    return decodeRecord(await this.storage.get(storageKey(sessionID)))
  }

  async set(sessionID: string, record: SessionRecord): Promise<void> {
    await this.storage.set(storageKey(sessionID), record as unknown as Schema.Json)
  }

  async remove(sessionID: string): Promise<void> {
    await this.storage.remove(storageKey(sessionID))
  }
}
