# Always-on Graft remote host

Run Graft on a small always-on Linux machine (VPS, home server, Oracle ARM64 instance) so tabs
can keep waiting for you while your laptop is off. The host runs a private Xvfb display, a real
Chrome/Chromium with the Graft extension auto-loaded, the daemon supervisor (restart-on-crash),
a watchdog and a single-writer lock. Two optional features build on it:

- **Hand-off push notifications** tell you when a tab needs a sign-in, 2FA or checkout approval.
- **Tab send** hands a local tab or tab group to the remote browser: `graft tab send --to <remote>`
  sends only sanitized URLs, titles/group names and public site abilities/notes.

Nothing here exposes a Chrome debugging port. The daemon talks to its extension through Chrome
native messaging; the only optional listener is the loopback remote-view server for preview and
POST exchange links.

## 1. Install with systemd (Linux host)

Prerequisites: Node.js 22.19 or newer, pnpm, Xvfb, xauth, Chrome or Chromium, and a non-root
user that owns the Graft data directory. Build Graft first:

```sh
pnpm install && pnpm build
```

Then run the installer as root from the checkout:

```sh
sudo ./scripts/remote-host/install-systemd.sh
```

The installer renders `scripts/remote-host/graft-remote-host.service.in` with this checkout's
paths, creates `/etc/graft-remote-host.env` (mode 600, with a generated
`GRAFT_REMOTE_SESSION_SECRET`) if missing, installs `graft-remote-host.service`, enables it and
starts it. Edit the env file to add notifications, remote-view public URLs and proxy settings,
then restart the unit:

```sh
sudo systemctl restart graft-remote-host
```

The unit runs as the service user (not root), keeps Chrome's sandbox enabled, uses a dedicated
persistent profile at `<XDG_DATA_HOME>/graft/profiles/<GRAFT_PROFILE>/chrome`, and restarts on
failure (`Restart=always`, `RestartSec=3`). The host script holds
`<dataDir>/remote-host.lock` so a second process cannot write the same data/profile. It checks
free disk space (`GRAFT_MIN_FREE_MB`, default 512) and runs a watchdog that relaunches Chrome if
it exits and restarts Chrome after repeated `graft doctor --json` failures.

## 2. Install with Docker Compose

```sh
cd scripts/remote-host
cp remote-host.env.example .env
# edit .env: set GRAFT_REMOTE_SESSION_SECRET and public URLs/proxy settings
docker compose up -d --build
```

The image builds from the repository root with `scripts/remote-host/Dockerfile`. It runs as the
non-root `graft` user with Chrome's sandbox enabled by default (no `--no-sandbox`), mounts a
persistent volume at `/home/graft` (including the dedicated Chrome profile and Graft data), and
has a Docker health check running `graft doctor --json`. Compose uses `init: true` and
`stop_grace_period: 30s` so shutdown is graceful.

### CPU architecture (including Oracle ARM64)

`scripts/remote-host/detect-arch.sh` maps the host CPU to `amd64` or `arm64`; unsupported CPUs
fail clearly instead of receiving an x86-only package. The Dockerfile is architecture-aware:
`amd64` installs Google Chrome stable, while `arm64` tries the arm64 Chrome package and falls
back to Debian Chromium (override with `GRAFT_CHROME_DEB_URL`, or set `GRAFT_CHROME_BIN` on a
host install). Do not assume an x86-only Chrome download works on an ARM64 instance; test the
build on the target architecture. On a host install, point `GRAFT_CHROME_BIN` at the installed
Chrome/Chromium binary.

## 3. Environment and tokens

Copy `scripts/remote-host/remote-host.env.example` as a starting point. The important variables:

