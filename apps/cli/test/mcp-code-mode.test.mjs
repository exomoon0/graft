// The Code Mode default surface: browser_code, catalog_search and send_feedback, the older five behind --tools
// five, its footprint gate, parking a cell on a hand-off and resuming it with browser_code
// {resume}, per-client tokens, and the stdio surfaces (WebMCP still refused; Streamable HTTP
// is covered by mcp-http.test.mjs).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
/* global AbortController */
import { fileURLToPath } from "node:url";
import {
  CODE_SURFACE_TOOLS,
  LEGACY_SURFACE_TOOLS,
  ParkingLot,
  pausedLine,
  pendingHandoff,
  pollHandoff,
  runParkableCell,
} from "../dist/mcp-code-mode.js";
import { codeSurfaceCall } from "../dist/mcp-code-tools.js";
import {
  createToken,
  readTokens,
  requestToken,
  revokeToken,
  verifyToken,
} from "../dist/mcp-tokens.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const CODE = ["browser_code", "catalog_search", "send_feedback"];
const FIVE = ["browser_code", "graft_find", "graft_call", "graft_resume", "graft_run"];
const BUDGET = 3.5 * 1024;

function listTools(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "mcp", ...args], {
      stdio: ["pipe", "pipe", "inherit"],
      env: {
        ...process.env,
        GRAFT_DATA_DIR: join(tmpdir(), "graft-code-mcp-" + process.pid),
        SITE_TO_API_HOME: join(tmpdir(), "graft-code-mcp-sites-" + process.pid),
      },
    });
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      child.kill();
      resolve(JSON.parse(buffer.slice(0, index)).result.tools);
    });
    child.on("error", reject);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
  });
}

test("default tools/list is exactly browser_code, catalog_search and send_feedback, within 3.5 KB", async () => {
  const tools = await listTools([]);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    CODE,
  );
  const bytes = Buffer.byteLength(JSON.stringify(tools));
  assert.ok(bytes <= BUDGET, `tools/list is ${bytes} bytes, over ${BUDGET}`);
  assert.ok(Buffer.byteLength(JSON.stringify(CODE_SURFACE_TOOLS)) <= BUDGET);
});

test("--tools five serves the older five-tool surface and --tools all is the full one", async () => {
  const explicit = await listTools(["--tools", "code"]);
  assert.deepEqual(
    explicit.map((tool) => tool.name),
    CODE,
    "--tools code is the default surface",
  );
  const five = await listTools(["--tools", "five"]);
  assert.deepEqual(
    five.map((tool) => tool.name),
    FIVE,
    "--tools five keeps the older surface reachable",
  );
  assert.ok(Buffer.byteLength(JSON.stringify(LEGACY_SURFACE_TOOLS)) <= BUDGET);
  const all = await listTools(["--tools", "all"]);
  const full = await listTools(["--surface", "full"]);
  assert.deepEqual(
    all.map((tool) => tool.name),
    full.map((tool) => tool.name),
    "--tools all and --surface full list the same tools",
  );
});

