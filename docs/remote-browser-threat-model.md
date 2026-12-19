# Remote browser threat model and Stage 0 integration contract

Status: frozen Stage 0 contract (2026-12-18). Covers the remote-browser wave merged into
`origin/main` as A `#225` (`d88c87fa`), B `#227` (`12589c4e`), C `#229` (`aa9d9616`), plus the
adjacent D `#228` (`1912f44a`) and E `#226` (`3a95af9e`) commits. This document is the audit
baseline for later remote-browser changes: new code must preserve every invariant below or
update this file with an explicit, reviewed decision.

## 1. Scope and trust boundaries

| Boundary | Components | Trust |
| --- | --- | --- |
| Local CLI / SDK | `apps/cli` (`remotes.ts`, `client.ts`, `tab-send.ts`, `remote-doctor.ts`) | Trusted user process; holds device token and local task journal; never prints tokens. |
| Core ingress | `apps/daemon/src/core-transport.ts`, `remote-bind.ts`, `trusted-proxy.ts` | Private network only (loopback or Tailscale `100.64.0.0/10`), TLS/WSS via Tailscale Serve or reverse proxy; every request authenticated as a device bearer. |
| Viewer HTTP/WS | `apps/daemon/src/remote-view-server.ts`, `remote-view-hub.ts`, `remote-view-input.ts`, `remote-view-lease.ts`, `remote-view-screencast.ts` | Loopback-only listener behind a TLS proxy; scoped viewer bearer for session creation, then one-shot ticket and HttpOnly cookie; viewer is a separate principal from Core. |
| One-tap preview / push | `handoff-notify.ts`, `remote-view-preview-server.ts`, `remote-view-store.ts`, `remote-session-token.ts` | Opaque request id only in the push link; redacted preview; mutating exchange requires exact Origin + JSON; viewer-only signed token returned in JSON, never a URL. |
| Browser execution | Chrome extension/engine via native messaging, `browser-cdp-link.ts`, `tab-handoff.ts` | Trusted user Chrome; agent and viewer share the target pause gate and durable human lease. |
| Remote handoff | `apps/cli/src/tab-send.ts`, `apps/daemon/src/remote-tab-send.ts`, `@graft/protocol` secret scrub/schema | Untrusted payload boundary: strict schema, secret/forbidden field refusal, URL sanitization, secret scrub before save/open. |
| Remote host packaging | `scripts/remote-host/*`, `docs/remote-host.md` | Systemd/Docker templates; no debugging port; loopback-only services; ARM64-aware image. |

Threats in scope: a hostile web page or LAN/WAN peer, a stolen or rotated device token, a leaked
URL, a second viewer or phone claiming the same tab, a viewer disconnecting or the daemon crashing
mid-action, stale/replayed input after navigation/rotation/restart, duplicate remote writes after
timeout, and secret exfiltration through URLs, logs, push payloads, tab-send, or local journal.

## 2. Frozen invariants (MUST / MUST NOT)

1. **Loopback by default.** The daemon stays on `127.0.0.1` unless the operator explicitly passes
   `--listen-tailnet` or `--listen-host <loopback|tailnet>`. `0.0.0.0`, `::` and other bind hosts
   are refused; `--allow-insecure-bind` is removed. The remote-view server binds loopback by
   default and rejects wildcard binds.
2. **Private/Tailscale HTTPS/WSS only.** Remote listeners accept only loopback or Tailscale
   `100.64.0.0/10` addresses. Public ingress is a TLS reverse proxy (for example Tailscale Serve)
   in front of a loopback listener. `Forwarded`/`X-Forwarded-*` headers are trusted only when the
   TCP peer is listed in `GRAFT_TRUSTED_PROXIES`; otherwise they fail closed. `graft remote doctor`
   refuses a plain `ws://` route to a non-loopback, non-Tailscale host.
3. **Host, Origin, authentication.** Viewer request routes check Host against the allowed public
   hosts and require an exact matching Origin plus `application/json` for mutating requests. Core
   WebSocket upgrades refuse any browser `Origin`. Every Core request needs the device bearer and
   the connection then uses a separate one-time `core.invite` token in `core.hello`; the device
   bearer is never reused as the hello token. Missing or unknown remotes fail closed and never
   fall back to the local daemon.