| Variable | Purpose |
| --- | --- |
| `GRAFT_DATA_DIR` | Daemon data directory (default `$XDG_DATA_HOME/graft/data`). |
| `GRAFT_PROFILE` | Profile name; its Chrome user-data-dir is persistent and dedicated. |
| `GRAFT_HOST_NAME` | Optional generic owning-host name for live tab references (defaults to the machine hostname). A request bound to another host name fails closed. |
| `GRAFT_REMOTE_SESSION_SECRET` | Secret for short-lived viewer session tokens (>= 16 chars). If unset, Graft creates `<dataDir>/remote-session.key` (0600). |
| `GRAFT_REMOTE_VIEW_SERVER` | `1` starts the loopback preview/POST-exchange server. |
| `GRAFT_REMOTE_VIEW_BASE_URL` | Public base URL used for one-tap links, e.g. `https://graft.example.test`. |
| `GRAFT_HANDOFF_PUBLIC_URL` | Public HTTPS base URL for `graft handoff` live links and the unified auth card (Tailscale Serve or reverse proxy, optional path prefix); `GRAFT_PUBLIC_URL` is the fallback. |
| `GRAFT_LISTEN_TAILNET` | `1` opts the managed daemon into its Tailscale listener; unified hand-off, `/remote-view/requests/<id>` and approvals links then bind and use the machine's 100.64.0.0/10 tailnet address automatically (no manual `ssh -R` forward). Loopback remains the default. |
| `GRAFT_HANDOFF_RECONNECT_GRACE_MS` | Viewer-cookie reconnect grace after a hand-off socket drops (default 60000; also `..._SECONDS`). |
| `GRAFT_REMOTE_VIEW_PORT` | Loopback port for the remote-view server (`0` = random; read `remote-view-connection.json`). |
| `GRAFT_REMOTE_VIEW_PROFILES` | Optional comma-separated browser-profile allowlist for viewer tokens and one-tap request opening (names or client ids); empty keeps all profiles allowed. |
| `GRAFT_PAIR_BIND` | Optional named private address for the zero-config P2P pairing listener (loopback default). `graft remote pair` creates a 15-minute single-use ticket; direct endpoints are preferred and a free cloudflared quick tunnel is the relay fallback, disclosed honestly. |
| `GRAFT_PUBLIC_URL`, `GRAFT_ALLOWED_HOSTS` | Public origin and accepted Host values for viewer and core ingress checks. |
| `GRAFT_TRUSTED_PROXIES` | Comma-separated proxy IPs/CIDRs whose forwarded headers are trusted. |
| `GRAFT_HANDOFF_NOTIFY` | JSON notification config (or put `handoff-notify.json` in the data directory). |
| `GRAFT_CHROME_BIN`, `GRAFT_DISPLAY`, `GRAFT_SCREEN` | Browser and private Xvfb settings. |
| `GRAFT_MIN_FREE_MB` | Disk-health minimum free space (default 512 MiB). |

Never commit the env file, `remote-session.key`, `core-connection.json` or `remotes.json`.
`core-connection.json` contains the local core token; the viewer session secret and push
provider tokens are separate credentials.

## 4. Hand-off push notifications

Notifications are opt-in and fail safe: absent config is a silent no-op, unknown config keys are
rejected, failed sends are logged with credentials redacted, and the daemon keeps working.
Configure one provider (`webhook`, `ntfy` or `pushover`) plus:

- `remoteViewBaseUrl`: public base URL for this host's `/remote-view/requests/<opaque-id>` page.
- `allowedSites`: required non-empty allowlist of site hostnames (for example `["example.com"]`).
  A hand-off on any other site is never notified.
- `quietHours` (optional): `{ "start": "22:00", "end": "07:00", "timezone": "UTC" }`. Delivery is
  deferred until quiet hours end; the request stays queued.
- `linkTtlSeconds` (30..3600, default 600), `timeoutMs` (500..30000, default 5000),
  `maxAttempts` (1..10, default 5), `retryBaseMs` (500..60000, default 5000).

Example (`GRAFT_HANDOFF_NOTIFY` or `<dataDir>/handoff-notify.json`):

```json
{
  "provider": "ntfy",
  "url": "https://ntfy.sh",
  "topic": "graft-handoffs",
  "token": "tk_optional",
  "remoteViewBaseUrl": "https://graft.example.test",
  "allowedSites": ["example.com"],
  "quietHours": { "start": "22:00", "end": "07:00", "timezone": "UTC" },
  "linkTtlSeconds": 600,
  "maxAttempts": 5
}
```

