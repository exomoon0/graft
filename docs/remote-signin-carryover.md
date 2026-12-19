# Remote sign-in carryover assessment and truthful destination readiness

**Readiness framing: GROUNDWORK + FALLBACK — NOT parity.** The product brief is browser-wide
sign-in continuity across paired devices: an agent hits a login on Oracle, emits a generic
site-agnostic request for access to the account already signed in on the Mac, the owner approves,
and the same account is usable on Oracle without a second interactive sign-in while the Mac
sleeps. Readiness reports and the request/approval lifecycle remain groundwork + manual fallback
for that broader goal. On top of them, Graft now ships **scoped, explicitly approved per-site
session carryover** (Layer 1) with an automatic **live hand-off fallback** (Layer 2): only the
approved site's cookies + DOMStorage (plus its auth subdomains) are exported, sealed in an
ephemeral AES-256-GCM envelope over the authenticated daemon link, imported/reloaded/verified on
the destination, and never written to disk, logged or returned to an agent. Sensitive sites can be
excluded and fail closed; DBSC/rejected-cookie/2FA outcomes automatically fall back to a live
hand-off view with a truthful structured receipt. This document records the public research
behind that boundary, the readiness statuses, and the controlled loopback verification without
live credentials.

## 1. Firm boundary

- Graft never automatically extracts, copies, replays, or tests live cookies, session storage,
  tokens or passwords between hosts. The only credential path is explicit, approval-gated scoped
  per-site carryover (Layer 1): one approved site + its auth subdomains, bounded, encrypted with
  ephemeral AES-256-GCM keys whose AAD binds host/profile/site/account/requestId/operation, zero
  plaintext to disk/logs/agent/MCP, exclusion list fail-closed, and truthful observed-account
  verification with automatic Layer 2 live hand-off fallback on DBSC/rejection/2FA. There is no
  silent or full-profile cookie sync.
- `graft tab send` stays strictly sanitized context-only (URLs, titles/group names, public site
  abilities/notes). Auth is never part of a tab send.
- Tailscale/private-network reachability is only reachability, never profile consent. An
  unauthorized, ambiguous or offline profile fails closed; Graft never silently switches profiles.
- Every readiness answer is for an explicit `--site` and `--account` scope and is redacted: tokens
  and credential-looking text never appear in output.
- The controlled verification uses a local Node fixture with synthetic, loopback-only tokens. No
  real site, account, Chrome, live credential or external network is involved.

## 2. Shipped groundwork vs unresolved browser-wide gap

### Shipped groundwork in this PR (groundwork + fallback, not parity)

- Generic, site-agnostic cross-device account-access request/approval lifecycle built on the
  existing `HumanRequest` shape, paired-host routing (`--host`/`--browser profile@remote`),
  attention/approvals/remote-view one-tap links, and the #235 durable continuation journal and
  remote receipt ledger. No bespoke site integrations are required for the request/approval flow.
- Truthful destination readiness for an explicit site/account scope (`graft remote readiness`,
  `graft remote doctor --site --account`, MCP `graft_remote_readiness`) that reports whether the
  destination host/profile can proceed, needs one manual sign-in, is offline, is unsupported, or
  has a declared delegated-auth/remote-profile path. Readiness itself never copies
  cookies/tokens/storage, never switches profiles and fails safe to manual handoff.
- Scoped on-demand carryover (`graft remote carryover ...`, MCP
  `graft_remote_carryover`): human `/approvals` approval of the exact scope, server-signed
  single-use grant bound to hosts/profiles/origins/account/request/expiry, single-site cookies + DOMStorage scope
  with auth subdomains, explicit exclusion list (`graft remote exclude`), ephemeral encrypted
  envelope, CDP import + reload + observed account verification, and automatic Layer 2 live
  hand-off fallback on DBSC/rejected cookies/2FA with a structured receipt.
- Manual `/remote-view` fallback: when continuity needs a human, Graft names the exact-tab
  one-tap `/remote-view/requests/<id>` handoff, the expected site/account, and the durable
  continuation request id so the job resumes after one manual sign-in without duplicate writes.
- Controlled loopback fixture verification (zero live credentials): delegated-auth destination
  independence after source disconnect, and a device-bound web session that refuses copied
  cookies, signals manual handoff, and resumes with zero duplicate writes.

