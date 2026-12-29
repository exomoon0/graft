import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import { terminalQr } from "./qr-terminal.js";

// `graft handoff <tabId>`: a live, interactive view of one tab, served by the daemon at a
// single-use link. While it is open the agent pauses on that tab; Hand Back in the viewer (or
// stop, expiry, or closing the viewer) ends the link and resumes the agent on the same tab.

export const HANDOFF_HELP = `Usage: graft handoff <tabId> [--ttl <seconds>] [--bind <addr>] [--public-url <https-url>] [--reconnect-grace <seconds>] [--focus-selector <css>] [--focus-padding <px>] [--input-scope <crop|page>] [--input-mode <numeric|text|none>] [--auto-close <ms>] [--focus-label <text>] [--tunnel] [--qr] [--browser <id-prefix>] [--json]
       graft handoff list [--json]
       graft handoff stop <id>
       graft handoff revoke <id> [--json]

Opens a live interactive viewer for one tab (ids from graft tabs) at a single-use link:
the first socket connection spends the link, it expires after the ttl (default 300 seconds,
at most 3600), and there is no cookie or re-login. Drag, scroll, tap, type and press keys in
the viewer to drive the tab itself. Press Done (or Hand Back) to wake the agent to re-verify
the actual page state; timeout, closing the viewer, revoking, or tapping Done never implies
approval. While a hand-off is open, agent steps on that tab pause instead
of racing you; other tabs are unaffected. The tab is never brought to the front for this.

--focus-selector crops the viewer around a matching widget/challenge/2FA/approval element
(presentation only, with an Expand to full page toggle). --input-scope crop (default when
focused) enforces input scoping separately from the visual crop; use --input-scope page to
allow pointer input outside the crop. --input-mode numeric enables the OTP/PIN numeric keypad.
--auto-close <ms> optionally auto-closes the viewer after tapping Done (e.g. 3000).

--bind names the one address to serve on. Loopback (127.0.0.1) is the default. A named
private address of this machine (a LAN or mesh-VPN address) also works; every interface and
public addresses are refused.

--tunnel additionally spawns an ephemeral public tunnel
(\`cloudflared tunnel --url <loopback link>\`, only when this flag is passed) and prints its
public URL. Zero config: that command needs no account, login or config file, so the one
flag is the whole setup. If the binary is not on PATH, Graft downloads the official release
binary for this platform/arch into its data bin directory on first use, verifies its SHA-256
against the published checksum before installing it, and reuses that verified copy after
that. Security implication: anyone holding the link can drive the tab until it is spent or
expires, from anywhere the tunnel reaches, so share it like a password and prefer loopback
or a private bind unless you need the reach. If the download or verification fails, the
hand-off still works on its bind address and the error says why.

--public-url names the HTTPS base URL the link is served on behind Tailscale Serve or a reverse
proxy (for example https://host.tailnet.ts.net or https://host/graft-prefix). The relay still
listens on --bind; the printed link uses this base and a path prefix is preserved, so Chrome
WebAuthn/Touch ID relay and password-manager autofill run in a secure context. An invalid URL,
credentials, a query/fragment or a non-loopback http URL is refused.

--reconnect-grace keeps an open hand-off paused for the given seconds (default 60) after the
viewer socket drops, so a tab refresh, link prefetch or short WebSocket blip reconnects with the
same viewer cookie instead of ending the session. Hand Back, TTL expiry and stop still end it at
once.

--qr also prints the link as a terminal QR code (zero dependencies), for scanning the
hand-off onto a phone instead of copying the URL.`;

type Json = Record<string, unknown>;

/**
 * The expiry of a hand-off link as a person reads it: `expires in 10 min (14:32)` — how
 * long is left from `nowMs`, plus the local clock time it expires at. Raw epoch values
 * (and a missing or already-spent expiry) degrade to plain words, never a bare number.
 */
export function formatHandoffExpiry(expiresAt: unknown, nowMs: number = Date.now()): string {
  const expiry = typeof expiresAt === "number" ? expiresAt : Number(expiresAt);
  if (!Number.isFinite(expiry) || expiry <= 0) return "expires soon";
  const clock = new Date(expiry);
  const hh = String(clock.getHours()).padStart(2, "0");
  const mm = String(clock.getMinutes()).padStart(2, "0");
  const remainingMs = expiry - nowMs;
  if (remainingMs <= 0) return `expired at ${hh}:${mm}`;
  if (remainingMs < 60_000) return `expires in under a minute (${hh}:${mm})`;
  const remainingMin = Math.ceil(remainingMs / 60_000);
  if (remainingMin < 60) return `expires in ${remainingMin} min (${hh}:${mm})`;
  const hours = Math.floor(remainingMin / 60);
  const minutes = remainingMin % 60;
  return minutes
    ? `expires in ${hours} h ${minutes} min (${hh}:${mm})`
    : `expires in ${hours} h (${hh}:${mm})`;
}

async function listHandoffs(host: DaemonHost, json: boolean): Promise<number> {
  const client = await host.connect();
  const sessions = ((await client.handoff({ handoff: "list" })) as Json[]) ?? [];
  if (json) process.stdout.write(JSON.stringify(sessions, null, 2) + "\n");
  else
    process.stdout.write(
      sessions.length
        ? sessions
            .map(
              (s) =>
                `${String(s.id)}  tab ${String(s.tabId)}  ${String(s.state)}  ${String(s.url)}`,
            )
            .join("\n") + "\n"
        : "No hand-off is open.\n",
    );
  return 0;
}