Provider URLs must not contain a user name/password, query string or fragment, and must resolve
to a public address (Graft uses the same SSRF-guarded webhook sender as routine webhooks).
Provider credentials stay in headers (ntfy `Authorization: Bearer`) or the form body (Pushover
token/user), never in a URL.

### Payload, preview and POST exchange

The push payload contains only an opaque request id, generic redacted lock-screen text and a
one-tap link:

```json
{
  "event": "handoff.requested",
  "requestId": "opaque-request-id",
  "title": "Graft needs you",
  "message": "Open Graft to review this request.",
  "link": "https://graft.example.test/remote-view/requests/opaque-request-id",
  "expiresAt": "2026-12-17T12:10:00.000Z"
}
```

It never contains the tab URL, page title, hand-off message, cookies, tokens, provider
credentials or signed session tokens. The link is a path with the opaque request id (no
query-string bearer token). Opening it shows a redacted preview stored in
`remote-view-requests.json` (URL reduced to origin+path, text scrubbed, no form values or
storage). Confirming sends a same-origin `POST` with JSON (`{"action":"open"}` or
`{"action":"dismiss"}`) to `/remote-view/requests/<id>/exchange`; the response carries a
short-lived signed viewer session token in JSON (`Authorization: Bearer` for viewer requests),
never in a URL. Viewer session tokens use the `remote-view` scope and are separate from the core
WebSocket token.

The outbox in `handoff-outbox.json` dedupes by attention entry id, survives restarts, retries
failed deliveries with exponential backoff up to `maxAttempts`, and prunes old records.

### Reverse proxy and ingress security

Put a TLS reverse proxy in front of the loopback ports. The viewer routes and the core WebSocket
enforce separate principals and fail closed:

- `GRAFT_TRUSTED_PROXIES` lists the proxy addresses (IP or CIDR) allowed to send
  `Forwarded`/`X-Forwarded-*` headers. Forwarded headers from any other peer are refused.
- `GRAFT_ALLOWED_HOSTS` and `GRAFT_PUBLIC_URL` define the accepted Host and Origin. Mutating
  viewer requests require `Content-Type: application/json` and an exact matching `Origin`;
  missing or foreign origins are refused.
- Core WebSocket connections still require the random core token and reject any browser
  `Origin`; a viewer session token is not accepted by the core route, and the core token is not
  accepted as a viewer session. Never expose the core port directly to the internet; proxy it
  only with TLS and authentication appropriate to a core principal.
- The remote-view server binds `127.0.0.1` only; it does not expose a debugging port or a public
  listener by itself.

## 5. Tab send

Configure named remotes on the machine that sends tabs with `graft remote add` (stored in
`<dataDir>/remotes.json` with mode 0600; `--token-env ENV` keeps the token out of the file):

```sh
graft remote add laptop wss://graft.example.test/core/v1 --token-env GRAFT_LAPTOP_TOKEN
```

The config stores `{ "remotes": [ { "name": "laptop", "url": "...", "tokenEnv": "..." } ] }`; add
`--token TOKEN` or set `GRAFT_REMOTE_TOKEN` if you are not using an environment variable. The same
named remote also works with `--host laptop` on other commands.

### Agent-led setup: authorize hosts and exact profiles

Once the owner authorizes a remote, pin the exact browser profiles that hold the usable sessions:

```sh
graft remote add laptop wss://graft.example.test/core/v1 --token-env GRAFT_LAPTOP_TOKEN \
  --profiles work,personal --profile work
graft remote authorize laptop --profiles work,personal --profile work
graft remote doctor laptop --profile work
graft repl "return await browser.activeTab()" --host laptop --browser work@laptop
graft mcp --remote laptop --browser work
```

The config stores `profiles` (authorized names or client ids) and an optional default `profile`.
Routing applies to CLI (`--host` / `--browser <profile>@<remote>`), SDK `connect({ host, browser })`
and MCP (`--remote` / `--host` plus `--browser`). Once profiles are authorized, an unauthorized
profile fails with `REMOTE_PROFILE_DENIED`, a multi-profile remote without a default and no
`--browser` fails with `REMOTE_PROFILE_REQUIRED`, and an offline pinned profile fails closed
(`BROWSER_OFFLINE` / doctor browser check) instead of silently using another account or profile.
`graft remote doctor <name>` reports the authorized profiles and pinned profile and never prints
tokens. Tailscale is reachability only; it is never profile consent.

