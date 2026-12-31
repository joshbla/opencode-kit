import { randomUUID } from "node:crypto"
import {
  candidates, catalog, ChannelError, type ChannelHost, closedNotice, deliver, entryKey,
  limitMessage, MESSAGE_LIMIT, openNotice, toChat, topLevel,
} from "./channels.ts"
import type { Chat } from "./rpc.ts"

type Peer = { serverID: string; label: string; peer: Chat }
type Endpoint = { sessionID: string; link: string }
type Connection = Endpoint & Peer & {
  owner: boolean
  sent: number
  epoch: number
  peerEpoch: number
  received: string[]
}
type Envelope = Endpoint & { messageID: string }
type Status = "delivered" | "unknown" | "unavailable" | "limit"
type Pending = Endpoint & { text: string; claimed: boolean; finish: (status: Status) => void }
type Emit = (event: { link: string; messageID: string }) => Promise<void>

// RPCs and tools may run in different locations of the same service. Keep
// undelivered text in memory only. Events carry IDs, never the message body.
const key = Symbol.for("local.session-channels.relay.v1")
const registry = globalThis as typeof globalThis & { [key]?: { pending: Map<string, Pending>; locks: Map<string, Promise<void>> } }
const shared = registry[key] ??= { pending: new Map<string, Pending>(), locks: new Map<string, Promise<void>>() }
export function locked<T>(id: string, work: () => Promise<T>) {
  const task = (shared.locks.get(id) ?? Promise.resolve()).then(work)
  const release = () => { if (shared.locks.get(id) === tail) shared.locks.delete(id) }
  const tail = task.then(release, release)
  shared.locks.set(id, tail)
  return task
}

const validID = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
function prefix(sessionID: string) {
  if (!/^ses_[a-zA-Z0-9_-]+$/.test(sessionID)) throw new ChannelError("Invalid chat ID.")
  return `remote/${sessionID}/`
}
function recordKey({ sessionID, link }: Endpoint) {
  if (!validID(link)) throw new ChannelError("Invalid channel ID.")
  return prefix(sessionID) + link
}
const asChat = ({ link, peer, label }: Connection): Chat => ({ ...peer, id: `remote:${link}`, title: `${peer.title} on ${label}` })
const unavailable = "Message not delivered. Keep Desktop connected to both servers, check that both chats are active and reopen the channel if necessary."

