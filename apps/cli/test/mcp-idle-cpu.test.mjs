// Idle CPU regression: `graft mcp --tools code` with no daemon running must not burn CPU on
// timers. The catalog and skills watchers used to re-read and re-hash every learned site every
// 5 s, which with a real registry cost a large share of a core around the clock. This spawns
// the real server over a registry big enough to make one old-style poll cycle expensive,
// settles past startup, then measures the child's own utime+stime over a 10 s idle window.
//
// The assertion is relative to same-window controls, not an absolute CPU budget. An absolute
// "< 0.3 s over 10 s" budget flaked on shared runners: the settle is wall-clock, so under load
// the first catalog priming scan and the skills watcher's initial check are still running when
// it expires and their CPU lands in the measured window (measured at ~1.4 s under heavy
// induced load, then exactly 0 in the next window), failing a healthy server at 0.31–0.61 s
// while quiet machines and CI passed. So startup work is absorbed by a discarded idle window
// plus a short quiet check before measuring, and the measured window is judged against an
// idle control process (what a settled Node process burns) and a busy-loop control (what one
// core can earn under the contention actually present). The 5 s-poll regression burns
// 1.1–2.8 s per window here in every window — quiet or loaded — so it still fails both
// relative checks by a wide margin.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** The child's summed user+system CPU seconds: /proc on Linux, ps elsewhere. */
async function cpuSeconds(pid) {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    const { stdout } = await run("ps", ["-o", "cputime=", "-p", String(pid)]);
    const parts = stdout.trim().split(/[:.]/).map(Number);
    const [seconds, fraction] = parts.slice(-2);
    return seconds + (fraction ?? 0) / 100;
  }
}

/** A same-runtime process that only waits on a timer: the settled-idle baseline. */
function idleControlProcess() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
}

/** A process that burns its whole core: what one core earns under the present load. */
function busyControlProcess() {
  return spawn(process.execPath, ["-e", "for (;;) {}"], { stdio: "ignore" });
}

function operation(index, site) {
  return {
    id: `getItem${index}`,
    summary: `Get item ${index} from ${site}`,
    description: `Fetch item ${index} on ${site}`,
    method: "GET",
    origin: `https://${site}`,
    path: `/api/items/${index}`,
    kind: "rest",
    params: [{ name: "q", in: "query", type: "string" }],
    responses: { 200: { mime: "application/json" } },
    role: "read",
    security: [],
    dependencies: [],
    confidence: 1,
    bucket: "high",
    flags: [],
    sampleCount: 1,
    sources: [],
    pageUrls: [],
    samples: [],
  };
}

/** A registry of SITES learned sites whose files make one full catalog+skills rescan slow. */
async function fakeRegistry(home) {
  const root = join(home, "site-to-api", "sites");
  for (let s = 0; s < 60; s++) {
    const site = `site${s}.example.com`;
    const dir = join(root, site);
    await mkdir(join(dir, "abilities"), { recursive: true });
    const operations = Array.from({ length: 80 }, (_, i) => operation(i, site));
    const model = {
      version: 1,
      site,
      title: site,
      generatedAt: new Date().toISOString(),
      origins: [`https://${site}`],
      security: [],
      operations,
      pages: [],
      channels: [],
      components: {},
      noise: [],
      stats: { exchanges: 80, kept: 80, captures: [] },
    };
    await writeFile(join(dir, "model.json"), JSON.stringify(model));
    await writeFile(join(dir, "SKILL.md"), `# ${site}\n\n${"skill body text ".repeat(2000)}\n`);
    await writeFile(
      join(dir, "api.json"),
      JSON.stringify({ compiledAt: new Date().toISOString(), ops: [] }),
    );
    for (let a = 0; a < 5; a++)
      await writeFile(
        join(dir, "abilities", `ability${a}.json`),
        JSON.stringify({ name: `ability${a}`, description: `Ability ${a} on ${site}` }),
      );
  }
}

