## Remote hosts, profiles and one human request

Reach a remote daemon with `--host <name>`; authorize exact profiles with
`graft remote add <name> <url> --profile <name>` / `--profiles a,b` or `graft remote authorize`.
Check with `graft remote doctor <name> [--profile <p>]`; route each step to that host+profile
(`--browser <p>@<remote>`, `graft mcp --remote <name> --browser <p>`, SDK
`connect({host, browser})`). Offline, unauthorized or mismatched profiles fail closed (`REMOTE_PROFILE_DENIED`/`REMOTE_PROFILE_REQUIRED`/`BROWSER_OFFLINE`); never switch profiles. Tailscale is reachability only, not consent.

A login, check or go-ahead is ONE request with ONE id across `graft attention`,
`graft approvals watch` NDJSON, MCP `graft/handoff.requested`, and `/remote-view/requests/<id>`.
Preview then confirm to take over that tab in `/remote-view` (pause affects only it); verify
page/account and Hand Back. Wrong profile, offline/changed tab or denied profile refuses.

Readiness (site/account): `graft remote readiness <name> --site <site> --account <account>`: READY_REMOTE_PROFILE, READY_DELEGATED_AUTH, NEEDS_ONE_TIME_REMOTE_SIGNIN, BLOCKED_OFFLINE_HOST or UNSUPPORTED_CARRYOVER. Explicit scoped carryover: `graft remote carryover <name> --request <id> --site <site> --account <account> --profile <local> --approve` (MCP `graft_remote_carryover`): scoped cookies+DOMStorage in an ephemeral AES-256-GCM envelope, observed verification, live-handoff fallback on DBSC/rejection/2FA; `graft remote exclude|unexclude|exclusions` fail closed. No full-profile dump/printed values.

- **Remote MCP:** `graft mcp --http --tunnel` prints an ephemeral URL; `--funnel` a permanent tailnet URL (`--teardown` removes it); both need a bearer token.
- OAuth-capable MCP clients use OAuth 2.0 + PKCE (discovery, consent at `/oauth/authorize`); `--public-url` accepts a subpath.
