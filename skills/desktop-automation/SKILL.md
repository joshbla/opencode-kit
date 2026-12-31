---
name: desktop-automation
description: Use before any desktop automation or computer-use interaction with native desktop apps or everyday browsers. Covers when to use desktop automation versus browser automation, operating user-owned apps safely, compact observation, batching deterministic steps, and measuring latency.
---

# Desktop automation (computer use)

Use an available desktop automation integration only when a task genuinely requires the user's existing desktop apps or everyday browsers; anything that can happen in a web page belongs in browser automation instead. Read-only research should still use direct fetching, APIs, documentation tools, or Firecrawl when suitable.

## Safe operation

- Operate user-owned applications and their existing login sessions; do not launch replacement browser instances for these tasks.
- Inspect the intended app or window first, act on fresh element IDs or screenshot-bound coordinates, and verify the result before continuing.
- Prefer background interaction when supported; foreground interaction may switch windows or move the shared pointer, so coordinate with the user if they are actively using the same app.
- Do not close the user's applications, browser windows, or tabs as automation cleanup.
- Disconnect the computer-use server when finished if no longer needed.

## Optimizing latency and reliability

Optimize desktop automation for elapsed time, especially model round-trips:

- For a known destination, open its verified URL directly instead of navigating menus; do not guess a changed service's URL.
- Use one targeted text observation or one screenshot as needed, rather than collecting both routinely.
- Keep observations compact while preserving snapshot/target receipts, errors, and truncation warnings; a missing match in filtered or incomplete output does not prove absence.
- Batch deterministic action-and-verification sequences in one tool invocation when they do not need a new judgment, and stop on unexpected state or failed input rather than blindly replaying actions.
- Avoid routine commentary and bookkeeping between UI inputs.
- Measure tool time separately from model/tool-loop gaps, and never describe tool-only timing as message-to-completion timing.
- When investigating slow desktop automation, optimize the general observation-decision-action loop across unfamiliar pages; a task-specific shortcut does not demonstrate that the underlying latency is fixed.