4. **Separate principals, credentials and scopes.** Core device credentials (`full`/`read`) are
   distinct from viewer credentials (`view`/`control`). A viewer session cookie cannot
   authenticate Core and a Core token cannot mint or drive a viewer session. Read-only viewer
   tokens may list/view but never dispatch input or control. Read-only Core tokens allow only
   health, ping, activity, browsers and tool list.
5. **Durable exclusive human lease and explicit handback.** Taking over a request pauses agent
   dispatch ONLY for the affected tab (other tabs in the same profile stay runnable), drains
   in-flight work, and persists the lease (`remote-view-leases.json`, mode 0600, atomic writes)
   before human input. Disconnect, idle lock, expiry, revocation, browser drop and daemon restart
   keep the lease paused. Only an explicit handback after re-resolving the same target, client
   instance/profile and expected URL/origin/page state resumes the agent. Lease files contain no
   tokens, input or frames.
6. **No query-string tokens; one-shot exchange to HttpOnly cookie.** The interactive viewer serves
   a page with an opaque CSRF cookie, requires a bearer header plus CSRF header on the session
   POST, issues a short-lived single-use ticket, exchanges it once on a second explicit POST for
   an `HttpOnly; SameSite=Strict; Path=/remote-view` session cookie, and authenticates the
   WebSocket only from that cookie. Query tokens are refused by the interactive route and never
   authenticate anywhere. The push link carries only `/remote-view/requests/<opaque-id>`.
7. **One-writer fencing.** Every viewer input/control message must carry `seq`, `epoch`,
   `targetGen` and `viewportGen`. The hub rejects stale epochs, targets, viewports and
   non-increasing sequence numbers. Takeover/handback bump `targetGen`, rotation/viewport changes
   bump `viewportGen`, and daemon restart creates a new `epoch`; replayed form submits from an old
   epoch/target are refused before any CDP dispatch.
8. **No secrets in URLs, logs or push payloads.** Remote URLs reject credentials, query strings
   and fragments. Notification provider URLs reject credentials/query/fragment; provider secrets
   stay in headers or form bodies. Push payloads carry only the opaque request id, generic lock
   screen copy and the link. Logs/errors scrub bearer/session tokens and URLs; the preview stores
   only redacted origin+path and scrubbed text, never form values or storage.
9. **Redacted notifications.** Handoff notifications are opt-in, require a non-empty
   `allowedSites` allowlist, dedupe by attention entry, survive restarts with retry/backoff, and
   never include tab URL, title, message, cookies, tokens or provider credentials.
10. **Tab-send sanitization, destination profile authorization and no cookies/storage.**
    `graft tab send` carries the resolved destination profile explicitly and the remote daemon
    enforces its server-side profile allowlist (`GRAFT_REMOTE_PROFILES` / `--remote-profiles`)
    across every execution path (`core.browser.run`, `core.tool.call`, `core.chat.pin`,
    `core.handoff`, `core.tab.receive`), failing closed with `REMOTE_PROFILE_DENIED` /
    `REMOTE_PROFILE_REQUIRED` and pinning the named profile before opening tabs. `graft tab send` reads only http(s) URLs,
    titles/group names and public site abilities/notes. It strips userinfo, fragments, auth and
    signed-URL query parameters, refuses credential-looking text/keys, never reads forms, browser
    storage, permissions or scripts, and the remote re-validates the strict schema and refuses
    secret/forbidden fields before saving an owner-only inbox bundle and opening tabs.
11. **ARM64-aware host packaging.** The host installer/container detect `amd64` vs `arm64`,
    refuse unsupported CPUs, install architecture-appropriate Chrome or fall back to Debian
    Chromium on arm64, run as non-root with Chrome sandbox enabled, use a dedicated persistent
    profile, restart on failure, and keep a single-writer host lock.
12. **Task journal intent/result/outcome-unknown.** A remote write records an intent before the
    request, a definitive result on reply/refusal, and `outcome-unknown` when the transport drops
    or times out after the request may have arrived. Entries carry the checked browser-action
    receipt shape (`effect`, `outcome`, `verification`, `documentEpoch`, `next`; no page-text
    delta), the last verified step and any uncertain outcome (`inspect_postcondition` or
    `ask_human`). After `outcome-unknown`, a new request id is refused until the postcondition is
    inspected or the same request id is replayed; a retried request id must not repeat a write:
    the remote keeps a durable per-request receipt ledger (`state=complete` replay; pending or
    corrupt receipt returns `OUTCOME_UNKNOWN` without opening tabs, preserving progress).
