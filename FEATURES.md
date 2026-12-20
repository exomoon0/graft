# Graft features

Graft connects a CLI, MCP server and Node SDK to a Chrome profile you choose. Install the local daemon and Chrome extension first. Graft does not include a model or act as a personal agent. The caller supplies the task and decides what to do next.

## Browser control

- Read visible page content, accessibility information or screenshots. Open and switch tabs; click, type, scroll, drag, use shortcuts, and upload or download files. Inspect and fill visible forms from browser code. Page actions depend on the target still being present and allowed.
- Run JavaScript through the browser-code API. Named sessions keep JavaScript variables between calls. When the last `graft repl` client exits, its temporary tabs close; `page.keep()` leaves a tab open and ungroups it. Use `graft tool browser_code` from another program.
- Graft-driven tabs block common ads and trackers by default with cached local filter rules (network blocking, allow exceptions, cosmetic hiding, and local no-op replacement resources), failing open when unavailable. Blocked counts are tracked in session and site telemetry. Opt out with `--no-ad-block` / `--ad-block`, `GRAFT_AD_BLOCK=0`, `graft settings set adBlock=false`, or the SDK `adBlock: false` option.
- Agent tabs can run in the background. Settings control tab grouping, focus, idle cleanup, blocked sites and other permissions. An optional overlay sweep is off by default. It can attempt to close a narrow class of promos and tutorials after a blocked action; authentication, consent, payments, protected frames and human control are not sweep targets.
- The working cursor shows where input goes. A human request has one adaptive card when the page can display it. There is no persistent caption, edge glow, or toolbar popup.

## Identity and handoffs

- Browser targets are separate Chrome profiles, not proof of a particular website account. Inspect connected profiles with `graft browsers`. Browser code can use supported browser-managed sign-in or pause for you in the same tab. Graft does not maintain a plaintext password store.
- Locally launched managed profiles (`graft browsers launch` and `ensure`) route outbound HTTP, WebSocket and raw TCP traffic through a per-profile loopback network-policy guard proxy. Cloud instance-metadata endpoints (`169.254.169.254`, `169.254.170.2`, `metadata.google.internal`, `metadata.goog` and link-local metadata IPv6) are always blocked, and DNS answers into blocked ranges are refused and pinned. `--allow-private-network` and `--allow-loopback` default to true for local development and fail closed when set to false; a fixed `--proxy-server` chains through the guard.
- Use `graft handoff` for a live viewer. Availability depends on the target, network, and permissions. An active human handoff pauses agent control of the affected tab. Treat viewer links as private and time-limited.
- `graft approvals` shows requests that need an answer. Returning a tab does not prove that a sign-in or submission worked; an ambiguous result stays unverified.

## Site APIs and saved shapes

- `graft map` learns operations from requests made by a site. Use `graft ops` to inspect inputs, `graft call` for supported reads, and `graft compile` for an export. Recorded metadata can become stale, an endpoint may require a connected signed-in page, and a login wall returned as HTTP 200 is still a failure. Site writes use the browser, not blind replay.
- Use `graft sites shape` to save an output projection and supply `--shape` to `graft call` to apply one. A saved shape does not grant access or fix a changed source schema.

## Composition, abilities and patches

- `graft abilities` manages saved ways to carry out named tasks. A caller can compose read operations and guarded browser steps without having a model plan each step again. Abilities still depend on their inputs, target permissions and current site behavior.
- `graft patches` manages site Boosts and local Patch pages. A Boost changes how a matching page appears or behaves. A Patch page can combine local read results into a dashboard. Review a script before enabling it; a patch is not a substitute for a site's own access controls.

## Watchers, history and receipts

- `graft watchers` configures scheduled checks. A check can record results and emit an event, notification or configured webhook. The daemon and any browser the check needs must be reachable at run time.
- `graft status`, `graft events` and `graft trace` show execution evidence. A receipt distinguishes an observed effect from an uncertain one. `graft record` can capture runs for demos and debugging when the profile grants recording access. Treat recordings and history as private.

## Remote execution and continuity

- `graft remote` configures and checks a reachable Graft endpoint. Choose the intended profile and grant only the access it needs. Graft does not provision devices, create a private network, or silently switch to another connected profile.
- Remote tabs, live viewing and handback work where both ends and their grants support them. A URL, a profile selection and a verified website sign-in are different things. Do not assume an existing sign-in carries over or a remote website session ends when a device grant is removed.
- Named sessions, deferred MCP tasks and execution receipts help a caller resume work. They do not promise that every page, site action or external request can be restored or replayed safely.

## Interfaces and maintenance

- `graft commands` and `graft settings` list the available CLI surface and settings. Use `graft doctor` to check connectivity. Some browser-data tools require one-time Chrome permissions.
- `graft mcp` serves browser code and catalog search over stdio; `graft mcp --http` serves Streamable HTTP. Use `graft mcp --site example.com` to expose the chosen mapped site's tools rather than the general browser surface. Target, grants and credentials still govern actual calls.
- The Node SDK from `@exomoon0/graft` connects to the daemon directly. It exposes browser code and mapped operations without running the CLI as a subprocess. Browser-free local utilities include `graft cache`, `graft queue`, `graft poll`, `graft bundle-diff`, and `graft xray`.
- Host-only cookie sync keeps values local and never exposes them to MCP tools: `graft cookies browsers` lists local Chrome installs, `graft cookies profiles chrome` lists Chrome profiles, and `graft cookies sync chrome --source-profile Default --domain example.com --to <profile>` copies only the requested domain scopes from a read-only snapshot into a stopped Graft-managed profile. Output carries counts and domain metadata only; `HttpOnly`, `Secure` and `SameSite` attributes are preserved. See [docs/cookie-sync.md](docs/cookie-sync.md).
- Start with `graft setup`. Use `graft update` for checkout-based installs; npm installations update through npm and then setup as described in the [README](README.md).
