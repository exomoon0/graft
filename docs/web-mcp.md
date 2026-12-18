# Graft over the web (MCP over Streamable HTTP)

Local agents talk to Graft over stdio (`graft mcp`). Web clients — ChatGPT connectors, Claude
custom connectors, Gemini and other hosted MCP clients — cannot spawn a local process. They
connect to an HTTPS URL instead. `graft mcp --http` serves the **same** server (same tools, same
semantics) over Streamable HTTP (MCP 2025-06-18; 2025-03-26 and 2025-11-25 are also negotiated):

```sh
GRAFT_MCP_HTTP_TOKEN='<a long random secret>' graft mcp --http            # loopback, port 4790
graft mcp --http --port 4791                                               # another port
```

It prints `MCP (Streamable HTTP) at http://127.0.0.1:4790/mcp`. Add `--site <domain>` to serve only that one mapped site's operations and saved abilities as short typed tools (no `browser_code`, `catalog_search` or other sites), with the same bearer/OAuth, Host/Origin, confirmation and receipt rules; it fails cleanly if the site is unmapped or has nothing to serve. For a one-command public URL,
`graft mcp --http --tunnel` starts a temporary quick tunnel and `graft mcp --http --funnel`
uses a permanent Tailscale Funnel URL; see [remote-mcp.md](./remote-mcp.md) for those and
for custom-domain reverse proxies. One `/mcp` endpoint handles
everything: `POST` carries JSON-RPC (responses come back as JSON, notifications get `202`), `GET`
opens the server-sent event stream for notifications and sampling requests, and `DELETE` ends a
session. The `initialize` response carries a server-generated `Mcp-Session-Id`; clients send it
on every later request. An unknown or expired session gets `404`, a missing one `400`, and an
idle session expires after 30 minutes.

## Authentication: a bearer token, always

Every request needs `Authorization: Bearer <token>`. Two kinds of token are accepted:

- **An environment secret** — `GRAFT_MCP_HTTP_TOKEN`, generated locally, for example with
  `openssl rand -hex 32`. Keep it in your shell environment or a secret manager; never pass it
  as a command-line argument (that lands in the process list and shell history).
- **A per-client token** — `graft mcp token create --name chatgpt` prints a token once (only its
  hash is stored). Revoke one with `graft mcp token revoke --name chatgpt`; revocation takes
  effect immediately, even on a running server. Different tokens also get different sessions:
  one client's session cannot be used with another client's token.

Missing or wrong tokens get `401`. With **no token configured at all**, the server still runs but
only accepts unauthenticated requests from loopback, prints a loud warning, and refuses to start
if you ask it to bind off loopback or to admit a non-loopback Host. That mode exists for trying
things on your own machine — **never expose an unauthenticated server through a tunnel**.

Treat the token like a password. Anyone who has it can drive your signed-in Chrome (the default
`browser_code` tool runs JavaScript in your real tabs). Rotate it by revoking and recreating.

Not every web client can send a static bearer header. Clients that only offer OAuth sign-in
cannot connect to this endpoint yet — use a client that lets you add an `Authorization` header.

## Reaching a home machine: tunnels

Graft stays on `127.0.0.1`. A tunnel gives it a public HTTPS name and forwards to loopback, so
the web client's requests still arrive at your machine with the bearer token intact. Cloudflare
tunnels (`cloudflared`) are the usual choice; any tunnel that forwards HTTPS to
`http://127.0.0.1:4790` works the same way.

1. Start Graft with a token (loopback bind is the default and stays):

   ```sh
   GRAFT_MCP_HTTP_TOKEN='<secret>' graft mcp --http
   ```

2. Start a tunnel to it:

   - Quick tunnel (random `*.trycloudflare.com` name, for a quick try):
     `cloudflared tunnel --url http://127.0.0.1:4790`
   - Named tunnel (stable name): create a tunnel, add a public hostname in its ingress routing
     to `http://127.0.0.1:4790`, and publish that hostname's DNS route in Cloudflare.

3. Tell Graft the tunnel's hostname so it accepts those requests (its Host check is the
   DNS-rebinding guard; loopback names always pass). Restart Graft with the public hostname:

   ```sh
   GRAFT_MCP_HTTP_TOKEN='<secret>' graft mcp --http --allowed-host graft.example.com
   ```

   For a quick tunnel the hostname changes every run — read the new one from cloudflared's
   output and restart Graft with it. `--allowed-host` also accepts a comma-separated list, or
   set `GRAFT_MCP_ALLOWED_HOSTS`. A named tunnel is much less hassle for daily use.

4. In the web client, add a custom MCP connector with:
   - URL: `https://graft.example.com/mcp`
   - Header: `Authorization: Bearer <token>`

Server-side connectors (ChatGPT, Claude) call from their cloud, not from a browser tab, so they
send no `Origin` header and need nothing more. For a **browser-based** MCP client, cross-origin
pages are refused unless you allowlist the origin explicitly
(`--allowed-origin https://your-client.example`, or `GRAFT_MCP_ALLOWED_ORIGINS`); loopback
origins (for example a local MCP inspector) are allowed already. Allowed browser origins get
CORS headers back, including preflight handling.

## Checks and common failures

```sh
# 401 without the header; 200 with it, plus an Mcp-Session-Id response header:
curl -i http://127.0.0.1:4790/mcp -H "Authorization: Bearer $GRAFT_MCP_HTTP_TOKEN" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

- `401` — token missing, wrong, or revoked. Check the header name and that the token was not rotated.
- `403` — Host or Origin refused. Behind a tunnel, pass `--allowed-host <tunnel-hostname>` (and a token — the server refuses that combination without one). For a browser client, allowlist its origin.
- `404` on later requests — the session expired or the server restarted; reconnect so the client re-initializes.
- Refused at startup — a non-loopback `--host` (or a non-loopback `--allowed-host`) needs a token configured first.

Prefer `--tools data` (alias `memory`) (`graft mcp --http --tools data`) if a web client only needs read-only
lookups over tabs, history and bookmarks: it never opens, clicks, types or runs page code.
