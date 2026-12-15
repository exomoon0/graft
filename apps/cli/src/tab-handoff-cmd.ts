import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import type { DaemonHost } from "./host.js";
import { terminalQr } from "./qr-terminal.js";

// `graft handoff <tabId>`: a live, interactive view of one tab, served by the daemon at a
// single-use link. While it is open the agent pauses on that tab; Hand Back in the viewer (or
// stop, expiry, or closing the viewer) ends the link and resumes the agent on the same tab.

export const HANDOFF_HELP = `Usage: graft handoff <tabId> [--ttl <seconds>] [--bind <addr>] [--tunnel] [--qr] [--browser <id-prefix>] [--json]
       graft handoff list [--json]
       graft handoff stop <id>

Opens a live interactive viewer for one tab (ids from graft tabs) at a single-use link:
the first socket connection spends the link, it expires after the ttl (default 600 seconds,
at most 3600), and there is no cookie or re-login. Drag, scroll, tap, type and press keys in
the viewer to drive the tab itself. Press Hand Back to end the session and resume the agent
on that exact tab at once. While a hand-off is open, agent steps on that tab pause instead
of racing you; other tabs are unaffected. The tab is never brought to the front for this.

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

--qr also prints the link as a terminal QR code (zero dependencies), for scanning the
hand-off onto a phone instead of copying the URL.`;

type Json = Record<string, unknown>;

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

/** Prints the link as a terminal QR code (--qr); an over-long link degrades to a note. */
function printQr(url: string): void {
  try {
    process.stdout.write(terminalQr(url) + "\n");
  } catch (error) {
    process.stderr.write(`No QR code: ${error instanceof Error ? error.message : String(error)}\n`);
  }
}

async function startHandoff(host: DaemonHost, args: Args, json: boolean): Promise<number> {
  const [action] = args.positional;
  const tabId = Number(action);
  if (action === undefined || !Number.isSafeInteger(tabId) || tabId < 0) {
    process.stderr.write(HANDOFF_HELP + "\n");
    return 2;
  }
  const ttl = flag(args, "ttl");
  const bind = flag(args, "bind");
  const browser = flag(args, "browser");
  const client = await host.connect();
  const handle = (await client.handoff({
    handoff: "start",
    tabId,
    ...(ttl ? { ttlSeconds: Number(ttl) } : {}),
    ...(bind ? { bind } : {}),
    ...(browser ? { browser } : {}),
    ...(has(args, "tunnel") ? { tunnel: true } : {}),
  })) as Json;
  if (json) process.stdout.write(JSON.stringify(handle, null, 2) + "\n");
  else {
    process.stdout.write(
      `Open this link once (it expires ${String(handle.expiresAt)}): ${String(handle.url)}\n`,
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
  return startHandoff(host, args, json);
}

export function tabHandoffCommand(host: DaemonHost): Command {
  return {
    name: "handoff",
    group: "Browser",
    summary: "open a single-use live viewer for one tab and drive it yourself",
    help: HANDOFF_HELP,
    run: (args) => runHandoff(host, args),
  };
}