From the local machine, preview the sanitized payload without connecting:

```sh
graft tab send --to laptop --preview
```

### Forgetting a pairing vs revoking it server-side

`graft remote remove <name>` forgets the local pairing only; it never contacts the remote daemon.
`graft remote revoke <name>` asks the remote daemon to revoke the device credential server-side
first (`core.remote.revoke`): the daemon terminates its in-flight remote connections, refuses the
old full and read tokens on reconnect, persists the revocation so a restart keeps refusing them,
and only then does the CLI remove the local pairing. If the remote daemon is unreachable or
refuses, the pairing is kept and marked with a pending revocation (`graft remote list` shows
`revocation=pending`); rerun `graft remote revoke <name>` once it is reachable. Re-pair with a new
device token on the daemon after revoking.

Send the active tab (default), a specific tab id, or every tab in a group:

```sh
graft tab send --to laptop
graft tab send --to laptop --tab 42
graft tab send --to laptop --group "Research"
graft tab send --to laptop --group 3 --json
graft tab send --to laptop --request-id <uuid> --json
graft tab send --to laptop --outcome-checked
graft tab send --to laptop --browser work --json
```

Before anything leaves the machine, URLs are reduced to http(s), stripped of user name/password,
fragments, auth params and signed-URL query params. Only the active tab or selected group is
read; forms, browser storage, permissions and auto-run scripts are never read or sent. Public
abilities and site notes for those domains are passed through an allowlist sanitizer: secret-named
or forbidden keys (forms, storage, permissions, scripts, code, cookies, tokens, sessions,
keychain, credentials) are dropped and credential-looking text is redacted. The remote daemon
re-validates the strict schema, refuses secret/forbidden fields and unsanitized URLs, opens the
tabs in its Chrome, and saves the ability/note bundle under `remote-inbox/`. The local source tab
stays open; success is reported only after the remote receipt arrives. The resolved destination
profile is carried explicitly (`--browser`, or the remote's pinned default; a multi-profile
remote without a default fails with `REMOTE_PROFILE_REQUIRED` and an unauthorized profile fails
with `REMOTE_PROFILE_DENIED` before connecting). The receiving daemon also enforces its own
server-side profile allowlist (`GRAFT_REMOTE_PROFILES` or `--remote-profiles` on the remote
daemon) across `core.browser.run`, `core.tool.call`, `core.chat.pin`, `core.handoff` and
`core.tab.receive`, pins the named profile before opening tabs, and refuses a request id replayed
against a different destination profile (`REQUEST_ID_CONFLICT`). A sanitized send carries
only context: it never copies cookies, forms, storage, permissions or auto-run scripts. An
uncertain remote outcome is recorded as `outcome-unknown`; inspect the remote browser or ask the
human before retrying. Reuse `--request-id` for an idempotent receipt replay, or pass
`--outcome-checked` after confirming the postcondition. `--json` success and failure output
include an explicit `receipt` (`status: verified | failed | outcome_unknown`) — see
`docs/execution-receipts.md` for the formal receipt coverage matrix across CLI, SDK, MCP and
watchers.

## 6. One cross-device request lifecycle

Every login, captcha, approval or plain hand-off is ONE typed request (`HumanRequest` in
`@graft/protocol`) with ONE stable id emitted by `graft attention`, `graft approvals watch` NDJSON,
the MCP `graft/handoff.requested` event, push notifications and `/remote-view/requests/<id>`.
The preview GET stays redacted; confirming `open` is one-shot and bridges directly to an
interactive `rv1` viewer session for that exact tab and browser profile (setting the HttpOnly
session cookie and returning `viewerUrl: "/remote-view"`). A signed `v1` preview token is also
accepted by the interactive `/api/session` for the same opened request, so both token schemes work.

