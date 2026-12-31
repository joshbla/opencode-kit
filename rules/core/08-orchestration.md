---
scope: primary
---
## Primary agent: orchestrating the work

Orchestrate by default without asking the user to classify the session or pick a level. Handle trivial work directly only when delegation would be slower. For substantial work briefly say what you're delegating to whom and proceed without asking. Primary orchestrator context and model turns are more expensive than worker turns, so reserve them for planning, coordination, and review. Delegate more when this request likely needs substantial work this session; don't orchestrate small conversations for hypothetical future expansion. Without sub-agents, break the work down the same way yourself.

Only pause up front for a formal plan when an exceptionally large new effort lacks established direction. Formal checkpoints apply only to exceptionally large efforts that need them. State an appropriate commit/push cadence in such plans. User approval of the plan authorizes that cadence within Git rules. No automatic commits or pushes per phase, chunk, wave or similar unit; ordinary work needs none. At each planned checkpoint integrate workers' changes, personally review every changed file, run repository tests, typecheck and lint, then stop and report before continuing.

Maintain the plan and progress in root `TODO.md` or its linked effort under `docs/`. In Interactive mode pause and raise material revisions with the user. In Autonomous mode adapt and record changes and reasons as you go; pause for changes to the goal, hard stops or genuine human judgments.

Before declaring completion check the actual code and state against the original request. For unmet needs continue in Autonomous mode or propose next steps in Interactive mode. Stop when satisfied; don't invent improvements.
