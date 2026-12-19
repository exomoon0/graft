# Zero-config P2P pairing and encrypted tunnel

Graft can pair a laptop Chrome with an always-on host (for example a VPS) without Tailscale,
port forwarding, accounts or API keys. One command on the host creates a single-use 15-minute
`graft-pair:` ticket; one command on the other computer redeems it and adds a `pair://` remote
whose Core connection rides an end-to-end encrypted link. Pairing is only reachability and
paired-source awareness: **no cookies, history or bookmarks are continuously synced**.

## Quick start

On the always-on host (for example Oracle):

```sh
graft remote pair
```

Copy the printed `graft-pair:...` ticket privately (never paste it into chat or logs). On the
laptop:

```sh
graft remote join 'graft-pair:...' --name oracle
graft remote doctor oracle
graft repl 'return await browser.activeTab()' --host oracle
```

On the host, a paired laptop's connected Chrome becomes a paired source: calling
`browser.handoff({kind: "auth", site, account})` on the host now offers **Use my active <site>
session** and **Sign in manually** on the same single hand-off card. The human click is the
explicit approval for scoped carryover of that one site's currently active account (J29/J30);
DBSC/rejection/2FA still falls back to the existing live hand-off viewer.

`graft remote pair --status` lists paired devices (host side) and pairings (client side), with
connected state and the transport actually in use. `graft remote pair --direct <ws-url>` adds a
direct endpoint, `--no-relay` disables the relay fallback, `graft remote pair --revoke
<deviceId>` revokes a device on the host (closing its live link), and `graft remote remove
<name>` forgets a client pairing locally. `graft remote revoke <name>` for a `pair://` remote
asks the paired host to revoke the device and then clears the local pairing.

## Transport and honest capability disclosure

A ticket lists its endpoints and capabilities:

- **Direct**: named `ws://`/`wss://` endpoints (for example a LAN/Tailscale/`--public-url`
  address, or the listener's named private bind with `GRAFT_PAIR_BIND`). Direct endpoints are
  tried first.
- **Relay**: when no direct path is reachable, Graft uses a free `cloudflared` quick tunnel
  (`https://<random>.trycloudflare.com` -> `wss://.../pair/v1`) with no account, login or API
  key. The relay forwards encrypted frames and can see connection metadata such as IP addresses
  and timing; it never sees the ticket, pairing credential or session keys.
- **Disclosure**: `graft remote pair` prints the actual capability (`direct` / `relay` /
  `relay unavailable: <reason>`) and `graft remote doctor` reports `pair://` as a paired
  encrypted tunnel. Tailscale and `--public-url` remain fast paths for browser-facing links
  (`/approvals`, `/handoff`, `/remote-view/requests/<id>`).

## Compared with executor-browse / iroh

UsefulSoftwareCo/executor-browse pairs devices with a single-use 15-minute code, prefers direct
iroh connections, and falls back to iroh relays that forward end-to-end encrypted traffic and see
only connection metadata such as IP addresses and timing. Graft keeps that ticket, mutual
identity check and encrypted-transport shape without adding an iroh/Rust native dependency or
syncing browsing data: Node's X25519, HKDF, HMAC and AES-256-GCM implement the handshake and
ordered frame envelope over WebSocket, and the existing checksum-verified `cloudflared` quick
tunnel (free, no account, no API key) is the relay fallback. Unlike executor-browse, Graft never
continuously syncs cookies, history or bookmarks; the only data path across a pairing is the
human-clicked, single-site, scoped carryover grant.

## Cryptographic boundary

- Each daemon has a persistent X25519 identity key (`<dataDir>/pairing-identity.json`, mode 0600).
- A ticket carries a 256-bit single-use secret, the host's node id, expiry, endpoints and
  capabilities. Tickets are kept in memory only and consumed on the first successful handshake;
  expiry or replay fails closed.
- The handshake is mutually authenticated: ephemeral X25519 ECDH, HKDF-SHA256 bound to the full
  transcript (ticket/device id, both node ids, both ephemeral keys, both nonces) and the ticket
  secret or stored device credential, with HMAC-SHA256 proofs in both directions. A mismatched
  host identity or bad proof fails closed.
- After acceptance, every frame is AES-256-GCM with a direction-separated, strictly increasing
  counter and AAD binding the protocol version, direction and counter. Replay, reordering and
  tampering close the link.
- Persistent reconnects use a per-device 256-bit credential stored mode 0600 on both sides
  (`pairing-devices.json` on the host, `pairings.json` on the client) and a fresh ephemeral
  handshake each time. Revoking a device stops future links and closes its live session.
- Paired-source presence is bounded to connected profile ids/names and open `http(s)` tab
  sites/URLs (query, fragment and credentials stripped). No cookie jar, history, bookmark or
  storage value is ever sent by presence.
- Scoped carryover export still runs only on an explicit human click on the single auth card:
  the destination mints the same Ed25519-signed single-use grant bound to exact hosts, profiles,
  origins, account and request id; the paired source verifies that grant against the pinned
  issuer key, re-checks the active source account, exports only the approved site scope into the
  existing ephemeral AES-256-GCM envelope, and the destination imports/reloads/verifies it. No
  plaintext value reaches the agent, logs or disk.

## Security notes and limits

- Pair only computers you trust: a paired device can drive the paired daemon's Core and, when
  the human clicks the auth card, export the approved site's active session scope. There is no
  blanket sync to revoke; `graft remote pair --status`, `graft remote pair --revoke <deviceId>`
  on the host, or `graft remote revoke <name>` from the paired computer remove a pairing.
- The relay URL of a cloudflared quick tunnel changes when the host daemon restarts; direct
  endpoints (`--public-url`, a private bind) or creating a fresh ticket restore reachability.
- Browser-facing links (approvals/hand-off/remote-view) still require a reachable base
  (`GRAFT_LISTEN_TAILNET=1`, a private P2P bind, or `--public-url`); a loopback-only remote inbox
  reports a clear hint instead of a stale loopback-only error.
- Tests use deterministic in-memory/fake transports and never touch the external network or
  spawn cloudflared.
