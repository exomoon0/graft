## Remote hosts, profiles and one human request

Reach a remote daemon with `--host <name>`; authorize profiles with `graft remote add <name> <url> --profile <name>` / `--profiles a,b` or `graft remote authorize`. Check with `graft remote doctor <name>`; route each step to that host+profile (`--browser <p>@<remote>`, `graft mcp --remote <name> --browser <p>`). Offline, unauthorized or mismatched profiles fail closed (`REMOTE_PROFILE_DENIED`/`REMOTE_PROFILE_REQUIRED`/`BROWSER_OFFLINE`); never switch profiles. Tailscale is reachability only, not consent.

A login, check or go-ahead is ONE request/id across `graft attention`, `graft approvals watch`, MCP `graft/handoff.requested` and `/remote-view/requests/<id>`; preview, take over that tab in `/remote-view`, verify and Hand Back. Wrong profile or changed tab refuses.

Pairing: `graft remote pair` prints a 15-min single-use `graft-pair:` ticket; `graft remote join <ticket> --name <remote>` adds encrypted direct/relay `pair://` remote, so `browser.handoff({kind:"auth", site, account})` offers the paired active session; no continuous sync.

Readiness: `graft remote readiness <name> --site <site> --account <account>` gives READY_REMOTE_PROFILE, READY_DELEGATED_AUTH, NEEDS_ONE_TIME_REMOTE_SIGNIN, BLOCKED_OFFLINE_HOST or UNSUPPORTED_CARRYOVER. Carryover: `graft remote carryover <name> --request <id> --site <site> --account <account>` (`--profile` optional with 1 local profile; MCP `graft_remote_carryover`): scoped cookies+DOMStorage in ephemeral AES-256-GCM, verified, live-handoff fallback on DBSC/2FA; exclusions fail closed; no full-profile dump or printed values.

- **Remote MCP:** `graft mcp --http --tunnel` prints an ephemeral URL, `--funnel` a tailnet URL (`--teardown` removes it); both need a bearer token. OAuth 2.0 + PKCE; `--public-url` accepts a subpath.