test("graft mcp keeps its stdio surfaces and still refuses the removed WebMCP one", async () => {
  const full = await listTools(["--surface", "full"]);
  assert.ok(full.length > FIVE.length, "--surface full lists every chat and mapped tool");
  const memory = await listTools(["--memory"]);
  assert.deepEqual(
    memory.map((tool) => tool.name),
    ["memory_lookup", "memory_top", "memory_saved_sites"],
  );
  for (const flag of [["webmcp"]]) {
    const { status, stderr } = spawnSync(process.execPath, [cli, "mcp", ...flag], {
      encoding: "utf8",
      input: "",
    });
    assert.notEqual(status, 0, `${flag.join(" ")} is refused`);
    assert.match(stderr, /removed/);
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

test("a cell blocked on a hand-off returns Paused; graft_resume returns its value", async () => {
  const lot = new ParkingLot();
  const cell = deferred();
  const result = await runParkableCell(lot, {
    run: () => cell.promise,
    watchHandoff: async () => ({
      why: "Touch ID for checkout",
      kind: "auth",
      tab: "t7",
      title: "Pay",
    }),
  });
  const [first, ...rest] = result.content[0].text.split("\n");
  assert.equal(first, "paused · waiting for you in Chrome: Touch ID for checkout");
  const paused = JSON.parse(rest.join("\n"));
  assert.equal(paused.status, "paused");
  assert.match(paused.handle, /^h_[0-9a-f]{32}$/);
  assert.deepEqual(paused.where, { tab: "t7", title: "Pay" });
  assert.equal(result.isError, false);
  // Still waiting: the same Paused comes back.
  const again = await lot.resume(paused.handle, 20);
  assert.equal(again.structuredContent.handle, paused.handle);
  cell.resolve({ content: [{ type: "text", text: "200 rows" }], isError: false });
  const done = await lot.resume(paused.handle, 1000);
  assert.equal(done.content[0].text, "200 rows");
  const gone = await lot.resume(paused.handle, 0);
  assert.equal(gone.isError, true);
});

test("a cell that finishes first never parks", async () => {
  const lot = new ParkingLot();
  const result = await runParkableCell(lot, {
    run: async () => ({ content: [{ type: "text", text: "ok" }] }),
    watchHandoff: (signal) =>
      new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined))),
  });
  assert.equal(result.content[0].text, "ok");
});

test("browser_code {resume} continues a parked cell on the one-tool surface", async () => {
  const lot = new ParkingLot();
  const cell = deferred();
  const paused = lot.park(cell.promise, { why: "Touch ID for checkout" });
  assert.deepEqual(paused.resumeCall, {
    tool: "browser_code",
    arguments: { resume: paused.handle },
  });
  cell.resolve({ content: [{ type: "text", text: "200 rows" }], isError: false });
  const deps = {
    graft: async () => {
      throw new Error("no daemon needed to resume a parked cell");
    },
    parking: lot,
    catalog: () => [],
    catalogReady: async () => {},
    session: "test",
    runs: new Map(),
    startRun: async () => ({ runId: "r1" }),
    callChat: async () => {
      throw new Error("no chat needed to resume a parked cell");
    },
  };
  const done = await codeSurfaceCall("browser_code", { resume: paused.handle }, deps);
  assert.equal(done.content[0].text, "200 rows");
  const refused = await codeSurfaceCall("browser_code", {}, deps);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /needs \{code\} or \{resume/);
});

test("a task-augmented cell goes input_required while parked and back to working", async () => {
  const lot = new ParkingLot();
  const cell = deferred();
  const cleared = deferred();
  const seen = [];
  let watched = 0;
  const running = runParkableCell(
    lot,
    {
      run: () => cell.promise,
      watchHandoff: async (signal) => {
        if (watched++ === 0) return { why: "Bank OTP" };
        return new Promise((resolve) => signal.addEventListener("abort", () => resolve(undefined)));
      },
      watchCleared: () => cleared.promise,
    },
    { onPause: (message) => seen.push(message), onResume: () => seen.push("resumed") },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, [pausedLine("Bank OTP")]);
  cleared.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, [pausedLine("Bank OTP"), "resumed"]);
  cell.resolve({ content: [{ type: "text", text: "done" }] });
  assert.equal((await running).content[0].text, "done");
});

test("pendingHandoff and pollHandoff read the tab listing", async () => {
  assert.equal(pendingHandoff([{ title: "x" }]), undefined);
  assert.deepEqual(
    pendingHandoff([{ target: { tabId: 3 }, title: "Bank", handoff: { message: "OTP" } }]),
    { why: "OTP", tab: "t3", title: "Bank" },
  );
  let calls = 0;
  const list = async () => (++calls < 3 ? [] : [{ handoff: { message: "Passkey" } }]);
  const found = await pollHandoff(list, new AbortController().signal, { everyMs: 1, firstMs: 1 });
  assert.equal(found.why, "Passkey");
});

