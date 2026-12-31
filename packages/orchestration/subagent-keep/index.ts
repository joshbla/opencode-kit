import { withOrchestration } from "../orchestration-pause.ts"
import { createSubagentKeepPlugin } from "../subagent-keep.ts"

export default withOrchestration(extensions => createSubagentKeepPlugin(Date.now, extensions))
