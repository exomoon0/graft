# Remote MCP: connect ChatGPT, Claude.ai Web, or any HTTPS MCP client

`graft mcp --http` serves Graft's MCP server over Streamable HTTP at one `/mcp` endpoint. Add `--site <domain>` to expose only that mapped site's operations and abilities (a focused single-site integration server) through every path below.
Remote clients (ChatGPT connectors, Claude.ai custom connectors, hosted agents, another
machine) need an HTTPS URL they can reach from the internet. Graft keeps the server on
`127.0.0.1` and exposes it through one of three paths. All three keep the same `/mcp` endpoint
and accept either a static Bearer token or native OAuth 2.0 + PKCE sign-in (discovery, dynamic
client registration, local consent, rotating refresh tokens).

Pick the path that fits:

| Path | Command | URL | Setup |
|---|---|---|---|
| Quick tunnel | `graft mcp --http --tunnel` | random `https://<name>.trycloudflare.com/mcp` | none (temporary) |
| Tailscale Funnel | `graft mcp --http --funnel` | permanent `https://<node>.<tailnet>.ts.net/mcp` | Tailscale installed and logged in |
| Own domain | reverse proxy + `graft mcp --http --allowed-host mcp.example.com` | permanent `https://mcp.example.com/mcp` | domain, TLS and proxy/tunnel |

## A. One command, zero setup: `--tunnel`

```sh
graft mcp --http --tunnel
```

This starts the Streamable HTTP server on loopback and a Cloudflare quick tunnel
(`cloudflared tunnel --url ...`) pointed at it. It waits for the new tunnel hostname's DNS
to resolve (bounded timeout) before printing the copy-ready URL and token:

```text
Public MCP URL: https://random-words-1234.trycloudflare.com/mcp
Authorization: Bearer graft_mcp_...
```

- No Cloudflare account, domain, Tailscale or firewall port is needed.
- If `cloudflared` is not on `PATH`, Graft downloads the official release binary for this
  platform/arch into Graft's data directory and verifies its published SHA-256 before using
  it. If that fails, the error includes install instructions (for example
  `brew install cloudflared` on macOS or `winget install --id Cloudflare.cloudflared` on
  Windows).
- The URL is temporary: it changes every run. Pressing Ctrl-C (SIGINT/SIGTERM) or any normal
  exit stops Graft and tears down the `cloudflared` child process.
- The token is printed on purpose for copying into the client; it is never embedded in the
  URL and is redacted from child output and logs.

## B. One command, permanent URL: `--funnel`

Prerequisites: Tailscale is installed and logged in on this machine (`tailscale up`), and
Funnel plus HTTPS certificates are enabled for the tailnet. A tailnet admin may need to
approve Funnel in the Tailscale admin console.

```sh
graft mcp --http --funnel
```

Graft checks `tailscale` on `PATH`, reads `tailscale status --json` to verify the machine is
logged in, online and has a MagicDNS name, then runs `tailscale funnel --bg <port>` for the
MCP server's loopback port. It prints:

```text
Public MCP URL: https://<node>.<tailnet>.ts.net/mcp
Authorization: Bearer graft_mcp_...
```

- If Funnel is disabled for the tailnet, Graft prints the Tailscale enable link and
  instructions to open it in a browser (and have an admin approve it), then exits cleanly.
- Not installed, not logged in (`NeedsLogin`), stopped, offline, or missing MagicDNS each
  produce a clear error with the next command to run.
- Funnel is configured in `tailscaled`, so the mapping is persistent by default: it keeps
  forwarding the URL after Graft exits. Stop Graft with Ctrl-C to stop serving MCP, or run
  `tailscale funnel reset` to remove the mapping.
- Use `graft mcp --http --funnel --teardown` to remove the Funnel mapping automatically when
  Graft exits (it runs `tailscale funnel reset` on shutdown).
- Use `--port <n>` if you want a different loopback port; Funnel is configured for that port.

## C. Permanent custom domain: Cloudflare Tunnel, Caddy or Nginx

Keep Graft on loopback and tell it to accept the public hostname's `Host` header:

```sh
GRAFT_MCP_HTTP_TOKEN='<long random secret>' graft mcp --http --port 4790 --allowed-host mcp.example.com
```

Then terminate HTTPS and forward to `http://127.0.0.1:4790`, preserving the original `Host`
and `Authorization` headers.

**Cloudflare named tunnel** (`cloudflared` config.yml):

```yaml
tunnel: <TUNNEL_ID>
credentials-file: /path/to/<TUNNEL_ID>.json
ingress:
  - hostname: mcp.example.com
    service: http://127.0.0.1:4790
  - service: http_status:404
```

