# Remote MCP: connect ChatGPT, Claude.ai Web, or any HTTPS MCP client

`graft mcp --http` serves Graft's MCP server over Streamable HTTP at one `/mcp` endpoint.
Remote clients (ChatGPT connectors, Claude.ai custom connectors, hosted agents, another
machine) need an HTTPS URL they can reach from the internet. Graft keeps the server on
`127.0.0.1` and exposes it through one of three paths. All three keep the same bearer-token
auth and the same `/mcp` endpoint.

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
- Disable proxy buffering and allow long-lived responses so the `GET /mcp` event stream
  works (Caddy does this by default; the Nginx example sets `proxy_buffering off`).
- Browser-based MCP clients send an `Origin`; allowlist it with
  `--allowed-origin https://client.example` (or `GRAFT_MCP_ALLOWED_ORIGINS`). Server-side
  connectors such as ChatGPT and Claude send no `Origin` and need nothing extra.
- Keep `GRAFT_MCP_HTTP_TOKEN` or a per-client token configured; Graft refuses a non-loopback
  bind or a non-loopback allowed host without a token.

## Client setup: ChatGPT, Claude.ai Web, any remote MCP client

Create a custom MCP connector in the client and enter:

- **URL:** the printed `https://.../mcp` URL
- **Header:** `Authorization: Bearer <token>` (the token printed by Graft, or one from
  `graft mcp token create --name <client>`)

The same URL and header work for any client that speaks MCP Streamable HTTP and supports a
custom header. The default surface (`--tools code`) exposes `browser_code` and
`catalog_search`; add `--tools memory` for a read-only surface that only looks up tabs,
history and bookmarks.

Clients that only offer an OAuth "Sign in" flow without custom headers cannot connect yet.
Graft currently authenticates with static bearer tokens and does not advertise OAuth
discovery metadata; OAuth 2.0/PKCE can be added later on top of the same `/mcp` endpoint
while keeping bearer auth fail-closed.

## Tokens, revoke, disconnect and security

- **Fail-closed auth:** every request needs `Authorization: Bearer <token>` (or the
  `x-graft-token` header). Missing, wrong or revoked tokens get HTTP `401` with
  `WWW-Authenticate: Bearer realm="graft-mcp"`. Token comparison is constant-time.
- **Token storage:** `graft mcp token create --name <client>` prints a token once; Graft
  stores only its SHA-256 hash in a `0600` file in its data directory. The token itself is
  never logged.
- **Auto-generated exposure tokens:** if `GRAFT_MCP_HTTP_TOKEN` is not set, `--tunnel`
  creates/replaces a client token named `mcp-tunnel` and `--funnel` creates/replaces
  `mcp-funnel`, printing the raw value once. Revoke with
  `graft mcp token revoke --name mcp-tunnel` or `--name mcp-funnel`. To keep one stable
  token across restarts, set `GRAFT_MCP_HTTP_TOKEN` before starting Graft.
- **Revoke:** `graft mcp token list` shows client names; `graft mcp token revoke --name
  <client>` takes effect immediately, even while the server is running. Rotate by creating a
  new token and revoking the old one.
- **Disconnect:** remove the connector in the client, revoke its token, and stop Graft
  (Ctrl-C). For `--tunnel`, stopping Graft also stops `cloudflared`; for `--funnel`, either
  start with `--teardown` or run `tailscale funnel reset`; for path C, remove the proxy or
  tunnel route.
- **Security:** treat the token like a password. Anyone holding it can drive your signed-in
  Chrome (`browser_code` runs JavaScript in your real tabs). Use `--tools memory` when a
  client only needs read-only lookups. Never expose Graft without a token, never put the token
  in the URL, and keep `cloudflared`, Tailscale and your reverse proxy updated.

## Quick checks

```sh
# 401 without the header; 200 with it, plus an Mcp-Session-Id response header:
curl -i https://mcp.example.com/mcp -H "Authorization: Bearer $GRAFT_MCP_HTTP_TOKEN" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

- `401` — token missing, wrong or revoked.
- `403` — Host or Origin refused; add `--allowed-host <public-hostname>` and/or
  `--allowed-origin <client-origin>`.
- `404` on later requests — the MCP session expired or Graft restarted; reconnect so the
  client initializes again.
- `cloudflared` missing or `tailscale` errors — follow the install/enable instructions in
  the error message; `graft doctor` checks the local setup.