### Unresolved browser-wide continuity gap (explicitly NOT solved in this PR)

Actually carrying an arbitrary site's Mac Chrome sign-in to Oracle so Oracle stays signed in with
the Mac asleep **without a second interactive login and without extracting/replaying live cookies
or tokens** remains an OPEN, UNRESOLVED ARCHITECTURAL GAP. It is not solved by readiness checks,
by the manual `/remote-view` handoff, by durable continuation, or by an OAuth integration list.
This PR does not claim parity with cookie-sync tools, and it does not add automatic cross-device
login/session/cookie sync. The generic request/approval flow can ask the owner for access, but
the actual browser-wide session handoff is still manual when a site requires an interactive
sign-in, and sites with device binding, hardware keys, or rotating refresh-token races may block
continuity even with owner approval. The tradeoffs below explain why Graft will not close that
gap by copying credentials.

## 3. Public research reviewed (accessed 2026-12-18)

| Source | What it establishes |
| --- | --- |
| <https://executor.sh/browse> | Executor Browse markets "Your browser, everywhere": sync history, bookmarks, cookies and site storage across paired devices, with a server for agents while a laptop sleeps. It also states: "Some sites ask you to sign in again." |
| <https://github.com/UsefulSoftwareCo/executor-browse#readme> | README describes pairing Identities, end-to-end encrypted peer sync, `sq login`/live sign-in takeover, `browser_request_login`, and explicitly notes "Some sites will still ask you to sign in again." It says Device Bound Session Credentials (DBSC) sites "stay local to the device where you signed in." |
| <https://executor.sh/browse/privacy> | Privacy policy warns that a synced session can sign someone in as you, that paired devices/agents may read private data or act as you, and that cookies/site storage can unlock accounts. |
| <https://executor.sh/browse/SKILL.md> | Agent setup warns that cookies/site storage may unlock accounts, sync can replace local site data, and conflicts may require a new login. |
| <https://github.com/UsefulSoftwareCo/executor-browse/issues/25> and <https://github.com/UsefulSoftwareCo/executor-browse/pull/28> | Public issue/PR on background cookie rotation on a stale site version repeatedly creating site conflicts, fixed by deferring background uploads until the winner is applied. Shows why cookie sync has conflict/refresh-version hazards. |
| <https://github.com/UsefulSoftwareCo/executor-browse/pull/22> | Public PR adding DBSC protection, local protected-site storage, remote takeover/live sign-in, and awake-peer routing. Confirms device-bound sessions are intentionally kept local. |
| <https://github.com/UsefulSoftwareCo/executor/issues/1520>, <https://github.com/UsefulSoftwareCo/executor/pull/1537>, <https://github.com/UsefulSoftwareCo/executor/pull/2036>, <https://github.com/UsefulSoftwareCo/executor/pull/2037> | Public concurrent OAuth-refresh analysis: two instances/sessions can redeem one single-use rotating refresh token; the loser gets `invalid_grant`, and some providers revoke the whole token family. The fix adopts the winner's rotated token and dedups refresh, but this race is exactly why copying cookie-bound sessions is brittle. |