```sh
cloudflared tunnel route dns <tunnel-name> mcp.example.com
cloudflared tunnel run <tunnel-name>
```

**Caddy** (`Caddyfile`):

```caddyfile
mcp.example.com {
  reverse_proxy 127.0.0.1:4790
}
```

**Nginx**:

```nginx
server {
  listen 443 ssl;
  server_name mcp.example.com;
  # ssl_certificate / ssl_certificate_key ...

  location /mcp {
    proxy_pass http://127.0.0.1:4790;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
    proxy_buffering off;
    proxy_read_timeout 1h;
  }
}
```

Notes for path C:

- `--allowed-host mcp.example.com` is required: Graft's Host check is a DNS-rebinding guard.
  Pass a comma-separated list or set `GRAFT_MCP_ALLOWED_HOSTS` for more hostnames.
- For OAuth behind a proxy that rewrites `Host`, or to pin the advertised origin, add
  `--public-url https://mcp.example.com` (or `GRAFT_MCP_PUBLIC_URL`). It must be a bare
  `http(s)` origin (no path/query); its hostname is added to the allowed hosts, and it is used
  in discovery metadata and `401` `WWW-Authenticate` `resource_metadata` URLs. Without it,
  Graft derives the public origin from the allowed `Host` header; proxy headers
  (`X-Forwarded-Host`, `X-Forwarded-Proto`) are trusted only from a loopback proxy and
  non-loopback origins always stay `https`. Arbitrary `Host` or `Origin` values get `403`.
- Disable proxy buffering and allow long-lived responses so the `GET /mcp` event stream
  works (Caddy does this by default; the Nginx example sets `proxy_buffering off`).
- Browser-based MCP clients send an `Origin`; allowlist it with
  `--allowed-origin https://client.example` (or `GRAFT_MCP_ALLOWED_ORIGINS`). Server-side
  connectors such as ChatGPT and Claude send no `Origin` and need nothing extra.
- Keep `GRAFT_MCP_HTTP_TOKEN` or a per-client token configured; Graft refuses a non-loopback
  bind or a non-loopback allowed host without a token.

## Client setup: ChatGPT, Claude.ai Web, any remote MCP client

Create a custom MCP connector in the client and enter the **URL:** the printed
`https://.../mcp` URL. Then pick either auth mode:

### Option 1: Native OAuth 2.0 + PKCE (recommended for OAuth-capable clients)

For ChatGPT connectors, Claude.ai Web custom connectors, and any remote MCP client that
supports OAuth sign-in, enter only the URL and choose the client's OAuth / "Sign in" flow.
Graft advertises standard MCP OAuth discovery and endpoints on the same public origin:

- `GET /.well-known/oauth-protected-resource` (and `/mcp` suffix) — resource metadata
  (`resource`, `authorization_servers`, `scopes_supported`, `bearer_methods_supported`)
- `GET /.well-known/oauth-authorization-server` — issuer and endpoint metadata
  (`authorization_endpoint`, `token_endpoint`, `registration_endpoint`,
  `revocation_endpoint`, PKCE `S256`, grant types, client auth methods)
- `POST /oauth/register` — dynamic client registration (RFC 7591), returning a `client_id`
  (plus a one-time `client_secret` for `client_secret_post`/`client_secret_basic` clients;
  public `none` clients use PKCE only)
- `GET /oauth/authorize` — local consent page in your browser showing the client name,
  requested scope (`mcp`), resource and redirect URI, with Approve / Deny buttons
- `POST /oauth/token` — authorization-code exchange with PKCE `S256` required, and
  rotating `refresh_token` grants
- `POST /oauth/revoke` — RFC 7009 token revocation
- `POST /oauth/disconnect` — revoke the whole OAuth grant with the access/refresh token

The client fetches the metadata from the URL you entered, registers itself, opens
`/oauth/authorize` in a browser, and waits for Graft's consent page. Approve only if you
started that connection and trust the client; the default surface lets it run code in your
signed-in Chrome. After approval the client receives a short-lived access token and a
refresh token (only hashes are stored). Native OAuth works behind `--tunnel`, `--funnel`,
and a custom domain/reverse proxy; set `--public-url` when a proxy rewrites `Host` or when
you want a pinned issuer. `redirect_uri` must exactly match a URI registered by that client,
authorization codes are single-use and short-lived, and every OAuth token is scoped to `mcp`.

### Option 2: Static Bearer token (fallback)

If the client supports a custom header, keep using a bearer token instead:

- **URL:** the printed `https://.../mcp` URL
- **Header:** `Authorization: Bearer <token>` (the token printed by Graft, or one from
  `graft mcp token create --name <client>`)

