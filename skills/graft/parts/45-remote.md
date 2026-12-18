## Remote hosts, profiles and one human request

A remote daemon is reached with `--host <name>`; the owner authorizes exact profiles with
`graft remote add <name> <url> --profile <name>` / `--profiles a,b` or `graft remote authorize`.
Check setup with `graft remote doctor <name> [--profile <p>]`; route each step to the exact
authorized host+profile (`--browser <p>@<remote>`, `graft mcp --remote <name> --browser <p>`,
SDK `connect({host, browser})`). Offline, unauthorized or mismatched profiles fail closed (`REMOTE_PROFILE_DENIED`/`REMOTE_PROFILE_REQUIRED`/`BROWSER_OFFLINE`); never fall back to another profile. Tailscale is reachability only, not profile consent.

A login, check or go-ahead is ONE typed request with ONE stable id across `graft attention`,
`graft approvals watch` NDJSON, MCP `graft/handoff.requested`, and `/remote-view/requests/<id>`.
Open the one-tap link to preview, then confirm to take over that exact live tab in `/remote-view`
(pause affects only that tab). Verify the expected page/account state and Hand Back to resume;
wrong profile, offline tab, changed page or denied profile refuses instead of guessing.

(groundwork+fallback) Readiness (site/account): `graft remote readiness <name> --site <site> --account <account>`: READY_REMOTE_PROFILE, READY_DELEGATED_AUTH, NEEDS_ONE_TIME_REMOTE_SIGNIN, BLOCKED_OFFLINE_HOST or UNSUPPORTED_CARRYOVER. Never copy cookies/tokens/storage: cookie-bound sites need one manual sign-in via exact-tab /remote-view handoff, then the same continuation id.

- **Remote MCP:** `graft mcp --http --tunnel` prints an ephemeral URL; `--funnel` a permanent tailnet URL (`--teardown` removes it); both need a bearer token.
- OAuth-capable MCP clients use OAuth 2.0 + PKCE (discovery, consent at `/oauth/authorize`); `--public-url` accepts a subpath.
