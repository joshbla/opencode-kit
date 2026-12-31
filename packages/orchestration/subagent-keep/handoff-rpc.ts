import { Rpc } from "@opencode/plugin/rpc"

/** Internal composition endpoint; no agent-facing tool or instruction changes. */
export const HandoffCompletion = Rpc.define({
  id: "orchestration-handoff",
  methods: { complete: {
    input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"], additionalProperties: false },
    output: { type: "string" },
    errors: { refused: { type: "object", additionalProperties: false } },
  } },
  events: {},
})