Both modes work at the same time on the same server. The default surface (`--tools code`)
exposes `browser_code` and `catalog_search`; add `--tools data` (alias `memory`) for a read-only surface
that only looks up tabs, history and bookmarks.

## Tokens, revoke, disconnect and security

- **Fail-closed auth:** every `/mcp` request needs `Authorization: Bearer <token>` — a static
  Bearer token (or `x-graft-token`) or an OAuth access token. Missing, wrong, expired or
  revoked tokens get HTTP `401` with
  `WWW-Authenticate: Bearer realm="graft-mcp", resource_metadata="<public-origin>/.well-known/oauth-protected-resource"`.
  Token comparisons are constant-time. Arbitrary `Host` or `Origin` values get `403`.
- **Token storage:** `graft mcp token create --name <client>` prints a static token once;
  Graft stores only its SHA-256 hash in a `0600` file in its data directory. OAuth clients
  and grants live in a separate `0600` `mcp-oauth.json` that stores only hashes of client
  secrets, authorization-derived access tokens and refresh tokens. Raw tokens, codes, client
  secrets and PKCE verifiers are never logged; OAuth protocol `code`/`state` appear only in
  the standard redirect URL.
- **OAuth security:** `/oauth/authorize` requires PKCE `S256` and renders a local consent
  page protected by a single-use CSRF token; Deny redirects with `access_denied` and keeps
  `state`. Registered `redirect_uri` values must match exactly (https, loopback http or
  native app schemes; no fragments; dangerous schemes refused). Authorization codes are
  single-use and expire quickly; access tokens expire (1 hour); refresh tokens rotate (30
  days) and replaying an old refresh token revokes the whole grant. Public clients use
  `none` auth with PKCE; confidential clients use `client_secret_post` or
  `client_secret_basic`. Consent expires if left open.
- **Auto-generated exposure tokens:** if `GRAFT_MCP_HTTP_TOKEN` is not set, `--tunnel`
  creates/replaces a client token named `mcp-tunnel` and `--funnel` creates/replaces
  `mcp-funnel`, printing the raw value once. Revoke with
  `graft mcp token revoke --name mcp-tunnel` or `--name mcp-funnel`. To keep one stable
  token across restarts, set `GRAFT_MCP_HTTP_TOKEN` before starting Graft.
- **Revoke:** `graft mcp token list` shows static client names; `graft mcp token revoke
  --name <client>` takes effect immediately, even while the server is running. For OAuth,
  `POST /oauth/revoke` with `token` and `client_id` (plus `client_secret` or HTTP Basic for
  confidential clients) revokes an access token, or revokes the whole grant when given a
  refresh token. Rotate static tokens by creating a new token and revoking the old one.
- **Disconnect:** for OAuth, `POST /oauth/disconnect` with
  `Authorization: Bearer <OAuth access or refresh token>` revokes the whole grant (`204`);
  removing the connector in the client also discards its local tokens. For static tokens,
  revoke the token as above. Then stop Graft (Ctrl-C). For `--tunnel`, stopping Graft also
  stops `cloudflared`; for `--funnel`, either start with `--teardown` or run
  `tailscale funnel reset`; for path C, remove the proxy or tunnel route.
- **Security:** treat every token like a password. Anyone holding one can drive your signed-in
  Chrome (`browser_code` runs JavaScript in your real tabs). Approve OAuth consent only for
  clients you started. Use `--tools data` (alias `memory`) when a client only needs read-only lookups. Never
  expose Graft without a token, never put a token in the URL, use `--public-url`/`--allowed-host`
  behind a reverse proxy, and keep `cloudflared`, Tailscale and your reverse proxy updated.

## Quick checks

```sh
# OAuth discovery metadata:
curl -i https://mcp.example.com/.well-known/oauth-protected-resource
curl -i https://mcp.example.com/.well-known/oauth-authorization-server

# 401 without the header; 200 with a static Bearer token, plus an Mcp-Session-Id header:
curl -i https://mcp.example.com/mcp -H "Authorization: Bearer $GRAFT_MCP_HTTP_TOKEN" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

- `401` — token missing, wrong, expired or revoked; check the
  `WWW-Authenticate: Bearer realm="graft-mcp", resource_metadata="..."` header for discovery.
- `403` — Host or Origin refused; add `--allowed-host <public-hostname>`, `--public-url`,
  and/or `--allowed-origin <client-origin>`.
- `404` on later requests — the MCP session expired or Graft restarted; reconnect so the
  client initializes again.
- `cloudflared` missing or `tailscale` errors — follow the install/enable instructions in
  the error message; `graft doctor` checks the local setup.