Taking over pauses only the affected tab (other tabs in the profile stay runnable), drains the
agent, and keeps a durable human lease. On Hand Back the target, profile, expected URL/origin and
page state are rechecked; a wrong profile, offline tab, changed page, dismissed/expired request or
denied profile fails closed and keeps the agent paused. Screen streaming is only how `/remote-view`
renders the tab, not a separate workflow. `graft approvals handback <id>` returns the request's
live tab link without resolving it.

Requests and hand-backs carry live tab/group references on the owning host: `host`, profile,
`tabId`, `groupId`/`groupTitle` and the expected page state. Another host refuses to drive them
(`HOST_MISMATCH`), an unauthorized profile is denied, and an offline browser or missing tab
fails closed (`BROWSER_OFFLINE`); the tab is never reconstructed on the other machine. The owning
host name comes from `GRAFT_HOST_NAME` or the machine hostname (no fixed host list).

## 7. Destination readiness and sign-in carryover

Before moving a task to another host, check truthful destination readiness for an explicit site
and account scope:

```sh
graft remote readiness laptop --site app.example.test --account owner@example.test --profile work
graft remote doctor laptop --site app.example.test --account owner@example.test --profile work --json
```

`graft remote readiness` (and `graft remote doctor` with both `--site` and `--account`) reports
one of `READY_REMOTE_PROFILE`, `READY_DELEGATED_AUTH`, `NEEDS_ONE_TIME_REMOTE_SIGNIN`,
`BLOCKED_OFFLINE_HOST` or `UNSUPPORTED_CARRYOVER`, plus the actionable next step. MCP
`--tools all` exposes the same check as `graft_remote_readiness` (`{remote, site, account,
profile?}`). It reuses the authorized host/profile routing above and fails closed on an
unauthorized, ambiguous or offline profile without switching profiles; output is redacted.

**Scoped, explicitly approved carryover (Layer 1) + live hand-off fallback (Layer 2).** When a
remote host hits a sign-in gate for a site/account and the owner approves that HumanRequest, the
owner can run `graft remote carryover <name> --request <id> --site <site> --account <account>
[--profile <localProfile>]` (or MCP `graft_remote_carryover`); `--profile` is optional when
exactly one local Chrome profile is connected and required with 0 or 2+ connected profiles.
Under the default `ask` policy the first run registers a 15-minute scoped proposal on the
destination and fails closed with `CARRYOVER_APPROVAL_REQUIRED`, whose error includes the exact
clickable `/approvals` link; the owner clicks Approve carryover on that request in the
`/approvals` page, and retrying the same command claims a server-signed single-use grant bound to
the exact source/destination hosts and profiles, origins, account, request id and expiry. The
local daemon exports only that site's cookies and DOMStorage (plus its auth subdomains; never a
full profile dump), seals them in an ephemeral X25519 + AES-256-GCM envelope whose AAD binds
host/profile/site/account/requestId/operation, and the remote daemon imports via CDP, reloads and
truthfully observes the expected account. Caller-supplied approval booleans are ignored; excluded
sites, protected categories and `unsupported`/`delegated-auth` declarations fail closed. If the site is DBSC-bound, rejects the
carried cookies or asks for 2FA, Graft automatically opens a live hand-off view and the
redacted structured receipt states `outcome: "fallback"` with the reason and link; it never
claims success without an observed account match. No cookie/storage value is written to disk,
logged or returned to an agent. `graft remote exclude <site>` / `unexclude` / `exclusions`
manage the explicit sensitive-site exclusion list (banks, Google, etc.) in the same 0600 policy
file. Readiness framing remains `groundwork-fallback` for the broader browser-wide continuity
goal.

The owner declares exact site/account carryover modes in `<dataDir>/remote-carryover.json` (mode
0600; symlinks, loose permissions, duplicates and unknown fields are refused). Without a matching
declaration Graft fails safe to `NEEDS_ONE_TIME_REMOTE_SIGNIN`:

```json
{
  "version": 1,
  "scopes": [
    { "site": "app.example.test", "account": "owner@example.test", "mode": "delegated-auth" }
  ]
}
```

