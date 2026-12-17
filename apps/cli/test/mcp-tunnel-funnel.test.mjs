// `graft mcp --http --tunnel|--funnel`: flag validation, fail-closed bearer auth and 0600 tokens,
// shared quick-tunnel DNS wait/abort, cloudflared lifecycle/teardown, and Tailscale Funnel status,
// enable-link and teardown handling. No real network, cloudflared or tailscale is used.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
/* global AbortController, queueMicrotask */
import { fileURLToPath } from "node:url";
import { spawnEphemeralTunnel, waitForTunnelDns, extractTunnelUrl } from "@graft/utilities";
import { authenticate, resolveHttpMcpConfig, tokenMatches } from "../dist/mcp-http-auth.js";
import { createToken, revokeToken, verifyToken } from "../dist/mcp-tokens.js";
import {
  exposeLines,
  prepareExposeToken,
  redactSecret,
  validateExposeFlags,
} from "../dist/mcp-expose.js";
import { CLOUDFLARED_INSTALL_HINT, startCloudflaredTunnel } from "../dist/mcp-tunnel.js";
import {
  TAILSCALE_INSTALL_HINT,
  extractFunnelEnableUrl,
  extractFunnelUrl,
  parseTailscaleStatus,
  startTailscaleFunnel,
  stopTailscaleFunnel,
} from "../dist/mcp-funnel.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function tempDir(t, prefix = "graft-mcp-expose-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, ...env },
  });
}

