## Remote hosts, profiles and one human request

Reach a remote daemon with `--host <name>`; authorize profiles with `graft remote add <name> <url> --profile <name>` / `--profiles a,b` or `graft remote authorize`. Check with `graft remote doctor <name>`; route each step to that host+profile (`--browser <p>@<remote>`, `graft mcp --remote <name> --browser <p>`). Offline, unauthorized or mismatched profiles fail closed (`REMOTE_PROFILE_DENIED`/`REMOTE_PROFILE_REQUIRED`/`BROWSER_OFFLINE`); never switch profiles. Tailscale is reachability only, not consent.

A login, check or go-ahead is ONE request/id across `graft attention`, `graft approvals watch`, MCP `graft/handoff.requested` and `/remote-view/requests/<id>`; preview, take over that tab in `/remote-view`, verify and Hand Back. Wrong profile or changed tab refuses.

Pairing: `graft remote pair` prints a 15-min single-use `graft-pair:` ticket; `graft remote join <ticket> --name <remote>` adds encrypted direct/relay `pair://` remote, so `browser.handoff({kind:"auth", site, account})` offers the paired active session; no continuous sync.

Carryover vs handoff: signed-in local paired Chrome -> scoped `carryover`; fresh login/2FA/DBSC/CAPTCHA -> `handoff`; datacenter anti-bot loop in `handoff` -> sign in locally + `carryover`. Never copy cookies directly or run carryover without human approval on the card.

Readiness: `graft remote readiness <name> --site <site> --account <account>`. Carryover: `graft remote carryover <name> --request <id> --site <site> --account <account>` (MCP `graft_remote_carryover`; ephemeral AES-256-GCM, verified, live-handoff fallback on DBSC/2FA; no printed values).

- **Remote MCP:** `graft mcp --http --tunnel` prints an ephemeral URL, `--funnel` a tailnet URL (`--teardown` removes it); both need a bearer token. OAuth 2.0 + PKCE; `--public-url` accepts a subpath.