13. **Remote doctor and authorized profile routing.** `graft remote doctor <name>` checks
    identity/token source, route security and reachability, authorized/pinned/connected browser
    profile, extension/engine health, local storage/config hygiene, and warm round-trip latency
    with redacted output and explicit pass/fail per check. Named remotes may authorize exact
    profiles (`profiles`/`profile` in remotes.json, CLI/SDK/MCP routing); unauthorized, ambiguous
    or offline profiles fail closed and never fall back to another profile.
14. **One typed request lifecycle.** Login/captcha/approval/hand-off is one `HumanRequest` with
    one stable id emitted across attention, approvals NDJSON, MCP events, push and remote-view.
    Preview exchange is one-shot and bridges `v1`/`rv1` viewer sessions for the exact bound
    profile+tab; viewer bearer tokens and config can be profile-scoped; wrong-profile/offline/
    denied/changed-state opens and handbacks fail closed.
15. **Host-bound live continuation refs.** Requests, approval rows, hand-backs and journal entries
    reference live tabs/tab groups on the owning host by generic host name (`GRAFT_HOST_NAME` or
    machine hostname), profile, tab id and group id — never by reconstructing a tab elsewhere.
    Another host refuses (`HOST_MISMATCH`), an unauthorized profile is denied, and an offline
    browser or missing tab fails closed (`BROWSER_OFFLINE`). `graft tab send` stays sanitized
    context-only when reopening elsewhere and keeps the source tab until the remote receipt.
16. **Truthful destination readiness + explicit scoped carryover + live fallback.** For an
    explicit site/account scope, `graft remote readiness`/`doctor`/MCP `graft_remote_readiness`
    reports `READY_REMOTE_PROFILE`, `READY_DELEGATED_AUTH`, `NEEDS_ONE_TIME_REMOTE_SIGNIN`,
    `BLOCKED_OFFLINE_HOST` or `UNSUPPORTED_CARRYOVER` from an owner-only 0600 carryover policy plus
    verified host/profile reachability. The only credential path is explicit, approval-gated
    scoped per-site carryover (`graft remote carryover` / MCP
    `graft_remote_carryover`) with a server-signed single-use grant minted only by human
    `/approvals` approval (or scoped policy=allow) and bound to exact hosts/profiles/origins/
    account/request/expiry: single approved site + auth subdomains, never a full profile dump,
    explicit exclusion list fail-closed, ephemeral X25519 + AES-256-GCM envelope with AAD binding
    host/profile/site/account/requestId/operation, zero plaintext on disk/logs/agent/MCP,
    bounded counts/values, CDP import/reload + observed account verification, and automatic Layer
    2 live hand-off fallback on DBSC/rejected cookies/2FA with a redacted structured receipt.
    Readiness/tab-send stay non-credential; profiles never switch silently. Live hand-off links
    support HTTPS `--public-url` (path prefix preserved) and a viewer-cookie reconnect grace
    window with clean HTML status pages. A loopback fixture proves delegated-auth independence
    and a device-bound web session resuming via the durable continuation journal with zero
    duplicate writes. Readiness framing remains groundwork + fallback for the broader goal.

## 3. Audit of merged A/B/C/D/E code

