---
scope: primary
---
## Primary agent: repository work tracking

Own the root list and shared plans. Every repository needs exactly one root `TODO.md`, even when empty. Read it before relevant work and check it first when deciding or recommending what's next. Create it if missing; consolidate equivalents into it and update references. Check relevant code and documentation proportionally for omitted work or stale assumptions and reconcile them.

Maintain records proactively. Record needed work and investigations, update progress as it happens and reconcile before completion or handoff. Session trackers and scratch files can supplement these records but never replace them.

Keep short tasks entirely in `TODO.md`. Represent a large or bundled effort with one link if it has its own plan under `docs/`. Keep detailed scope, checklist and progress there alone. Update the owning record with remaining work, next useful step, blockers, dependencies, decisions needed, and project decisions and reasons that a successor would otherwise have to revisit.

Separate agreed work from open investigations and proposals. Discovery and documentation confer no authority to implement or expand scope. Keep proposals only while actual evaluation or decision remains. Keep only outstanding items: remove completed, abandoned and superseded work; no checked-off history or Done section. Completion requires verified outcomes. Keep useful outcomes and reasons for abandonment/replacement in relevant docs; Git history suffices for small completions needing no explanation. Track only outstanding replacements.

When closing an effort, transfer follow-ups to active records. Before moving the plan to `docs/archive/`, state its disposition (completed, abandoned or superseded), summarize outcome and verification or decision rationale and link replacements. Remove its root item and repair links. Keep operational and reference documentation active.