test("a hand-off counts by ownership first: another client's never pauses this cell", () => {
  const theirs = { mine: false, title: "B", handoff: { message: "B login", startedAt: 5_000 } };
  const ours = { mine: true, title: "A", handoff: { message: "A login", startedAt: 100 } };
  // Client B raised a hand-off mid-cell (after `since`) on its own tab: not ours.
  assert.equal(pendingHandoff([theirs], 1_000), undefined);
  // Ours counts even if it started before `since` (e.g. a cell in this session raised it).
  assert.equal(pendingHandoff([theirs, ours], 1_000)?.why, "A login");
  // No ownership field: `since` is the fallback.
  assert.equal(pendingHandoff([{ handoff: { message: "old", startedAt: 100 } }], 1_000), undefined);
  assert.equal(
    pendingHandoff([{ handoff: { message: "new", startedAt: 2_000 } }], 1_000)?.why,
    "new",
  );
});

function codeSurfaceDeps(catalog = []) {
  return {
    graft: async () => {
      throw new Error("no daemon needed here");
    },
    parking: new ParkingLot(),
    catalog: () => catalog,
    catalogReady: async () => {},
    session: "test",
    runs: new Map(),
    startRun: async () => ({ runId: "r1" }),
    callChat: async () => {
      throw new Error("no chat needed here");
    },
  };
}

const LAMP_TOOL = {
  name: "site__example_com__searchLamps",
  site: "example.com",
  kind: "operation",
  id: "searchLamps",
  effect: "read",
  description: "Search lamps (read).",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  annotations: { readOnlyHint: true, destructiveHint: false },
};

test("catalog_search works on the code surface (the default MCP surface)", async () => {
  const found = await codeSurfaceCall(
    "catalog_search",
    { query: "lamps" },
    codeSurfaceDeps([LAMP_TOOL]),
  );
  assert.equal(found.isError, false, found.content?.[0]?.text);
  const matches = JSON.parse(found.content[0].text);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].name, "site__example_com__searchLamps");
  assert.equal(matches[0].effect, "read");
  assert.deepEqual(matches[0].inputSchema.properties.q, LAMP_TOOL.inputSchema.properties.q);
  assert.equal(matches[0].inputSchema.properties.intent.type, "string");
  assert.ok(!(matches[0].inputSchema.required ?? []).includes("intent"));
});

test("every tool advertised on the code and five surfaces is routable from codeSurfaceCall", async () => {
  const deps = codeSurfaceDeps([LAMP_TOOL]);
  const advertised = [
    ...new Set([...CODE_SURFACE_TOOLS, ...LEGACY_SURFACE_TOOLS].map((tool) => tool.name)),
  ];
  assert.ok(advertised.includes("catalog_search"), "the advertised list includes catalog_search");
  for (const name of advertised) {
    const args = name === "catalog_search" || name === "graft_find" ? { query: "lamps" } : {};
    const result = await codeSurfaceCall(name, args, deps);
    const text = result?.content?.[0]?.text ?? "";
    assert.notEqual(
      text,
      `Unknown tool ${name}`,
      `${name} is advertised on the code/five surface but codeSurfaceCall cannot route it`,
    );
  }
});

test("client tokens: hashed at rest in a 0600 file, verified, revoked", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "graft-tokens-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = await createToken("agent-one", dir);
  assert.match(token, /^graft_mcp_/);
  const saved = await readTokens(dir);
  assert.equal(saved.length, 1);
  assert.ok(!JSON.stringify(saved).includes(token), "the token itself is never stored");
  if (process.platform !== "win32") {
    assert.equal((await stat(join(dir, "mcp-tokens.json"))).mode & 0o777, 0o600);
  }
  assert.equal(await verifyToken(token, dir), "agent-one");
  assert.equal(await verifyToken(token + "x", dir), undefined);
  assert.equal(await verifyToken("nope", dir), undefined);
  assert.equal(requestToken({ authorization: `Bearer ${token}` }), token);
  assert.equal(requestToken({ "x-graft-token": token }), token);
  assert.equal(await revokeToken("agent-one", dir), true);
  assert.equal(await verifyToken(token, dir), undefined);
});