| Invariant | Status | Evidence / gap |
| --- | --- | --- |
| Loopback default, no wildcard | Verified | `remote-bind.ts` `validateBindHost`/`parseRemoteFlags`; `tab-handoff-bind.ts`; tests `remote-bind.test.mjs`. |
| Tailscale/private route + trusted proxy | Verified (documented nuance) | Remote Core binds only loopback/100.64/10 and rejects `Origin`; preview/request route uses `trusted-proxy.ts` (`GRAFT_TRUSTED_PROXIES`, Host, Origin, JSON). Core listener does not consume `Forwarded` headers; it relies on its loopback/tailnet bind and bearer, so keep it behind Tailscale Serve rather than exposing the port. |
| Host / Origin / auth | Verified for Core and preview; **partial** for interactive viewer | Core refuses any `Origin`; preview route requires exact Origin+JSON and fails closed on untrusted forwarded headers. Interactive viewer POSTs use loopback Host + CSRF double-submit cookie/header and reject cross-site fetch metadata, but do not require a missing `Origin` header to fail; preview route ignores query parameters rather than rejecting them (it never authenticates from them). |
| Separate Core vs viewer principals/scopes | Verified; **both gaps closed** | Core bearer → one-time invite; viewer scopes `view`/`control`; viewer cookie not accepted by Core and vice versa. Preview exchange now bridges to an interactive `rv1` session for the exact bound profile+tab (cookie + `viewerUrl`), interactive `/api/session` accepts both opened `v1` preview tokens and `rv1` session tokens, and bearer tokens/config can be profile-scoped (`GRAFT_REMOTE_VIEW_PROFILES` / `profiles`). Live bearer revocation still takes effect on restart/rotation (no live admin revoke route). |
| Fail-closed missing remote | Verified | `remotes.ts` resolves only named/config/env targets; CLI tests cover unreachable remote with a live local daemon present; `graft remote doctor` also resolves strictly by name. |
| Durable exclusive lease + handback | Verified | `remote-view-lease.ts`, `remote-view-hub.ts`; fault suite covers takeover, disconnect, crash/restart, 30 s drop, URL-changed handback refusal. |
| No query-string tokens, one-shot ticket → HttpOnly cookie | Verified | Interactive route rejects `?token`/`?t`, single-use ticket, HttpOnly SameSite cookie, cookie-only WS. Preview exchange is one-shot (a second `open` returns 409) and mints an interactive `rv1` session cookie in the integrated daemon while standalone preview keeps the signed `v1` token in JSON, never in a URL. |
| One-writer epoch/seq/target/viewport fencing | Verified | `remote-view-hub.ts` `acceptFence`; takeover/handback/switch bump generations; rotation bumps `viewportGen`; restart rotates `epoch`; fault suite verifies stale viewport and old-epoch replay refusal. |
| No secrets in URLs/logs/push | Verified | `remotes.ts`, `remote-session-token.ts`, `handoff-notify.ts`, `remote-view-auth.ts`, `secret-scrub.ts`; preview redaction and push payload tests/fault suite. |
| Redacted notifications | Verified | `handoff-notify.ts` allowlist, opaque payload, outbox dedupe/retry/quiet hours; provider secret redaction in errors. |
| Tab-send URL sanitization, no cookies/storage | Verified; **duplicate-write gap fixed** | `packages/protocol/src/core-client.ts` strict schemas + `secret-scrub.ts`, CLI `tab-send.ts`, daemon `remote-tab-send.ts`. Added idempotent durable receipts and client task journal (below). |
| ARM64-aware host packaging | Verified statically | `scripts/remote-host/detect-arch.sh`, `Dockerfile`, `install-systemd.sh`, `docs/remote-host.md`, `scripts/remote-host.test.mjs`. Target-architecture build is still an operator/CI check; no Docker build was run in this Oracle task. |
| Task journal intent/result/outcome-unknown | **Gap found and fixed** | Merged code only had a result-only CLI cell journal. Added `apps/cli/src/remote-task-journal.ts` (intent/result/outcome-unknown for `tab send`, scrubbed/secret-free), wired in `tab-cmd.ts`, plus durable receipt ledger in `remote-tab-send.ts` (complete replay, pending/corrupt `OUTCOME_UNKNOWN`, concurrent duplicate sharing one execution). Extended with the PR #232 checked-action receipt schema, last verified/uncertain step, pending progress and a zero-blind-replay guard (`--request-id` / `--outcome-checked`). |
| Host-bound live continuation refs | **Gap found and fixed** | `HumanRequest` carries optional `host` and live tab `group`; approvals rows/hand-backs return `liveTab`/`liveGroup`; remote-view preview records and leases carry `host` and fail closed on `HOST_MISMATCH`, denied profile or offline/missing tab. Two-host fixture tests cover both directions. |
| Remote doctor | **Gap found and fixed** | Merged CLI had only `remote add/list/remove/test`. Added `graft remote doctor <name> [--profile <name|clientId>] [--json]` (`apps/cli/src/remote-doctor.ts`, `remote-cmd.ts`) covering identity, route, browser/profile, extension/engine, local storage/config, and warm latency p50/p95. Extended with `--site`/`--account` and `graft remote readiness` + MCP `graft_remote_readiness` truthful carryover statuses (`remote-readiness.ts`), 0600 carryover policy validation, redacted output and fail-closed profile handling; loopback fixture tests prove delegated-auth independence and web-session manual handoff + durable continuation with zero duplicate writes (`remote-readiness.test.mjs`). |