test("graft mcp idles near zero CPU with no daemon and a large registry", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "graft-mcp-idle-"));
  await fakeRegistry(home);
  const env = {
    ...process.env,
    GRAFT_DATA_DIR: join(home, "data"),
    SITE_TO_API_HOME: join(home, "site-to-api"),
  };
  delete env.GRAFT_CATALOG_POLL_MS;
  const child = spawn(process.execPath, [cli, "mcp", "--tools", "code"], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  const idleControl = idleControlProcess();
  t.after(async () => {
    child.kill("SIGKILL");
    idleControl.kill("SIGKILL");
    await rm(home, { recursive: true, force: true });
  });
  const started = Date.now();
  let buffer = "";
  const replies = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      replies.push(JSON.parse(buffer.slice(0, index)));
      buffer = buffer.slice(index + 1);
    }
  });
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "probe", version: "0" },
      },
    }) + "\n",
  );
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n",
  );
  while (!replies.some((reply) => reply.id === 2)) await sleep(50);
  assert.deepEqual(
    replies.find((reply) => reply.id === 2).result.tools.map((tool) => tool.name),
    ["browser_code", "catalog_search", "send_feedback", "graft_requests"],
  );
  // Settle past startup, the first catalog priming scan and early garbage collection.
  const settled = 13_000 - (Date.now() - started);
  if (settled > 0) await sleep(settled);
  // Absorb startup spillover the wall-clock settle cannot see: on a loaded machine the priming
  // scan and the skills watcher's first check finish well past 13 s, and their CPU would land
  // in the measured window. One discarded window, then a capped wait for a quiet slice; a
  // server that resumed the old 5 s rescans never goes quiet, and the measured window below
  // still catches it.
  await sleep(10_000);
  for (let waited = 0; waited < 20_000; waited += 2_000) {
    const sliceStart = await cpuSeconds(child.pid);
    await sleep(2_000);
    if ((await cpuSeconds(child.pid)) - sliceStart < 0.05) break;
  }
  // Same-window controls: the idle process prices "settled" on this machine right now, and
  // the busy process prices one core under the contention actually present (far under the
  // 10 s wall window when the box is oversubscribed), so neither check needs an absolute
  // machine-speed assumption.
  const busyControl = busyControlProcess();
  const idleBefore = await cpuSeconds(idleControl.pid);
  const busyBefore = await cpuSeconds(busyControl.pid);
  const before = await cpuSeconds(child.pid);
  await sleep(10_000);
  const idleCpu = (await cpuSeconds(child.pid)) - before;
  const idleBaseline = (await cpuSeconds(idleControl.pid)) - idleBefore;
  const busyCpu = (await cpuSeconds(busyControl.pid)) - busyBefore;
  busyControl.kill("SIGKILL");
  const excess = idleCpu - idleBaseline;
  const atLoad = loadavg()[0].toFixed(2);
  assert.ok(
    excess < 0.3,
    `idle CPU over 10 s was ${idleCpu.toFixed(3)} s (${excess.toFixed(3)} s over the idle ` +
      `control's ${idleBaseline.toFixed(3)} s, busy control earned ${busyCpu.toFixed(3)} s, ` +
      `loadavg ${atLoad}; the 5 s rescans burn 1.1–2.8 s here)`,
  );
  assert.ok(
    busyCpu < 0.5 || idleCpu / busyCpu < 0.05,
    `idle CPU over 10 s was ${idleCpu.toFixed(3)} s, ${(100 * (idleCpu / busyCpu)).toFixed(1)}% ` +
      `of the ${busyCpu.toFixed(3)} s a busy control earned in the same window ` +
      `(loadavg ${atLoad}); the 5 s rescans burn 1.1–2.8 s here`,
  );
  assert.equal(child.exitCode, null, "the server is still running after the idle window");
  child.stdin.write(
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }) + "\n",
  );
  while (!replies.some((reply) => reply.id === 3)) await sleep(50);
});