export function remoteChannels(host: ChannelHost, emit: Emit, timeoutMs = 20_000) {
  const { storage } = host
  const identity = () => locked("server-id", async () => {
    const id = await storage.get("server-id")
    if (typeof id === "string") return id
    const created = randomUUID()
    await storage.set("server-id", created)
    return created
  })
  async function connections(sessionID: string) {
    const result: Connection[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix: prefix(sessionID), after, limit: 100 })
      for (const { value } of page.entries) result.push(value as Connection)
      after = page.next
    } while (after !== undefined)
    return result
  }
  async function get(endpoint: Endpoint) {
    const record = await storage.get(recordKey(endpoint)) as Connection | undefined
    if (!record || record.sessionID !== endpoint.sessionID || record.link !== endpoint.link) {
      throw new ChannelError("This chat has no open channel to that destination. Use channels.list to check.")
    }
    return record
  }
  const save = (record: Connection) => storage.set(recordKey(record), record)
  async function active(sessionID: string) {
    const session = await topLevel(host, sessionID)
    if (session.time.archived !== undefined) throw new ChannelError("Unarchive the chat before using its channel.")
    return toChat(session)
  }

  // Exactly one server accounts for both directions, including simultaneous
  // sends. The other server increments its epoch only on genuine user input.
  function reserve(record: Connection, epoch: number) {
    if (!record.owner) return
    if (epoch > record.peerEpoch) {
      record.sent = 0
      record.peerEpoch = epoch
    }
    if (record.sent >= MESSAGE_LIMIT) throw new ChannelError(limitMessage)
    record.sent++
  }
  function pending(input: Envelope) {
    const item = shared.pending.get(input.messageID)
    if (!item || item.link !== input.link || item.sessionID !== input.sessionID) throw new ChannelError("No pending message.")
    return item
  }

  return {
    async candidates(sessionID: string) {
      const [local, session, serverID, records] = await Promise.all([
        candidates(host, sessionID), topLevel(host, sessionID), identity(), connections(sessionID),
      ])
      return { ...local, self: toChat(session), serverID,
        remote: records.map(({ link, peer, label, serverID }) => ({ link, peer, label, serverID })) }
    },
    async catalog() {
      const [serverID, chats] = await Promise.all([identity(), catalog(host)])
      return { serverID, chats }
    },
    attach: ({ sessionID, serverID, peer, label, link }: Peer & { sessionID: string; link?: string }) => locked(sessionID, async () => {
      await active(sessionID)
      if (!validID(serverID)) throw new ChannelError("Invalid server ID.")
      if (serverID === await identity()) throw new ChannelError("These chats are on the same server. Pick a local chat.")
      const records = await connections(sessionID)
      if (records.some(r => r.link === link || (r.serverID === serverID && r.peer.id === peer.id))) {
        throw new ChannelError("This channel already exists. Close it in the connected chat before reopening it.")
      }
      const record: Connection = { sessionID, serverID, peer, label, link: link ?? randomUUID(),
        owner: link === undefined, epoch: 0, peerEpoch: 0, sent: 0, received: [] }
      await save(record)
      const chat = asChat(record)
      try {
        await host.session.instructions.entry.put({ sessionID, key: entryKey(chat.id), value: openNotice(chat) })
      } catch (cause) {
        await storage.remove(recordKey(record))
        throw cause
      }
      return { link: record.link }
    }),
    detach: (input: Endpoint) => locked(input.sessionID, async () => {
      if (await storage.get(recordKey(input)) === undefined) return {}
      const chat = asChat(await get(input))
      await storage.remove(recordKey(input))
      for (const item of shared.pending.values()) {
        if (item.link === input.link && item.sessionID === input.sessionID && !item.claimed) item.finish("unavailable")
      }
      // A deleted chat has no instructions left to update. Detaching it still succeeded.
      await host.session.instructions.entry.put({ sessionID: input.sessionID, key: entryKey(chat.id), value: closedNotice(chat) }).catch(() => {})
      return {}
    }),
    async list(sessionID: string) { return (await connections(sessionID)).map(asChat) },
    prompted: (sessionID: string) => locked(sessionID, async () => {
      for (const record of await connections(sessionID)) await save({ ...record, sent: 0, epoch: record.epoch + 1 })
    }),
    check: (input: Endpoint) => locked(input.sessionID, async () => {
      const record = await get(input)
      await active(record.sessionID)
      return { serverID: await identity(), epoch: record.epoch }
    }),
    async send(sessionID: string, to: string, text: string) {
      const link = to.slice("remote:".length)
      const chat = asChat(await get({ sessionID, link }))
      await active(sessionID)
      const messageID = randomUUID()
      const status = await new Promise<Status>(resolve => {
        const finish = (result: Status) => {
          clearTimeout(timer)
          shared.pending.delete(messageID)
          resolve(result)
        }
        const item = { link, sessionID, text, claimed: false, finish }
        const timer = setTimeout(() => finish(item.claimed ? "unknown" : "unavailable"), timeoutMs)
        shared.pending.set(messageID, item)
        void emit({ link, messageID }).catch(() => finish("unavailable"))
      })
      if (status === "unavailable") throw new ChannelError(unavailable)
      if (status === "unknown") throw new ChannelError("Delivery unconfirmed. Check the other chat before retrying to avoid duplicates.")
      if (status === "limit") throw new ChannelError(limitMessage)
      return `Delivered to "${chat.title}" (${chat.id}).`
    },
    claim: (input: Envelope & { epoch: number }) => locked(input.sessionID, async () => {
      const record = await get(input)
      const item = pending(input)
      if (item.claimed) throw new ChannelError("Message already claimed by another window.")
      try {
        reserve(record, input.epoch)
        if (record.owner) await save(record)
      } catch (cause) {
        item.finish(cause instanceof ChannelError ? "limit" : "unavailable")
        throw cause
      }
      pending(input).claimed = true
      return { text: item.text, epoch: record.epoch }
    }),
    async receive(input: Envelope & { epoch: number; text: string }) {
      const peer = await locked(input.sessionID, async () => {
        const record = await get(input)
        if (record.received.includes(input.messageID)) throw new ChannelError("Duplicate delivery.")
        await active(input.sessionID)
        reserve(record, input.epoch)
        record.received = [...record.received.slice(-31), input.messageID]
        await save(record)
        return asChat(record)
      })
      // The message is now accepted. Do not hold a storage lock while waking a chat.
      await deliver(host, input.sessionID, peer, input.text)
      return {}
    },
    async ack(input: Envelope & { status: Exclude<Status, "unavailable"> }) {
      const item = pending(input)
      if (item.claimed) item.finish(input.status)
      return {}
    },
  }
}