**Rhys's simultaneous-refresh race note:** a standalone Rhys-authored public note on this exact
topic was not located through public web/GitHub search on 2026-12-18. The closest primary public
sources are the Executor Browse statements above ("Some sites will still ask you to sign in
again", DBSC stays local) and the UsefulSoftwareCo/executor concurrent-refresh race issues/PRs
listed above. This assessment does not invent a quote or claim a source that was not found.

### Takeaways from Executor Browse

Executor Browse is a real Chromium browser, Chrome extension and `sq` CLI that syncs history,
bookmarks, cookies and site storage between paired devices with end-to-end encryption and no
central copy. It is honest that syncing is not universal: some sites still ask for sign-in, DBSC
sites stay on the signing-in device, and remote sign-in is handled by a private live-sign-in
takeover (`sq login` / `browser_request_login`) rather than by handing an agent a one-time code.
It also exposes the trade-off Graft refuses to take: paired devices/agents can act as the user and
receive copies of sessions, and background cookie rotation can conflict with stale site versions.
Executor Browse is therefore evidence for both the appeal of browser-wide continuity and the
limits that keep Graft's first PR honest as groundwork + fallback rather than parity.

## 4. Cases that can meet "no second login" cleanly with supported account authorization

The product remains browser-wide and site-agnostic: these are honest readiness paths for an
explicit site/account scope, not a per-site integration roadmap or an OAuth integration list.
Graft does not need bespoke site integrations for the request/approval flow; the statuses simply
avoid over-promising where a site's own authorization can be used cleanly:

1. **`READY_DELEGATED_AUTH`** — sites with an official delegated authorization path: OAuth 2.0 /
   OIDC authorization code or device flow, a delegated client, or an API token/app password the
   site explicitly issues for this purpose. The destination host authorizes itself (or receives
   its own token from the owner) and then works independently. No source cookie is copied.
2. **`READY_REMOTE_PROFILE`** — a one-time persistent sign-in on the always-on destination host's
   own authorized Chrome profile. The user signs in once on that profile; when the laptop sleeps
   the remote profile keeps its own session. Graft verifies host reachability and the exact
   authorized profile connection, but never reads cookies to prove the account.
3. **Server-side sessions designed for multiple devices** where each device gets its own token
   (for example, per-device OAuth refresh tokens or multi-device API tokens). Each device can
   refresh independently, so no simultaneous-refresh race occurs between hosts.

None of these is a substitute for the unresolved browser-wide automatic session-transfer gap in
section 2; they are the cases where continuity can be truthful without brittle cookie copying.

## 5. What cannot honestly be promised without brittle cookie copying

For standard cookie-bound consumer web apps, Graft cannot promise seamless carryover:

- **Single-use rotating refresh tokens and simultaneous refresh races:** if two hosts hold the
  same cookie/token family and both refresh at once, one grant can consume the token and the
  other gets `invalid_grant`; some providers revoke the whole family. The executor issues/PRs
  above document exactly this failure.
- **Device binding / DBSC:** Device Bound Session Credentials bind keys to one device; copied
  cookies do not work and protected sessions must stay local (Executor Browse PR #22, README).
- **Session invalidation:** signing in elsewhere, password changes, logout-other-sessions, IP/ASN
  or fingerprint changes, and anti-bot checks can invalidate or challenge a copied session.
- **Stale/conflicting cookie state:** background cookie rotation against a stale site version
  creates conflicts and repeated sign-in/restore choices (Executor Browse issue #25/PR #28).
- **No central copy / consent:** copying cookies would make the destination act as the user and
  expose private data (Executor Browse privacy policy); Graft's boundary forbids it.

For these sites Graft reports `NEEDS_ONE_TIME_REMOTE_SIGNIN`: the destination performs one manual
sign-in through the exact-tab `/remote-view` handoff, and the task resumes via the durable
continuation journal/receipt id. If a site is known to be device-bound or otherwise unsuitable,
declare it `unsupported` so Graft reports `UNSUPPORTED_CARRYOVER` instead of suggesting a
cookie-copy workaround. This manual fallback is the shipped behavior, not automatic browser-wide
continuity.

## 6. Truthful readiness in Graft

### Statuses

| Status | Meaning | Action |
| --- | --- | --- |
| `READY_REMOTE_PROFILE` | Owner declared a persistent sign-in for this exact site/account on the destination profile; host and authorized profile are reachable. | Proceed with `--host <remote> --browser <profile>@<remote>`; no second login. |
| `READY_DELEGATED_AUTH` | Site/account is declared delegated-auth; destination can authorize independently. | Run the site's official OAuth/device-flow/API-token authorization on the destination, then continue. |
| `NEEDS_ONE_TIME_REMOTE_SIGNIN` | Cookie-bound web session (or no declaration); destination is online but needs one manual sign-in. | Open the site on the destination profile, call `browser.handoff({kind: "auth", site, account})` for the one unified sign-in card (use the active paired session or sign in manually), then resume with the same durable request id. |
| `BLOCKED_OFFLINE_HOST` | Destination host is unreachable, its extension/engine is unhealthy, or the authorized profile is not connected. | Reconnect the private route/daemon/profile; never switch profiles. |
| `UNSUPPORTED_CARRYOVER` | Owner declared this exact site/account unsupported for carryover (for example device-bound), or the site is on the explicit exclusion list. | Keep the task on the source host or use supported delegated auth/API; carryover fails closed. |

A profile-denied or ambiguous multi-profile request is a fail-closed refusal
(`REMOTE_PROFILE_DENIED` / `REMOTE_PROFILE_REQUIRED`), not a silent fallback. Every JSON report
and CLI/MCP text output carries `framing: "groundwork-fallback"` and an `unresolvedGap` note so
consumers cannot mistake a readiness result or manual handoff for browser-wide parity.

### Owner declaration file

Readiness never guesses delegated support. Without a declaration it fails safe to
`NEEDS_ONE_TIME_REMOTE_SIGNIN`. The owner records exact site/account modes in
`<dataDir>/remote-carryover.json` (mode `0600`, symlinks and loose permissions refused):

```json
{
  "version": 1,
  "scopes": [
    {
      "site": "app.example.test",
      "account": "owner@example.test",
      "mode": "delegated-auth"
    }
  ]
}
```

Modes are `remote-profile`, `delegated-auth`, `web-session` and `unsupported`. Duplicate
site/account scopes, unknown fields, unknown modes or invalid scopes fail closed.

The same 0600 file carries the owner carryover policy used by `graft settings`:

- `carryoverPolicy=ask` (default) requires a human approval of the exact carryover scope in the
  destination `/approvals` page (the `CARRYOVER_APPROVAL_REQUIRED` error includes the exact clickable link), which mints a server-signed single-use grant bound to the exact
  source/destination hosts and profiles, origins, account, request id and expiry. The first run
  registers the proposal (valid for 15 minutes) and fails closed until the owner clicks Approve carryover and retries.
- `carryoverPolicy=allow` mints a scoped daemon grant for non-excluded sites without a human
  click; protected bank/payment/password-manager sites, exclusions and multi-account isolation
  checks still fail closed, and cookies still never touch the agent, model or disk.
- `carryoverPolicy=off` refuses carryover before any export or import.
- `carryoverExcludeSites` is a comma-separated list of domains or `*.domain` patterns (for example
  `graft settings set carryoverExcludeSites=example.com,*.payments.example`). Exclusions always
  fail closed, and sensitive bank, payment and password-manager sites stay protected under
  `allow` too. `graft remote exclude`/`unexclude` keep editing the same list.

### CLI, doctor and MCP

```sh
graft remote readiness box --site app.example.test --account owner@example.test --profile work
graft remote doctor box --site app.example.test --account owner@example.test --profile work --json
graft remote doctor box --profile work   # unchanged health report without a readiness scope
```

MCP `--tools all` exposes `graft_remote_readiness` (`{remote, site, account, profile?}`) and
returns the same redacted JSON report. Readiness reuses the #234 authorized host/profile routing,
reports the exact-tab `/remote-view` handoff shape for manual sign-in, and relies on the #235
durable continuation journal and remote receipt ledger so a resumed request id never repeats a
write.

`graft remote carryover <name> ...` auto-picks the local source Chrome profile when exactly one
is connected (`--profile` is required with 0 or 2+ connected profiles), and resolves an open tab
matching the approved site on that profile automatically when no source tab id is given, so live
Mac->remote carryover works without a pre-supplied tab id; pass `--source-tab <tabId>` (or MCP
`sourceTabId`) to pin a specific source tab. The destination import still requires the exact
approved waiting tab id and fails closed without it. The approved `/approvals` proposal is valid
for 15 minutes and single-use; `CARRYOVER_APPROVAL_REQUIRED` errors include the exact clickable
`/approvals` link. A `browser.handoff({kind: "auth", site, account})` card id is not a HumanRequest
id: approve that card directly instead of passing it to carryover.

### 6.1 Unified auth hand-off card and active-account-only guard

External agents no longer need to know about cookies, carryover CLI commands or `/approvals` URLs.
They call `browser.handoff({kind: "auth", site, account})` (also MCP `browser_handoff`) and hand
the person one single-use link. Opening it shows one card with two choices when a paired source
Chrome profile is available:

- **Use my active `<site>` session** — a real human click on that card is the approval. It mints
  the existing Ed25519-signed single-use grant bound to the exact site/account/requestId/source
  host/profile/destination host/profile/origins/expiry (J29), exports only the currently active
  account on the paired source Chrome, strips known separable switcher artifacts such as
  `auth_multi`, and fails closed on unknown or inseparable jars (J30). The caller/agent cannot
  self-approve; every grant slot is single-use, and tamper/replay/expiry/revocation fail closed.
- **Sign in manually** — falls back to the existing single-use live hand-off viewer in the same
  browser tab.

Before any export, Graft observes the source Chrome's active account. If the requested account is
different, the card and the structured daemon/CLI/MCP error block before export with:

`Currently active on source Chrome: <active>. Switch to <requested> in Chrome first, then click Approve.`

The card keeps the link unspent after this pre-export block so the person can switch accounts in
Chrome and click Approve again on the same card; nothing is exported or transferred until the
source observation matches. Graft never tries to extract an account token from a switcher cookie.

### 6.2 Reachable tailnet hand-off and approval links

The loopback-only default is unchanged. When the daemon opts into Tailscale with
`GRAFT_LISTEN_TAILNET=1` (or the standalone `--listen-tailnet` flag), the unified hand-off relay
and approvals inbox bind the machine's Tailscale IPv4 address (100.64.0.0/10) and build their
links from that reachable base, so no manual `ssh -R` port forward is needed. An explicit
`GRAFT_HANDOFF_PUBLIC_URL` / `--public-url` HTTPS base (for example Tailscale Serve) still takes
precedence and keeps its existing Host/path/auth checks. The relay still accepts only loopback or
named private addresses, the one-time link token stays in the path and is spent by the first
committed action, and the approvals page keeps its per-daemon token in the fragment and strict
same-origin JSON action checks.

## 7. Controlled loopback verification

`apps/cli/test/fixtures/loopback-carryover-service.mjs` is a local Node HTTP fixture (zero live
credentials, zero external network) modeling two site styles, exercised by
`apps/cli/test/remote-readiness.test.mjs`:

- **(a) Delegated-auth carryover:** destination and source each obtain synthetic device-flow
  tokens on the loopback service. The source host then disconnects/sleeps (its token is revoked);
  the destination's own token still reads and writes, and an idempotent request-id replay never
  writes twice. No web-session login and no cookie copy occur.
- **(b) Non-delegable web session:** readiness reports `NEEDS_ONE_TIME_REMOTE_SIGNIN` with the
  exact-tab `/remote-view` handoff guidance. A copied source cookie is refused by the fixture
  (`SESSION_DEVICE_BOUND`), proving cookie copying is not viable. The destination performs one
  manual loopback sign-in, then a write whose response is dropped after commit records
  `outcome-unknown` in the #235 task journal. The zero-blind-replay guard blocks a new request id,
  while replaying the same request id returns the stored receipt with zero duplicate writes.

The tests also cover every readiness status, policy-file validation/permissions, redacted CLI and
doctor output, MCP tool routing, fail-closed profile denial and offline/connected-profile
blocking.

## 8. Residual gaps

- **Browser-wide automatic sign-in continuity remains unresolved:** there is no silent/automatic
  browser-wide transfer without explicit per-request approval. Scoped, approval-gated per-site
  carryover (Layer 1) is implemented with encrypted ephemeral envelopes, exclusions and observed
  verification; the readiness/request lifecycle framing and manual `/remote-view` fallback remain
  groundwork + fallback for the broader goal.
- Readiness does not verify a destination account's signed-in state by reading cookies;
  `remote-profile` relies on the owner's declaration plus host/profile reachability. Scoped
  carryover verifies by observing the destination page/account, never by inferring success.
- There is no automated discovery of a site's auth capabilities; the owner declares the exact
  site/account mode in `remote-carryover.json`.
- The readiness report names the exact-tab `/remote-view` handoff shape and next step but does not
  create a live request until a destination tab actually hands off through the existing attention/
  approvals/remote-view flow.
- The loopback fixture proves protocol behavior and durable continuation, not any real site's
  anti-bot or device-binding behavior; real delegated auth and one-time sign-in remain the user's
  choice on the destination.
