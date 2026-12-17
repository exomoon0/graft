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
import { serveMcpHttp } from "./mcp-http.js";
import { MCP_SERVER_ACTIONS, MCP_SERVERS_HELP, mcpServersCommand } from "./mcp-servers-cmd.js";
import { createToken, readTokens, revokeToken, verifyToken } from "./mcp-tokens.js";

// `graft mcp` (stdio, or Streamable HTTP with --http: code, full or read-only memory surface),
// its per-client tokens for the HTTP and `graft rest` servers, and `graft compile`.

const out = (line: string) => process.stdout.write(`${line}\n`);

function surfaceOf(args: Args): McpSurface {
  const requested =
    has(args, "mapped-read") || has(args, "mapped")
      ? "mapped"
      : has(args, "memory")
        ? "memory"
        : (flag(args, "tools") ?? flag(args, "surface") ?? "code");
  const surface = requested === "all" ? "full" : requested === "legacy" ? "five" : requested;
  if (!["code", "five", "full", "memory", "mapped"].includes(surface))
    throw new Error(
      "--tools is code, five, all, memory or mapped (--surface takes the same values; --mapped-read selects mapped)",
    );
  return surface as McpSurface;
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
  if (surface === "memory" && site)
    throw new Error("--memory serves the browser's own memory; it takes no site");
  if (surface === "mapped" && site)
    throw new Error(
      "--mapped-read serves only operations granted with graft permissions grant mapped; it takes no site",
    );
}

async function mcpCommand(args: Args): Promise<number> {
  if (args.positional[0] === "token") return tokenCommand(args);
  // The raw words keep `-- <command> --its-flags` and repeated --header intact.
  if (MCP_SERVER_ACTIONS.has(args.positional[0] ?? "")) {
    const argv = process.argv.slice(2);
    return mcpServersCommand(argv.slice(argv.indexOf("mcp") + 1));
  }
  const surface = surfaceOf(args);
  guardSurfaceSite(surface, args);
  if (args.positional[0] === "webmcp")
    throw new Error("WebMCP was removed: graft mcp serves stdio, or Streamable HTTP with --http.");
  const remote = flag(args, "remote") ?? (has(args, "http") ? undefined : flag(args, "host"));
  if (has(args, "remote") && !remote) throw new Error("--remote needs a remote name or ws:// URL.");
  if (has(args, "http")) return httpCommand(args, surface, remote);
  await runMcpServer(flag(args, "site") ?? args.positional[0], {
    surface,
    ...(remote ? { host: remote } : {}),
  });
  return 0;
}

/** `graft mcp --http`: the same server state as stdio, over one Streamable HTTP endpoint. */
async function httpCommand(args: Args, surface: McpSurface, remote?: string): Promise<number> {
  if (flag(args, "site") ?? args.positional[0])
    throw new Error("--http serves Graft itself; a site argument is only for the stdio server");
  const portFlag = flag(args, "port");
  const port = portFlag === undefined ? undefined : Number(portFlag);
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65_535))
    throw new Error(`Invalid --port: ${portFlag}`);
  let broadcast: (message: Record<string, unknown>) => void = () => undefined;
  const session = await startMcpServer(
    { surface, ...(remote ? { host: remote } : {}) },
    (message) => broadcast(message),
  );
  try {
    const server = await serveMcpHttp({
      ...(port === undefined ? {} : { port }),
      ...(flag(args, "host") ? { host: flag(args, "host") } : {}),
      allowedHosts: list(args, "allowed-host"),
      allowedOrigins: list(args, "allowed-origin"),
      receive: (message, send) => session.receive(message, send),
    });
    broadcast = server.broadcast;
    out(`MCP (Streamable HTTP) at ${server.url}`);
    if (server.authMode === "loopback-anon") {
      process.stderr.write(
        "Warning: no token is configured, so this server accepts unauthenticated loopback " +
          "requests only. Never expose it through a tunnel or on a non-loopback address: set " +
          "GRAFT_MCP_HTTP_TOKEN or run `graft mcp token create --name <client>` first.\n",
      );
    } else {
      out(
        "Clients send Authorization: Bearer <token> (GRAFT_MCP_HTTP_TOKEN, or a token from " +
          "`graft mcp token create --name <client>`).",
      );
    }
    await waitForSignal();
    await server.close();
  } finally {
    await session.close();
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
      group: "Browser",
      summary:
        "Graft as an MCP server (stdio or Streamable HTTP), or the MCP servers browser_code can call",
      help: `Usage: graft mcp [site] [--tools code|five|all|memory|mapped]
       graft mcp [--host <remote>] [--remote <name|url>]
       graft mcp --http [--port 4790] [--host 127.0.0.1] [--allowed-host <h,h>] [--allowed-origin <o,o>] [--remote <name|url>]
       graft mcp token create|list|revoke --name <client>

Without a site: Graft for another agent, over stdio, or over Streamable HTTP with --http (one
/mcp endpoint for ChatGPT, Claude and other web clients; see docs/web-mcp.md). The default surface (--tools code) is two
tools: browser_code, which runs JavaScript in the user's Chrome to completion (a cell that needs
the user waits in Chrome until they finish), and catalog_search, which finds a mapped operation
or saved ability to call from code. --tools five is the older surface (browser_code, graft_find,
graft_call); --tools all (same as --surface full) lists every browser tool and one tool per
mapped operation too. --memory (same as --tools memory) is read-only: it lists only
memory_lookup (open tabs, history, bookmarks, downloads, top sites), memory_top and
memory_saved_sites, with no tool that opens, clicks, types or runs page code. --mapped-read (same
as --tools mapped) is the restricted mapped-read surface: it lists and runs only the mapped read
operations granted to this server's trusted principal (GRAFT_GRANT_PRINCIPAL, grant-principal.json
beside the grant store, or GRAFT_GRANT_USER; never a caller argument) via graft permissions grant
mapped --site <host> --op <operation>, with each grant's parameter bounds enforced, and no browser
tool at all. With a site: that
site's operations as MCP tools. --http needs Authorization: Bearer <token> on every request: the
GRAFT_MCP_HTTP_TOKEN environment secret or a per-client token from graft mcp token create. With
no token configured it serves loopback requests only and refuses any non-loopback bind. Tokens
are also for graft rest and compiled clients. --host (stdio) or --remote names a remote Graft
daemon added with graft remote add, or a ws:// URL; its token comes from the remote config or env.

${MCP_SERVERS_HELP}`,
      run: mcpCommand,
    },
    {
      name: "rest",
      group: "Browser",
      summary: "local REST API for every mapped site, on 127.0.0.1, with client tokens",
      help: `Usage: graft rest [site] [--port <n>]

POST /sites/<site>/ops/<operationId> calls an operation as the user. Calls need the token it
prints (header x-site-to-api-token) or a client token from graft mcp token create (Authorization:
Bearer). Clients from graft compile call http://127.0.0.1:4791 by default: graft rest --port 4791.`,
      run: restCommand,
    },
    {
      name: "compile",
      group: "Browser",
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