async function writeFakeTailscale(home) {
  const binDir = join(home, "bin");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(binDir, { recursive: true });
  const logPath = join(home, "tailscale.log");
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_TAILSCALE_LOG) fs.appendFileSync(process.env.FAKE_TAILSCALE_LOG, args.join(" ") + "\\n");
if (args[0] === "status") {
  process.stdout.write(JSON.stringify({ BackendState: "Running", Self: { DNSName: "node.tailnet.ts.net." } }));
} else if (args[0] === "funnel" && args[1] === "--bg") {
  process.stdout.write("Available on the internet:\\nhttps://node.tailnet.ts.net/\\n");
} else if (args[0] === "funnel" && args[1] === "reset") {
  process.stdout.write("reset\\n");
} else {
  process.exit(1);
}
`;
  const path = join(binDir, "tailscale");
  await writeFile(path, script, { mode: 0o755 });
  return { binDir, logPath, path };
}

async function waitForOutput(child, text, patterns, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (patterns.every((pattern) => pattern.test(text()))) return;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function httpRequest(port, body, headers) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

function fakeChild() {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kills = 0;
  child.kill = () => {
    child.kills += 1;
    child.emit("exit", 0, null);
    return true;
  };
  return child;
}

test("expose flags: --tunnel/--funnel are exclusive, need --http, and --teardown needs --funnel", async (t) => {
  const home = await tempDir(t);
  const env = { GRAFT_DATA_DIR: join(home, "data"), SITE_TO_API_HOME: join(home, "sites") };
  const both = runCli(["mcp", "--http", "--tunnel", "--funnel", "--port", "0"], env);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /cannot be used together/);

  const noHttp = runCli(["mcp", "--tunnel"], env);
  assert.notEqual(noHttp.status, 0);
  assert.match(noHttp.stderr, /require --http/);

  const noFunnel = runCli(["mcp", "--http", "--teardown", "--port", "0"], env);
  assert.notEqual(noFunnel.status, 0);
  assert.match(noFunnel.stderr, /only applies with --funnel/);

  // The same rules hold when called through the exported validator directly.
  const args = (flags) => ({ flags, positional: [] });
  assert.throws(() => validateExposeFlags(args({ tunnel: true, funnel: true })), /cannot be used/);
  assert.throws(() => validateExposeFlags(args({ funnel: true })), /require --http/);
  assert.throws(() => validateExposeFlags(args({ http: true, teardown: true })), /only applies/);
});

test("bearer auth is fail-closed and token files are 0600 hashes", async (t) => {
  const dir = await tempDir(t);
  const token = await createToken("mcp-tunnel", dir);
  assert.match(token, /^graft_mcp_/);
  assert.equal((await stat(join(dir, "mcp-tokens.json"))).mode & 0o777, 0o600);
  const stored = await readFile(join(dir, "mcp-tokens.json"), "utf8");
  assert.equal(stored.includes(token), false, "only the hash is stored");

  assert.equal(await verifyToken(token, dir), "mcp-tunnel");
  assert.equal(await verifyToken(token + "x", dir), undefined);
  assert.equal(tokenMatches("same-secret", "same-secret"), true);
  assert.equal(tokenMatches("short", "much-longer-secret"), false);
  assert.equal(tokenMatches("same-secret", "same-secreX"), false);

  const config = await resolveHttpMcpConfig({ tokensDirectory: dir }, {});
  assert.equal(config.authMode, "token");
  assert.equal(await authenticate(config, {}, undefined, dir), undefined);
  assert.equal(
    await authenticate(config, { authorization: "Bearer wrong-token" }, undefined, dir),
    undefined,
  );
  assert.equal(
    await authenticate(config, { authorization: `Bearer ${token}` }, undefined, dir),
    "mcp-tunnel",
  );

  assert.equal(await revokeToken("mcp-tunnel", dir), true);
  assert.equal(await verifyToken(token, dir), undefined);

  const envToken = await prepareExposeToken(
    "tunnel",
    { GRAFT_MCP_HTTP_TOKEN: "env-secret-value" },
    dir,
  );
  assert.deepEqual(envToken, { token: "env-secret-value", source: "env" });
  const generated = await prepareExposeToken("funnel", {}, dir);
  assert.equal(generated.source, "generated");
  assert.equal(generated.clientName, "mcp-funnel");
  assert.equal(await verifyToken(generated.token, dir), "mcp-funnel");
  assert.equal((await stat(join(dir, "mcp-tokens.json"))).mode & 0o777, 0o600);
});

test("copy lines print the token on purpose, never inside the URL; redaction hides it", () => {
  const token = "graft_mcp_verysecret";
  const lines = exposeLines({
    mode: "tunnel",
    mcpUrl: "https://abc-def.trycloudflare.com/mcp",
    token,
  });
  const urlLine = lines.find((line) => line.startsWith("Public MCP URL:"));
  assert.ok(urlLine);
  assert.equal(urlLine.includes(token), false);
  assert.ok(lines.includes(`Authorization: Bearer ${token}`));

  const redacted = redactSecret(
    `Authorization: Bearer ${token} and graft_mcp_other raw=${token}`,
    token,
  );
  assert.equal(redacted.includes(token), false);
  assert.equal(redacted.includes("graft_mcp_other"), false);
  assert.match(redacted, /\[redacted\]/);
});

test("quick-tunnel DNS wait honors its timeout and abort signal", async () => {
  let clock = 0;
  let calls = 0;
  const timedOut = await waitForTunnelDns("never.trycloudflare.com", {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    timeoutMs: 1_000,
    intervalMs: 250,
    lookup: async () => {
      calls += 1;
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(timedOut, false);
  assert.ok(calls >= 2 && calls <= 6, `bounded polls, got ${calls}`);
  assert.ok(clock <= 1_000);

  const preAborted = new AbortController();
  preAborted.abort();
  let lookups = 0;
  const stopped = await waitForTunnelDns("x.trycloudflare.com", {
    signal: preAborted.signal,
    lookup: async () => {
      lookups += 1;
      return "203.0.113.7";
    },
  });
  assert.equal(stopped, false);
  assert.equal(lookups, 0);

  const controller = new AbortController();
  let midCalls = 0;
  const aborted = await waitForTunnelDns("x.trycloudflare.com", {
    signal: controller.signal,
    now: () => 0,
    timeoutMs: 5_000,
    sleep: async () => {
      controller.abort();
    },
    lookup: async () => {
      midCalls += 1;
      throw new Error("ENOTFOUND");
    },
  });
  assert.equal(aborted, false);
  assert.equal(midCalls, 1);
});

test("spawnEphemeralTunnel: URL extraction, stop waits for exit, abort kills the child", async () => {
  assert.equal(
    extractTunnelUrl(
      "INF https://www.cloudflare.com/website-terms/ then https://lonely-river-42.trycloudflare.com",
    ),
    "https://lonely-river-42.trycloudflare.com",
  );

  const child = fakeChild();
  const tunnel = await spawnEphemeralTunnel(
    "http://127.0.0.1:4790",
    "cloudflared",
    () => {
      queueMicrotask(() =>
        child.stderr.emit("data", Buffer.from("INF https://abc-def.trycloudflare.com ready\n")),
      );
      return child;
    },
    { lookup: async () => "203.0.113.7" },
  );
  assert.equal(tunnel.publicUrl, "https://abc-def.trycloudflare.com");
  tunnel.stop();
  await tunnel.exited;
  assert.equal(child.kills, 1);
  tunnel.stop();
  assert.equal(child.kills, 1, "stop is idempotent");

  // SIGINT during startup: abort kills the child and rejects cleanly.
  const startup = fakeChild();
  const startupAbort = new AbortController();
  const pending = spawnEphemeralTunnel("http://127.0.0.1:4790", "cloudflared", () => startup, {
    signal: startupAbort.signal,
    lookup: async () => "203.0.113.7",
  });
  startupAbort.abort();
  await assert.rejects(pending, /aborted/);
  assert.equal(startup.kills, 1);

  // SIGINT while waiting for DNS propagation: the child is still torn down, no orphan.
  const dnsChild = fakeChild();
  const dnsAbort = new AbortController();
  const dnsPending = spawnEphemeralTunnel(
    "http://127.0.0.1:4790",
    "cloudflared",
    () => {
      queueMicrotask(() =>
        dnsChild.stderr.emit("data", Buffer.from("INF https://slow-dns.trycloudflare.com\n")),
      );
      return dnsChild;
    },
    {
      signal: dnsAbort.signal,
      now: () => 0,
      timeoutMs: 5_000,
      sleep: async () => dnsAbort.abort(),
      lookup: async () => {
        throw new Error("ENOTFOUND");
      },
    },
  );
  await assert.rejects(dnsPending, /aborted/);
  assert.equal(dnsChild.kills, 1);
});

test("startCloudflaredTunnel: token-free MCP URL, missing binary guidance, redaction, abort", async () => {
  const secret = "super-secret-token";
  await assert.rejects(
    startCloudflaredTunnel("http://127.0.0.1:4790", {
      secret,
      ensureBinary: async () => {
        throw new Error(`spawn failed with ${secret}`);
      },
    }),
    (error) => {
      assert.match(error.message, /cloudflared is not available/);
      assert.ok(error.message.includes(CLOUDFLARED_INSTALL_HINT));
      assert.equal(error.message.includes(secret), false);
      assert.match(error.message, /\[redacted\]/);
      return true;
    },
  );

  const child = fakeChild();
  const started = await startCloudflaredTunnel("http://127.0.0.1:4790", {
    secret,
    ensureBinary: async () => ({ command: "/usr/bin/cloudflared", source: "path" }),
    spawnFn: () => {
      queueMicrotask(() =>
        child.stderr.emit("data", Buffer.from("INF https://quick-host.trycloudflare.com\n")),
      );
      return child;
    },
    dns: { lookup: async () => "203.0.113.7" },
  });
  assert.equal(started.publicUrl, "https://quick-host.trycloudflare.com");
  assert.equal(started.mcpUrl, "https://quick-host.trycloudflare.com/mcp");
  assert.equal(started.hostname, "quick-host.trycloudflare.com");
  assert.equal(started.mcpUrl.includes(secret), false);
  started.stop();
  await started.exited;
  assert.equal(child.kills, 1);

  const aborted = new AbortController();
  aborted.abort();
  let spawned = false;
  await assert.rejects(
    startCloudflaredTunnel("http://127.0.0.1:4790", {
      signal: aborted.signal,
      ensureBinary: async () => ({ command: "cloudflared", source: "path" }),
      spawnFn: () => {
        spawned = true;
        return fakeChild();
      },
    }),
    /aborted/,
  );
  assert.equal(spawned, false);
});

test("Tailscale status parsing reports login, stopped, offline and MagicDNS problems clearly", () => {
  assert.deepEqual(
    parseTailscaleStatus({ BackendState: "Running", Self: { DNSName: "node.tailnet.ts.net." } }),
    { dnsName: "node.tailnet.ts.net", backendState: "Running" },
  );
  assert.throws(() => parseTailscaleStatus({ BackendState: "NeedsLogin" }), /not logged in/);
  assert.throws(() => parseTailscaleStatus({ BackendState: "Stopped" }), /stopped/);
  assert.throws(
    () =>
      parseTailscaleStatus({
        BackendState: "Running",
        Self: { DNSName: "node.tailnet.ts.net.", Online: false },
      }),
    /offline/,
  );
  assert.throws(() => parseTailscaleStatus({ BackendState: "Running", Self: {} }), /MagicDNS/);
  assert.throws(() => parseTailscaleStatus("not json"), /invalid JSON/);
  assert.equal(
    extractFunnelUrl("Available on the internet:\nhttps://node.tailnet.ts.net/\n"),
    "https://node.tailnet.ts.net",
  );
  assert.equal(
    extractFunnelEnableUrl("To enable, visit: https://login.tailscale.com/f/funnel?node=abc."),
    "https://login.tailscale.com/f/funnel?node=abc",
  );
});

test("Tailscale Funnel: mocked commands, disabled enable link, missing binary and teardown", async () => {
  await assert.rejects(
    startTailscaleFunnel(4790, { findOnPath: async () => undefined }),
    (error) => {
      assert.ok(error.message.includes(TAILSCALE_INSTALL_HINT));
      return true;
    },
  );

  const calls = [];
  const run = async (_command, args) => {
    calls.push(args);
    if (args[0] === "status")
      return {
        status: 0,
        stdout: JSON.stringify({
          BackendState: "Running",
          Self: { DNSName: "node.tailnet.ts.net." },
        }),
        stderr: "",
      };
    if (args[0] === "funnel" && args[1] === "--bg")
      return {
        status: 0,
        stdout: "Available on the internet:\nhttps://node.tailnet.ts.net/\n",
        stderr: "",
      };
    return { status: 0, stdout: "", stderr: "" };
  };
  const funnel = await startTailscaleFunnel(4790, {
    findOnPath: async () => "/usr/bin/tailscale",
    run,
  });
  assert.equal(funnel.publicUrl, "https://node.tailnet.ts.net");
  assert.equal(funnel.mcpUrl, "https://node.tailnet.ts.net/mcp");
  assert.equal(funnel.hostname, "node.tailnet.ts.net");
  assert.deepEqual(calls, [
    ["status", "--json"],
    ["funnel", "--bg", "4790"],
  ]);
  assert.equal(
    await stopTailscaleFunnel({
      findOnPath: async () => "/usr/bin/tailscale",
      run,
    }),
    true,
  );
  assert.deepEqual(calls.at(-1), ["funnel", "reset"]);

  const secret = "tailscale-secret-token";
  const disabled = await startTailscaleFunnel(4790, {
    secret,
    findOnPath: async () => "/usr/bin/tailscale",
    run: async (_command, args) => {
      if (args[0] === "status")
        return {
          status: 0,
          stdout: JSON.stringify({
            BackendState: "Running",
            Self: { DNSName: "node.tailnet.ts.net." },
          }),
          stderr: "",
        };
      return {
        status: 1,
        stdout: "",
        stderr:
          "Funnel is not enabled on your tailnet.\nTo enable, visit:\n" +
          "https://login.tailscale.com/f/funnel?node=abc\n" +
          `debug ${secret}\n`,
      };
    },
  }).then(
    () => undefined,
    (error) => error,
  );
  assert.ok(disabled instanceof Error);
  assert.match(disabled.message, /Tailscale Funnel is not enabled/);
  assert.match(disabled.message, /https:\/\/login\.tailscale\.com\/f\/funnel\?node=abc/);
  assert.match(disabled.message, /admin console/);
  assert.equal(disabled.message.includes(secret), false);

  await assert.rejects(
    startTailscaleFunnel(4790, {
      findOnPath: async () => "/usr/bin/tailscale",
      run: async (_command, args) =>
        args[0] === "status"
          ? { status: 0, stdout: JSON.stringify({ BackendState: "NeedsLogin" }), stderr: "" }
          : { status: 0, stdout: "", stderr: "" },
    }),
    /not logged in/,
  );
});

test("CLI --funnel with a mocked tailscale: prints URL + token, 401 without token, teardown on SIGTERM", async (t) => {
  if (process.platform === "win32") {
    t.skip("uses a Unix executable fake tailscale script");
    return;
  }
  const home = await tempDir(t);
  const { binDir, logPath } = await writeFakeTailscale(home);

  const child = spawn(
    process.execPath,
    [cli, "mcp", "--http", "--funnel", "--port", "0", "--teardown"],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        GRAFT_DATA_DIR: join(home, "data"),
        SITE_TO_API_HOME: join(home, "sites"),
        FAKE_TAILSCALE_LOG: logPath,
      },
    },
  );
  t.after(() => {
    if (child.exitCode === null) child.kill("SIGKILL");
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  await waitForOutput(child, () => stdout, [
    /Public MCP URL: https:\/\/node\.tailnet\.ts\.net\/mcp/,
    /Authorization: Bearer graft_mcp_/,
  ]);
  assert.match(stdout, /Public MCP URL: https:\/\/node\.tailnet\.ts\.net\/mcp/);
  const token = /Authorization: Bearer (graft_mcp_\S+)/.exec(stdout)?.[1];
  assert.ok(token, `token printed; stdout=${stdout} stderr=${stderr}`);
  assert.equal(stdout.includes(`https://node.tailnet.ts.net/mcp?`), false);
  assert.equal(
    stdout
      .split("\n")
      .find((line) => line.startsWith("Public MCP URL:"))
      ?.includes(token),
    false,
  );
  assert.equal(stderr.includes(token), false);
  const localUrl = /MCP \(Streamable HTTP\) at (http:\/\/127\.0\.0\.1:(\d+)\/mcp)/.exec(stdout);
  assert.ok(localUrl, `local URL printed; stdout=${stdout}`);
  const port = Number(localUrl[2]);
  assert.equal((await stat(join(home, "data", "mcp-tokens.json"))).mode & 0o777, 0o600);

  const initialize = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "funnel-test", version: "0" },
    },
  };
  const noToken = await httpRequest(port, initialize, { host: "node.tailnet.ts.net" });
  assert.equal(noToken.status, 401);
  const wrongToken = await httpRequest(port, initialize, {
    host: "node.tailnet.ts.net",
    authorization: "Bearer graft_mcp_wrong",
  });
  assert.equal(wrongToken.status, 401);
  const wrongHost = await httpRequest(port, initialize, {
    host: "evil.example",
    authorization: `Bearer ${token}`,
  });
  assert.equal(wrongHost.status, 403);
  const ok = await httpRequest(port, initialize, {
    host: "node.tailnet.ts.net",
    authorization: `Bearer ${token}`,
  });
  assert.equal(ok.status, 200);

  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  child.kill("SIGTERM");
  const code = await exited;
  assert.equal(code, 0);
  const calls = (await readFile(logPath, "utf8")).trim().split("\n");
  assert.ok(
    calls.some((line) => /^funnel --bg \d+$/.test(line)),
    `funnel --bg called: ${calls}`,
  );
  assert.ok(calls.includes("funnel reset"), `teardown ran funnel reset: ${calls}`);
});
