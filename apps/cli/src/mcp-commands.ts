import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { flag, has, list, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  generatePythonClient,
  generateStandaloneClient,
  loadFlows,
  loadModel,
  rebuild,
  serve,
  siteName,
} from "@browserkit/tools/site-to-api";
import { runMcpServer, startMcpServer, type McpSurface } from "./mcp.js";
import type { McpHttpCaller } from "./mcp-principals.js";
import { mcpSurfaceValues, mcpToolDocs, resolveMcpSurface } from "./mcp-registry.js";
import { serveMcpHttp, type HttpMcpServer } from "./mcp-http.js";
import { MCP_SERVER_ACTIONS, MCP_SERVERS_HELP, mcpServersCommand } from "./mcp-servers-cmd.js";
import { createToken, readTokens, revokeToken, verifyToken } from "./mcp-tokens.js";
import {
  exposeLines,
  prepareExposeToken,
  validateExposeFlags,
  type ExposeMode,
} from "./mcp-expose.js";
import { startCloudflaredTunnel, type StartedTunnel } from "./mcp-tunnel.js";
import { startTailscaleFunnel, stopTailscaleFunnel } from "./mcp-funnel.js";

// `graft mcp` (stdio, or Streamable HTTP with --http: code, full or read-only browser data /
// history surface), its per-client tokens for the HTTP and `graft rest` servers, and `graft compile`.

const out = (line: string) => process.stdout.write(`${line}\n`);

function surfaceOf(args: Args): McpSurface {
  const requested =
    has(args, "mapped-read") || has(args, "mapped")
      ? "mapped"
      : has(args, "memory")
        ? "data"
        : (flag(args, "tools") ?? flag(args, "surface") ?? "code");
  const surface = resolveMcpSurface(requested);
  if (!surface)
    throw new Error(
      `--tools is ${mcpSurfaceValues().join(", ")} (--surface takes the same values; --memory selects data, --mapped-read selects mapped)`,
    );
  return surface;
}

async function tokenCommand(args: Args): Promise<number> {
  const [, action, positionalName] = args.positional;
  const name = flag(args, "name") ?? positionalName;
  if (action === "create") {
    if (!name) throw new Error("Usage: graft mcp token create --name <client>");
    out(await createToken(name));
    process.stderr.write(`Token for ${name}. It is shown once; Graft keeps only its hash.\n`);
    return 0;
  }
  if (action === "list") {
    const tokens = await readTokens();
    if (has(args, "json"))
      out(
        JSON.stringify(
          tokens.map(({ name, createdAt }) => ({ name, createdAt })),
          null,
          2,
        ),
      );
    else if (!tokens.length) out("No tokens. Create one: graft mcp token create --name <client>");
    else for (const token of tokens) out(`${token.name}\t${token.createdAt}`);
    return 0;
  }
  if (action === "revoke") {
    if (!name) throw new Error("Usage: graft mcp token revoke --name <client>");
    const revoked = await revokeToken(name);
    out(revoked ? `Revoked ${name}.` : `No token named ${name}.`);
    return revoked ? 0 : 1;
  }
  throw new Error("Usage: graft mcp token create|list|revoke [--name <client>]");
}

function guardSurfaceSite(surface: McpSurface, args: Args): void {
  const site = flag(args, "site") ?? args.positional[0];
  if (surface === "data" && site)
    throw new Error("--tools data serves browser data / history; it takes no site");
}

function remoteOf(args: Args): string | undefined {
  const remote = flag(args, "remote") ?? (has(args, "http") ? undefined : flag(args, "host"));
  if (has(args, "remote") && !flag(args, "remote"))
    throw new Error("--remote needs a remote name or ws:// URL.");
  if (!has(args, "http") && has(args, "host") && !flag(args, "host"))
    throw new Error("--host needs a remote name or ws:// URL.");
  return remote;
}

function targetOptions(
  args: Args,
  remote: string | undefined,
): { host?: string; browser?: string } {
  const browser = flag(args, "browser");
  if (has(args, "browser") && !browser) throw new Error("--browser needs a profile name.");
  return {
    ...(remote ? { host: remote } : {}),
    ...(browser ? { browser } : {}),
  };
}