Modes: `remote-profile` (one-time persistent sign-in on the destination profile),
`delegated-auth` (official OAuth/device flow/API token authorized on the destination),
`web-session` (cookie-bound site needing one manual destination sign-in or explicit approved
scoped carryover) and `unsupported` (device-bound or otherwise not safely carried). Optional
`excludedSites: ["google.com", ...]` at the root fails closed for that site and its subdomains.
Scoped carryover never reads or writes a full profile; without explicit approval the next step
remains the one unified sign-in card from `browser.handoff({kind: "auth", site, account})`
(use the active paired session or sign in manually) followed by the durable continuation
journal/receipt request id, so a resumed write is never duplicated. Live hand-off links can be
served over HTTPS with `--public-url`/`GRAFT_HANDOFF_PUBLIC_URL` (path prefix preserved) and keep
a configurable viewer-cookie reconnect grace window so refresh/prefetch/WebSocket blips do not
end the session; Hand Back, TTL expiry and stop still end it promptly, and spent links show a
clean HTML status page. See `docs/remote-signin-carryover.md` for the public research
assessment and the controlled loopback verification.

## 8. Health and troubleshooting

- `graft doctor --json` reports whether the daemon, extension and browser pieces are healthy;
  the Docker health check and host watchdog run it.
- `graft remote doctor <name> [--profile <name|clientId>] [--json]` checks one named remote from
  the controller machine: identity/token source (redacted), route security and reachability,
  authorized/pinned/connected browser profile, extension/engine health, local storage/config
  permissions, and warm input round-trip latency (p50/p95, target 350 ms). With `--site` and
  `--account` it also adds the destination readiness check. It never prints tokens and exits
  non-zero if any check fails, including an unauthorized profile or an offline pinned profile (it
  refuses to fall back to another profile).
- `tab send` writes an owner-only append-only task journal (`remote-task-journal.jsonl`) with
  `intent`, `result`, `outcome-unknown` and `reconciled` phases (no tokens, URLs or titles) plus
  a separate durable per-operation state index (`remote-task-index.json`) keyed by request id:
  `prepared -> dispatched -> confirmed | failed_before_dispatch | outcome_unknown | reconciled`.
  The index is the replay gate, so an unrelated later success never unblocks an unresolved
  operation and the old last-200-lines read limit cannot hide an uncertain write. Persistence is
  fail-closed: if the index/history cannot be read or written, or the index is corrupt, the
  command refuses to dispatch (`JOURNAL_UNAVAILABLE` / `REMOTE_TASK_INDEX_CORRUPT`). Entries
  reuse the checked browser-action receipt schema (`effect`, `outcome`, `verification`,
  `documentEpoch`, `next`; page-text deltas are dropped) plus the last verified step and any
  uncertain outcome (`inspect_postcondition` or `ask_human`). After `outcome-unknown`, `prepared`
  or `dispatched`, a new request id is refused until the postcondition is inspected
  (`--outcome-checked`, which reconciles the prior unresolved operations) or the same request id
  is replayed idempotently (`--request-id <uuid>`). The remote daemon keeps a durable per-request
  receipt under `remote-inbox/<request-id>.receipt.json` with the same action receipt, last
  verified step, uncertain outcome and destination profile; replaying the same request id returns
  the stored receipt instead of opening duplicate tabs, and a pending/corrupt receipt returns
  `OUTCOME_UNKNOWN` rather than retrying blindly. See `docs/remote-continuation.md` and
  `docs/execution-receipts.md`.
- See `docs/remote-browser-threat-model.md` for the frozen security contract and the independent
  fault suite (`pnpm build && node scripts/fault-suite/remote-fault-suite.mjs`).
- Logs from the host script and daemon supervisor go to stderr (systemd journal or
  `docker compose logs`). Notification errors are scrubbed; tokens and provider secrets are
  never logged.
- Check `remote-view-connection.json` for the loopback port, `core-connection.json` for the core
  endpoint/token, and free space with `df -Pk "$GRAFT_DATA_DIR"`.
- If the lock error says another host holds `remote-host.lock`, stop that process first; the
  script removes stale locks only when the recorded pid is gone.