async function stopHandoff(
  host: DaemonHost,
  id: string | undefined,
  json: boolean,
): Promise<number> {
  if (!id) {
    process.stderr.write("Usage: graft handoff stop <id>\n");
    return 2;
  }
  const client = await host.connect();
  const answer = (await client.handoff({ handoff: "stop", id })) as Json;
  if (json) process.stdout.write(JSON.stringify(answer, null, 2) + "\n");
  else process.stdout.write(answer.stopped ? `Handed back ${id}.\n` : `No hand-off ${id}.\n`);
  return answer.stopped ? 0 : 1;
}

async function revokeHandoff(
  host: DaemonHost,
  id: string | undefined,
  json: boolean,
): Promise<number> {
  if (!id) {
    process.stderr.write("Usage: graft handoff revoke <id>\n");
    return 2;
  }
  const client = await host.connect();
  const answer = (await client.handoff({ handoff: "revoke", id })) as Json;
  if (json) process.stdout.write(JSON.stringify(answer, null, 2) + "\n");
  else
    process.stdout.write(
      answer.revoked
        ? `Revoked ${id}. Re-verify page state before continuing.\n`
        : `No hand-off ${id}.\n`,
    );
  return answer.revoked ? 0 : 1;
}

/** Prints the link as a terminal QR code (--qr); an over-long link degrades to a note. */
function printQr(url: string): void {
  try {
    process.stdout.write(terminalQr(url) + "\n");
  } catch (error) {
    process.stderr.write(`No QR code: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

interface StartHandoffBody {
  handoff: "start";
  tabId: number;
  ttlSeconds?: number;
  bind?: string;
  browser?: string;
  publicUrl?: string;
  reconnectGraceSeconds?: number;
  tunnel?: boolean;
  focus?: Record<string, unknown>;
}

function focusOptionFrom(args: Args): Record<string, unknown> | undefined {
  const entries: [string, unknown][] = [
    ["selector", flag(args, "focus-selector")],
    [
      "padding",
      flag(args, "focus-padding") !== undefined ? Number(flag(args, "focus-padding")) : undefined,
    ],
    ["inputScope", flag(args, "input-scope")],
    ["inputMode", flag(args, "input-mode")],
    [
      "autoCloseMs",
      flag(args, "auto-close") !== undefined ? Number(flag(args, "auto-close")) : undefined,
    ],
    ["label", flag(args, "focus-label")],
  ];
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) if (value !== undefined) out[key] = value;
  return Object.keys(out).length ? out : undefined;
}

function startHandoffBody(args: Args, tabId: number): StartHandoffBody {
  const ttl = flag(args, "ttl");
  const bind = flag(args, "bind");
  const browser = flag(args, "browser");
  const publicUrl = flag(args, "public-url");
  const reconnectGrace = flag(args, "reconnect-grace");
  const focus = focusOptionFrom(args);
  return {
    handoff: "start",
    tabId,
    ...(ttl ? { ttlSeconds: Number(ttl) } : {}),
    ...(bind ? { bind } : {}),
    ...(browser ? { browser } : {}),
    ...(publicUrl ? { publicUrl } : {}),
    ...(reconnectGrace !== undefined ? { reconnectGraceSeconds: Number(reconnectGrace) } : {}),
    ...(has(args, "tunnel") ? { tunnel: true } : {}),
    ...(focus ? { focus } : {}),
  };
}

async function startHandoff(host: DaemonHost, args: Args, json: boolean): Promise<number> {
  const [action] = args.positional;
  const tabId = Number(action);
  if (action === undefined || !Number.isSafeInteger(tabId) || tabId < 0) {
    process.stderr.write(HANDOFF_HELP + "\n");
    return 2;
  }
  const client = await host.connect();
  const handle = (await client.handoff(startHandoffBody(args, tabId))) as Json;
  if (json) process.stdout.write(JSON.stringify(handle, null, 2) + "\n");
  else {
    process.stdout.write(
      `Open this link once (it ${formatHandoffExpiry(handle.expiresAt)}): ${String(handle.url)}\n`,
    );
    if (has(args, "qr")) printQr(String(handle.url));
    if (handle.tunnelError)
      process.stdout.write(`No tunnel started: ${String(handle.tunnelError)}\n`);
    process.stdout.write("The agent is paused on this tab until you hand it back.\n");
  }
  return 0;
}

async function runHandoff(host: DaemonHost, args: Args): Promise<number> {
  const [action, value] = args.positional;
  const json = has(args, "json");
  if (action === "list") return listHandoffs(host, json);
  if (action === "stop") return stopHandoff(host, value, json);
  if (action === "revoke") return revokeHandoff(host, value, json);
  return startHandoff(host, args, json);
}

export function tabHandoffCommand(host: DaemonHost): Command {
  return {
    name: "handoff",
    group: "Control",
    summary: "open a single-use live viewer for one tab and drive it yourself",
    help: HANDOFF_HELP,
    run: (args) => runHandoff(host, args),
  };
}
