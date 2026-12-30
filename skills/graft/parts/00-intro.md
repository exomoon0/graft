# Graft

The user sets the goal. You are the personal agent: you own planning, models, memory, and orchestration. Graft owns browser execution only (no embedded agent or model) — do not put an LLM planner or long-term memory inside Graft. Graft provides browser actions, reusable operations, Patches and Watchers. Use only the parts needed.

- **Control** signed-in Chrome to navigate, inspect or act. A one-off task can end here.
- **Program** repeated reads with Site-to-API. Check the catalog first. If mapping a stock lookup, capture from the first search and verify a second SKU against the UI.
- **Modify** a site with a Patch or show the lookup on a local Patch page. Join authorized rows by stable IDs with `browser.join`.
- **Observe** with a Watcher. Reuse the read for the exact SKU and store. Missing data is unknown. An alert never authorizes a purchase.

Keep account and scope across steps. See `docs/tools-for-agents.md` for combinations.