### Remaining gaps (not silently fixed in this wave)

- **Live bearer revocation:** bearer rotation is enforced when the daemon restarts with a new
  token list; there is no admin route to revoke a bearer and its live sessions without restart.
- **Interactive viewer Origin strictness:** interactive POSTs remain CSRF double-submit + loopback
  Host guarded rather than requiring a non-empty exact `Origin` on every mutation. If a future
  reverse proxy exposes the interactive route publicly, add exact-Origin enforcement there.
- **IME composition:** `Input.insertText` handles pasted/typed Unicode (tested with Japanese and
  accents), but no `Input.imeSetComposition` path exists for in-progress IME composition.
- **Latency harness realism:** the fault-suite network proxy is real loopback TCP with 100 ms RTT
  and a 3 Mbps byte-paced cap, but CDP/browser paint is a deterministic fake emitting 16 KiB
  frames (no real Chrome or WAN). Numbers are a synthetic floor, not a guarantee on a specific
  phone/network. The 30 s drop advances a virtual clock instead of sleeping wall-clock 30 s.
- **Remote host disk storage:** `graft remote doctor` validates local config/storage; remote-host
  disk/free-space and extension restart health are still checked by `graft doctor --json` on the
  host itself. The doctor latency check measures warm Core ping RTT as an input-path proxy; the
  frame path is measured by the fault suite.

## 4. Verification commands and results

```sh
pnpm build
node --test apps/cli/test/remotes.test.mjs \
  apps/cli/test/remote-readiness.test.mjs \
  apps/cli/test/tab-send-cli.test.mjs \
  apps/cli/test/tab-send.test.mjs \
  apps/cli/test/remote-task-journal.test.mjs \
  apps/daemon/test/remote-tab-send.test.mjs \
  apps/daemon/test/remote-continuation.test.mjs \
  apps/daemon/test/remote-view-preview.test.mjs \
  apps/daemon/test/remote-view-server.test.mjs \
  apps/daemon/test/remote-view.test.mjs \
  apps/daemon/test/remote-view-hub.test.mjs \
  apps/daemon/test/remote-bind.test.mjs \
  scripts/remote-host.test.mjs
node scripts/fault-suite/remote-fault-suite.mjs
node scripts/fault-suite/remote-fault-suite.mjs --json
```

Fault-suite coverage (production compiled modules, fake CDP, real loopback HTTP/WS/TCP):

- two profiles / two controllers (input targets only own profile/tab; duplicate tab claim 409)
- stale link, expired preview, single-use ticket replay, expired session and stale WS cookie
- preview bot: Host/CSP/query-token refusal, redacted preview, Origin/JSON checks, push payload
- revoked credentials: live socket close, cookie clear, ticket invalidation, read-only scope
  refusal, rotated bearer and old session cookie after restart
- cross-profile request fencing (tab switch to other profile refused, zero CDP actions there)
- simultaneous claim (two concurrent session POSTs: exactly one 200/one 409; duplicate takeover
  refuses with one lease)
- background agent work (drain blocks input, profile siblings paused, agent held until explicit
  handback)
- crash during sign-in (lease survives restart, URL change blocks handback, matching target resumes)
- 30 s network drop (lease survives, no session silently resumes, rejoin stays in user mode)
- rotation / stale viewport / Unicode IME text (`insertText`), oversized input error echoes nothing
- daemon restart after form submit (new epoch refuses old submit; duplicate tab-send request id
  opens once and pending receipt returns `OUTCOME_UNKNOWN`)

Measured on Oracle with `node scripts/fault-suite/remote-fault-suite.mjs`:

- 11 deterministic fault scenarios: all passed; no token/secret appeared in logs, previews, push
  payloads, journal or lease files.
- Synthetic network setup: 50 ms one-way delay each direction (100 ms RTT), 1.5 Mbps each
  direction (3 Mbps aggregate), 16 KiB base64 frame, 5 ms fake paint, production viewer
  server/hub/screencast over loopback WS, fake CDP.
- First-frame warm latency p95: **125 ms** (samples ~119–125 ms), target < 2000 ms.
- Input-to-visible latency p95: **260 ms** (samples ~256–260 ms), target < 350 ms.