async function mcpCommand(args: Args): Promise<number> {
  const action = args.positional[0];
  if (action === "token") return tokenCommand(args);
  // The raw words keep `-- <command> --its-flags` and repeated --header intact.
  if (MCP_SERVER_ACTIONS.has(action ?? "")) {
    const argv = process.argv.slice(2);
    return mcpServersCommand(argv.slice(argv.indexOf("mcp") + 1));
  }
  if (action === "webmcp")
    throw new Error("WebMCP was removed: graft mcp serves stdio, or Streamable HTTP with --http.");
  const surface = surfaceOf(args);
  guardSurfaceSite(surface, args);
  const expose = validateExposeFlags(args);
  const remote = remoteOf(args);
  const site = flag(args, "site") ?? action;
  if (has(args, "http")) return httpCommand(args, surface, remote, expose, site);
  await runMcpServer(site, { surface, ...targetOptions(args, remote) });
  return 0;
}

interface ShutdownController {
  signal: AbortSignal;
  promise: Promise<void>;
  dispose(): void;
}

function createShutdownController(): ShutdownController {
  const controller = new AbortController();
  let finish: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const onSignal = () => {
    controller.abort();
    finish();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return {
    signal: controller.signal,
    promise,
    dispose: () => {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    },
  };
}

async function waitForTunnelExit(exited: Promise<void>, timeoutMs = 2_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

interface ExposureContext {
  mode: ExposeMode;
  server: HttpMcpServer;
  shutdown: ShutdownController;
  token: string;
  teardown: boolean;
}

async function startExposure(
  context: ExposureContext,
): Promise<{ tunnel?: StartedTunnel; funnelEnabled: boolean }> {
  const { mode, server, shutdown, token, teardown } = context;
  if (mode === "tunnel") {
    try {
      const tunnel = await startCloudflaredTunnel(new URL(server.url).origin, {
        signal: shutdown.signal,
        secret: token,
      });
      server.allowHost(tunnel.hostname);
      for (const line of exposeLines({ mode, mcpUrl: tunnel.mcpUrl, token })) out(line);
      return { tunnel, funnelEnabled: false };
    } catch (error) {
      if (shutdown.signal.aborted) return { funnelEnabled: false };
      throw error;
    }
  }
  try {
    const funnel = await startTailscaleFunnel(server.port, {
      signal: shutdown.signal,
      secret: token,
    });
    server.allowHost(funnel.hostname);
    for (const line of exposeLines({ mode, mcpUrl: funnel.mcpUrl, token, teardown })) out(line);
    return { funnelEnabled: true };
  } catch (error) {
    if (shutdown.signal.aborted) return { funnelEnabled: false };
    throw error;
  }
}

function printLocalInstructions(server: HttpMcpServer): void {
  if (server.authMode === "loopback-anon") {
    process.stderr.write(
      "Warning: no token is configured, so this server accepts unauthenticated loopback " +
        "requests only. Never expose it through a tunnel or on a non-loopback address: set " +
        "GRAFT_MCP_HTTP_TOKEN or run `graft mcp token create --name <client>` first.\n",
    );
    return;
  }
  out(
    "Clients send Authorization: Bearer <token> (GRAFT_MCP_HTTP_TOKEN, or a token from " +
      "`graft mcp token create --name <client>`).",
  );
}

async function cleanupHttpServer(options: {
  mode: ExposeMode | undefined;
  tunnel: StartedTunnel | undefined;
  funnelEnabled: boolean;
  server: HttpMcpServer | undefined;
  session: Awaited<ReturnType<typeof startMcpServer>>;
  shutdown: ShutdownController;
  teardown: boolean;
}): Promise<void> {
  if (options.tunnel) {
    options.tunnel.stop();
    await waitForTunnelExit(options.tunnel.exited);
  }
  if (options.mode === "funnel" && options.funnelEnabled && options.teardown) {
    const reset = await stopTailscaleFunnel();
    if (!reset)
      process.stderr.write(
        "Warning: `tailscale funnel reset` did not complete; run it manually to remove the Funnel mapping.\n",
      );
  }
  if (options.server) await options.server.close();
  await options.session.close();
  options.shutdown.dispose();
}

function parseHttpPort(args: Args): number | undefined {
  const portFlag = flag(args, "port");
  if (portFlag === undefined) return undefined;
  const port = Number(portFlag);
  if (!Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid --port: ${portFlag}`);
  return port;
}

function httpServeOptions(
  args: Args,
  port: number | undefined,
  session: Awaited<ReturnType<typeof startMcpServer>>,
) {
  return {
    ...(port === undefined ? {} : { port }),
    ...(flag(args, "host") ? { host: flag(args, "host") } : {}),
    allowedHosts: list(args, "allowed-host"),
    allowedOrigins: list(args, "allowed-origin"),
    ...(flag(args, "public-url") ? { publicUrl: flag(args, "public-url") } : {}),
    receive: (
      message: Record<string, unknown>,
      send: (reply: Record<string, unknown>) => void,
      _client: string,
      caller?: McpHttpCaller,
    ) => session.receive(message, send, caller),
  };
}

/** `graft mcp --http`: the same server state as stdio, over one Streamable HTTP endpoint. */
async function httpCommand(
  args: Args,
  surface: McpSurface,
  remote?: string,
  expose?: ExposeMode,
  site?: string,
): Promise<number> {
  const target = targetOptions(args, remote);
  const port = parseHttpPort(args);
  const mode = expose ?? validateExposeFlags(args);
  const token = mode ? await prepareExposeToken(mode) : undefined;
  let broadcast: (message: Record<string, unknown>) => void = () => undefined;
  const session = await startMcpServer(
    {
      surface,
      ...(site ? { site } : {}),
      ...target,
    },
    (message) => broadcast(message),
  );
  const shutdown = createShutdownController();
  const teardown = has(args, "teardown");
  let server: HttpMcpServer | undefined;
  let tunnel: StartedTunnel | undefined;
  let funnelEnabled = false;
  const stopOnExit = () => tunnel?.stop();
  try {
    server = await serveMcpHttp(httpServeOptions(args, port, session));
    broadcast = server.broadcast;
    out(`MCP (Streamable HTTP) at ${server.url}`);
    if (mode) {
      const exposure = await startExposure({
        mode,
        server,
        shutdown,
        token: token?.token ?? "",
        teardown,
      });
      tunnel = exposure.tunnel;
      funnelEnabled = exposure.funnelEnabled;
      if (tunnel) process.once("exit", stopOnExit);
    } else printLocalInstructions(server);
    await shutdown.promise;
  } finally {
    process.removeListener("exit", stopOnExit);
    await cleanupHttpServer({
      mode,
      tunnel,
      funnelEnabled,
      server,
      session,
      shutdown,
      teardown,
    });
  }
  return 0;
}

async function restCommand(args: Args): Promise<number> {
  const port = flag(args, "port");
  const only = args.positional[0];
  const server = await serve({
    ...(port ? { port: Number(port) } : {}),
    ...(only ? { site: siteName(only) } : {}),
    authorize: async (token) => (await verifyToken(token)) !== undefined,
  });
  out(
    only
      ? `Serving ${siteName(only)} at ${server.url}/sites/${encodeURIComponent(siteName(only))}/docs`
      : `Serving every mapped site at ${server.url}/#token=${server.token}`,
  );
  out(`Calls need the header x-site-to-api-token: ${server.token}`);
  out("Or Authorization: Bearer <token> with a client token from graft mcp token create.");
  await waitForSignal();
  await server.close();
  return 0;
}

type CompileModel = Awaited<ReturnType<typeof loadModel>>;

function compileLang(args: Args): "ts" | "py" {
  const lang = flag(args, "lang") ?? "ts";
  if (lang !== "ts" && lang !== "py") throw new Error(`Invalid --lang: ${lang} (use ts or py)`);
  return lang;
}

function compileNextLine(site: string, firstRead: string | undefined): string {
  return firstRead
    ? `graft call ${site} ${firstRead} '{}'`
    : `catalog_search {"query":"${site}"} (then run it from browser_code as site.run(name, inputs))`;
}

export interface PyCompileResult {
  status: number | null;
  error?: { code?: string };
  stderr?: string;
  stdout?: string;
}

export type PyCompileSpawn = (command: string, args: string[]) => PyCompileResult;

const defaultPySpawn: PyCompileSpawn = (command, args) =>
  spawnSync(command, args, { encoding: "utf8" }) as PyCompileResult;

/**
 * `python3 -m py_compile` over the written file, when python3 is on PATH (or --verify demands
 * it). Returns "ok" when the check ran and passed, "skipped" when python3 is absent and the
 * check was not required; a missing python3 with `required` (i.e. --verify) is an error, as
 * is any non-zero compile.
 */
export function verifyPythonFile(
  file: string,
  required: boolean,
  spawnImpl: PyCompileSpawn = defaultPySpawn,
): "ok" | "skipped" {
  const result = spawnImpl("python3", ["-m", "py_compile", file]);
  if (result.error?.code === "ENOENT") {
    if (required)
      throw new Error("--verify needs python3 on PATH to check the generated Python client");
    return "skipped";
  }
  if (result.error)
    throw new Error(
      `generated Python does not compile (${file}):\n${result.error.code ?? "python3 failed to run"}`,
    );
  if (result.status !== 0)
    throw new Error(
      `generated Python does not compile (${file}):\n${result.stderr || result.stdout || "py_compile failed"}`,
    );
  return "ok";
}

async function writePythonCompileChecked(
  model: NonNullable<CompileModel>,
  site: string,
  dir: string,
  base: string,
  verify: boolean,
): Promise<number> {
  const code = await writePythonCompile(model, site, dir, base);
  // Automatic whenever python3 is on PATH (invalid Python never ships silently); --verify
  // additionally fails when python3 is missing instead of skipping the check. The outcome is
  // reported on stderr either way, so a skipped check is never silent.
  const file = join(dir, `${base}.py`);
  const outcome = verifyPythonFile(file, verify);
  process.stderr.write(
    outcome === "ok"
      ? `Python compile check passed (${file}).\n`
      : "Python compile check skipped (no python3 on PATH).\n",
  );
  return code;
}

/** The site's model, learning it first when it is not mapped yet. */
async function loadCompileModel(
  args: Args,
  map: Command | undefined,
  input: string,
  site: string,
): Promise<NonNullable<CompileModel> | number> {
  let model = await loadModel(site);
  if (!model && !(await loadFlows(site)).exchanges.length) {
    if (!map) throw new Error(`${site} is not mapped. Map it first: graft map ${input}`);
    process.stderr.write(`Learning ${site}: use the page, recording stops when it goes quiet.\n`);
    const url = /^https?:\/\//.test(input) ? input : `https://${input}`;
    const code = await map.run({
      positional: [url],
      flags: { "until-idle": flag(args, "until-idle") ?? "15", "no-build": true },
    });
    if (code !== 0) return code;
  }
  if (!model || has(args, "rebuild")) model = (await rebuild(site)).model;
  return model as NonNullable<CompileModel>;
}

async function writePythonCompile(
  model: NonNullable<CompileModel>,
  site: string,
  dir: string,
  base: string,
): Promise<number> {
  const client = generatePythonClient(model);
  await writeFile(join(dir, `${base}.py`), client.source);
  process.stderr.write(
    `Wrote ${join(dir, `${base}.py`)} (${model.operations.length} operations). ` +
      "It calls graft auth-proxy (GRAFT_AUTH_PROXY_URL, default http://127.0.0.1:4792) " +
      "with GRAFT_TOKEN from graft mcp token create; no secret is embedded.\n",
  );
  out(compileNextLine(site, client.firstRead));
  return 0;
}

/** Learn (when not mapped yet) → model-free build → a standalone typed client in the repo. */
async function compileCommand(args: Args, map: Command | undefined): Promise<number> {
  const input = args.positional[0];
  if (!input) throw new Error("Usage: graft compile <url|site> [--lang ts|py] [--out src/gen]");
  const lang = compileLang(args);
  if (lang !== "py" && has(args, "verify"))
    throw new Error("--verify only applies to --lang py (it runs python3 -m py_compile)");
  const site = siteName(input);
  const loaded = await loadCompileModel(args, map, input, site);
  if (typeof loaded === "number") return loaded;
  const model = loaded;
  const dir = resolve(flag(args, "out") ?? join("src", "gen"));
  const base = site.replace(/[^\w.-]/g, "_");
  await mkdir(dir, { recursive: true });
  if (lang === "py") return writePythonCompileChecked(model, site, dir, base, has(args, "verify"));
  const client = generateStandaloneClient(model);
  await writeFile(join(dir, `${base}.ts`), client.source);
  await writeFile(join(dir, `${base}.d.ts`), client.declarations);
  process.stderr.write(
    `Wrote ${join(dir, `${base}.ts`)} and ${base}.d.ts (${model.operations.length} operations). ` +
      "It calls graft rest with GRAFT_TOKEN from graft mcp token create.\n",
  );
  out(compileNextLine(site, client.firstRead));
  return 0;
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

export function mcpCommands(map: Command | undefined): Command[] {
  return [
    {
      name: "mcp",
      group: "Connect",
      summary:
        "Graft as an MCP server (stdio or Streamable HTTP), or the MCP servers browser_code can call",
      help: `Usage: graft mcp [--site <domain>] [--tools code|legacy|full|data|mapped]
       graft mcp --site <domain> [--host <remote>] [--remote <name|url>] [--browser <profile>]
       graft mcp --http [--site <domain>] [--port 4790] [--host 127.0.0.1] [--allowed-host <h,h>] [--allowed-origin <o,o>] [--public-url <url>] [--remote <name|url>] [--browser <profile>]
       graft mcp --http --tunnel [--site <domain>] [--port 4790] [--remote <name|url>]
       graft mcp --http --funnel [--site <domain>] [--teardown] [--port 4790] [--remote <name|url>]
       graft mcp token create|list|revoke --name <client>

Without a site: Graft for another agent, over stdio, or over Streamable HTTP with --http (one
/mcp endpoint for ChatGPT, Claude and other web clients; see docs/web-mcp.md and
docs/remote-mcp.md). --tunnel adds a one-command ephemeral public https://<random>.trycloudflare.com/mcp
URL (cloudflared quick tunnel, no account or domain; stops on exit or Ctrl-C) and prints a
bearer token. --funnel adds a one-command permanent https://<node>.<tailnet>.ts.net/mcp URL via
Tailscale Funnel (persistent after exit; --teardown removes it on exit) and prints a bearer
token. Both require --http, cannot be combined, and always use a bearer token (GRAFT_MCP_HTTP_TOKEN
or a generated per-client token). The default surface (--tools code) is strictly browser_code,
which runs JavaScript in the user's Chrome to completion (a cell that needs the user waits in
Chrome until they finish), and catalog_search, which finds a mapped operation or saved ability to
call from code. send_feedback is on the full surface only. The mapped surface (--mapped-read or
--tools mapped) lists and runs only the mapped read operations granted to this server's trusted
principal (GRAFT_GRANT_PRINCIPAL, grant-principal.json beside the grant store, or GRAFT_GRANT_USER;
never a caller argument) via graft permissions grant mapped --site <host> --op <operation>, with
each grant's parameter bounds enforced, and no browser tool at all.

${mcpToolDocs()}

With a site (--site <domain>, or the positional site form): a focused integration server for that one mapped site only. It
lists that site's operations and saved abilities as short, deterministic, typed MCP tools -- no browser_code,
no catalog_search and no other site's tools or resources -- and fails cleanly if the site is unmapped or has no
operations/abilities. It works over stdio and with --http/--tunnel/--funnel and the same OAuth/token/remote-profile
flows; every call goes through the same mapped authorization, blocked-site gate, confirmation/task, receipt and
redaction paths as the full surface. Mapped operation tools accept the optional shape argument to project the answer
through a saved output shape (graft sites shape set/get/list/delete; graft call --shape). --http needs Authorization: Bearer <token> on every request: the
GRAFT_MCP_HTTP_TOKEN environment secret or a per-client token from graft mcp token create. With
no token configured it serves loopback requests only and refuses any non-loopback bind. Remote
clients can also sign in with OAuth 2.0 + PKCE (discovery at /.well-known/oauth-protected-resource
and /.well-known/oauth-authorization-server, local consent at /oauth/authorize); --public-url or
GRAFT_MCP_PUBLIC_URL sets the public origin advertised behind a reverse proxy. Tokens are also for
graft rest and compiled clients. --host (stdio) or --remote names a remote Graft
daemon added with graft remote add, or a ws:// URL; its token comes from the remote config or env.
--browser pins every browser tool call to that exact authorized Chrome profile; an unauthorized
or offline profile fails closed instead of falling back to another account.

${MCP_SERVERS_HELP}`,
      run: mcpCommand,
    },
    {
      name: "rest",
      group: "Connect",
      summary: "local REST API for every mapped site, on 127.0.0.1, with client tokens",
      help: `Usage: graft rest [site] [--port <n>]

POST /sites/<site>/ops/<operationId> calls an operation as the user. Calls need the token it
prints (header x-site-to-api-token) or a client token from graft mcp token create (Authorization:
Bearer). Clients from graft compile call http://127.0.0.1:4791 by default: graft rest --port 4791.`,
      run: restCommand,
    },
    {
      name: "compile",
      group: "Program",
      summary: "turn a site into a zero-dependency typed client in your repo",
      help: `Usage: graft compile <url|site> [--lang ts|py] [--out src/gen] [--rebuild] [--verify] [--until-idle <s>]

Learns the site when it is not mapped yet (you use the page while Graft records), builds it
with no model, and writes <site>.ts and <site>.d.ts: typed methods, async iterators for
paginated operations, and NOT_PROVEN for writes the page has not proven. The client calls
graft rest (--port 4791, or GRAFT_REST_URL) with GRAFT_TOKEN. Prints one runnable next line.
--lang py instead writes <site>.py: a zero-dependency Python 3 client (stdlib urllib, TypedDict
params/responses) that calls graft auth-proxy (GRAFT_AUTH_PROXY_URL, GRAFT_TOKEN) through your
signed-in Chrome; no secret is embedded in the generated file. The written file is checked with
\`python3 -m py_compile\` whenever python3 is on PATH, so invalid Python never ships; --verify makes
a missing python3 an error instead of a skipped check.`,
      run: (args) => compileCommand(args, map),
    },
  ];
}
