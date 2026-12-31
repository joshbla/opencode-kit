import { Rpc } from "@opencode/plugin/rpc"

export const Handoff = Rpc.define({
  id: "session-handoff",
  methods: {
    record: {
      input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
      output: { type: "string" },
    },
    command: {
      input: { type: "object", properties: { sessionID: { type: "string" }, argument: { type: "string" } }, required: ["sessionID", "argument"], additionalProperties: false },
      output: { type: "string" },
      errors: { refused: { type: "object", additionalProperties: false } },
    },
  },
  events: {
    opened: { schema: {
      type: "object",
      properties: { previousSessionID: { type: "string" }, sessionID: { type: "string" } },
      required: ["previousSessionID", "sessionID"], additionalProperties: false,
    } },
  },
})
