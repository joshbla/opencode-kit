import { Rpc } from "@opencode/plugin/rpc"

const chat = {
  type: "object",
  properties: { id: { type: "string" }, title: { type: "string" }, directory: { type: "string" } },
  required: ["id", "title", "directory"],
  additionalProperties: false,
}

const pair = {
  type: "object",
  properties: { sessionID: { type: "string" }, peerID: { type: "string" } },
  required: ["sessionID", "peerID"],
  additionalProperties: false,
}

const refused = { type: "object", properties: {}, additionalProperties: false }
const object = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: "object" as const, properties, required, additionalProperties: false })
const string = { type: "string" }
// V2 disables regular expressions in portable RPC schemas. The handlers
// validate IDs before using them as storage keys.
const uuid = { type: "string", minLength: 36, maxLength: 36 }
const sessionID = { type: "string", minLength: 5 }
const epoch = { type: "integer", minimum: 0 }
const chats = { type: "array", items: chat }
const remote = { serverID: uuid, peer: chat, label: string }
const endpoint = { sessionID, link: uuid }
const envelope = { ...endpoint, messageID: uuid }
const outbound = object({ link: uuid, messageID: uuid })
const empty = object({})
const errors = { refused }

export const Channels = Rpc.define({
  id: "session-channels",
  methods: {
    candidates: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: object({ open: chats, others: chats, self: chat, serverID: uuid,
        remote: { type: "array", items: object({ ...remote, link: uuid }) } }),
      errors: { refused },
    },
    open: { input: pair, output: chat, errors: { refused } },
    close: { input: pair, output: chat, errors: { refused } },
    catalog: { input: empty, output: object({ serverID: uuid, chats }), errors },
    attach: { input: object({ ...endpoint, ...remote }, ["sessionID", ...Object.keys(remote)]), output: object({ link: uuid }), errors },
    confirm: { input: object(endpoint), output: empty, errors },
    detach: { input: object(endpoint), output: empty, errors },
    check: { input: object(endpoint), output: object({ serverID: uuid, epoch }), errors },
    claim: { input: object({ ...envelope, epoch }), output: object({ text: string, epoch }), errors },
    receive: { input: object({ ...envelope, epoch, text: string }), output: empty, errors },
    ack: { input: object({ ...envelope, status: { type: "string", enum: ["delivered", "unknown", "limit"] } }), output: empty, errors },
  },
  events: { outbound: { schema: outbound } },
})

export type Chat = {
  readonly id: string
  readonly title: string
  readonly directory: string
}

export interface Candidates {
  readonly open: readonly Chat[]
  readonly others: readonly Chat[]
}
