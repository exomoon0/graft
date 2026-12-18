// The clean local utilities through the CLI command layer and the public SDK: HTTP cache,
// lease queue, HTTP/2 diff poller, bundle-diff radar and x-ray extract/export. Pure node:
// loopback fixtures and temp files only; no Chrome, daemon or real Graft install involved.
import assert from "node:assert/strict";
import { createServer as createHttpServer } from "node:http";
import * as http2 from "node:http2";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { DaemonHost } from "../dist/host.js";
import { graftCommands } from "../dist/commands.js";
import { runBundleDiff } from "../dist/bundle-diff-cmd.js";
import { runCache } from "../dist/cache-cmd.js";
import { runPoll } from "../dist/poll-cmd.js";
import { runQueue } from "../dist/queue-cmd.js";
import { runXray } from "../dist/xray-cmd.js";
import {
  BundleDiffRadar,
  FastPoller,
  HttpCache,
  LeaseQueue,
  XrayInspector,
  exportXrayRecords,
  parseXrayConfig,
} from "../dist/sdk.js";

function args(argv) {
  return parseArgs(argv);
}

function capture() {
  const state = { stdout: "", stderr: "" };
  return {
    state,
    deps: {
      stdout: (text) => (state.stdout += text),
      stderr: (text) => (state.stderr += text),
    },
  };
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

test("sdk exports all five utilities", () => {
  assert.equal(typeof HttpCache, "function");
  assert.equal(typeof LeaseQueue, "function");
  assert.equal(typeof FastPoller, "function");
  assert.equal(typeof BundleDiffRadar, "function");
  assert.equal(typeof XrayInspector, "function");
  assert.equal(typeof parseXrayConfig, "function");
  assert.equal(typeof exportXrayRecords, "function");
});

test("cache CLI fetches, caches, lists, cleans and clears", async (t) => {
  const dir = tempDir(t, "graft-utils-cli-cache-");
  const path = join(dir, "cache.sqlite");
  let hits = 0;
  const server = createHttpServer((request, response) => {
    hits += 1;
    response.writeHead(200, { "content-type": "application/json", "cache-control": "max-age=60" });
    response.end(JSON.stringify({ value: hits }));
  });
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}/data`;
  try {
    const first = capture();
    assert.equal(await runCache(args(["fetch", url, "--path", path, "--json"]), first.deps), 0);
    const firstJson = JSON.parse(first.state.stdout);
    assert.equal(firstJson.fromCache, false);
    assert.equal(firstJson.body, JSON.stringify({ value: 1 }));
    const second = capture();
    assert.equal(await runCache(args(["fetch", url, "--path", path, "--json"]), second.deps), 0);
    assert.equal(JSON.parse(second.state.stdout).fromCache, true);
    assert.equal(hits, 1);
    const stats = capture();
    assert.equal(await runCache(args(["stats", "--path", path, "--json"]), stats.deps), 0);
    assert.equal(JSON.parse(stats.state.stdout).entries, 1);
    const entries = capture();
    assert.equal(
      await runCache(args(["entries", "--path", path, "--url", url, "--json"]), entries.deps),
      0,
    );
    assert.equal(JSON.parse(entries.state.stdout).length, 1);
    const cleared = capture();
    assert.equal(await runCache(args(["clear", "--path", path, "--json"]), cleared.deps), 0);
    assert.equal(JSON.parse(cleared.state.stdout).removed, 1);
  } finally {
    await closeServer(server);
  }
});

test("queue CLI enqueues, claims, heartbeats, completes and reports stats", async (t) => {
  const dir = tempDir(t, "graft-utils-cli-queue-");
  const path = join(dir, "jobs.sqlite");
  const enqueued = capture();
  assert.equal(
    await runQueue(
      args([
        "enqueue",
        "drain",
        "--path",
        path,
        "--payload",
        '{"page":1}',
        "--dedupe-key",
        "k",
        "--json",
      ]),
      enqueued.deps,
    ),
    0,
  );
  const job = JSON.parse(enqueued.state.stdout).job;
  assert.equal(job.status, "queued");
  const claimed = capture();
  assert.equal(
    await runQueue(args(["claim", "--worker", "w1", "--path", path, "--json"]), claimed.deps),
    0,
  );
  assert.equal(JSON.parse(claimed.state.stdout).id, job.id);
  const heartbeat = capture();
  assert.equal(
    await runQueue(
      args([
        "heartbeat",
        job.id,
        "--worker",
        "w1",
        "--extend-ms",
        "5000",
        "--path",
        path,
        "--json",
      ]),
      heartbeat.deps,
    ),
    0,
  );
  assert.equal(JSON.parse(heartbeat.state.stdout).extended, true);
  const completed = capture();
  assert.equal(
    await runQueue(
      args([
        "complete",
        job.id,
        "--worker",
        "w1",
        "--result",
        '{"ok":true}',
        "--path",
        path,
        "--json",
      ]),
      completed.deps,
    ),
    0,
  );
  assert.equal(JSON.parse(completed.state.stdout).status, "completed");
  const stats = capture();
  assert.equal(await runQueue(args(["stats", "--path", path, "--json"]), stats.deps), 0);
  assert.equal(JSON.parse(stats.state.stdout).completed, 1);
});

test("poll CLI runs one HTTP/2 poll and reports JSON", async () => {
  const server = http2.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json", etag: '"v1"' });
    response.end(JSON.stringify({ items: [{ id: 1, name: "Alpha" }] }));
  });
  const port = await listen(server);
  try {
    const io = capture();
    assert.equal(
      await runPoll(args([`http://127.0.0.1:${port}/items`, "--count", "1", "--json"]), io.deps),
      0,
    );
    const result = JSON.parse(io.state.stdout);
    assert.equal(result.status, 200);
    assert.equal(result.added, 0);
    assert.equal(result.error, null);
  } finally {
    await closeServer(server);
  }
});

test("bundle-diff CLI captures a page and lists history", async (t) => {
  const root = tempDir(t, "graft-utils-cli-radar-");
  const server = createHttpServer((request, response) => {
    if (request.url === "/app.js") {
      response.writeHead(200, { "content-type": "application/javascript" });
      response.end('fetch("/api/v1/items"); window.__FEATURE_ALPHA__=true;');
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end('<html><head><script src="/app.js"></script></head><body>app</body></html>');
  });
  const port = await listen(server);
  const url = `http://127.0.0.1:${port}/`;
  try {
    const captured = capture();
    assert.equal(
      await runBundleDiff(args(["capture", url, "--root", root, "--json"]), captured.deps),
      0,
    );
    const result = JSON.parse(captured.state.stdout);
    assert.equal(existsSync(result.path), true);
    assert.deepEqual(result.snapshot.apiRoutes, ["/api/v1/items"]);
    assert.deepEqual(result.snapshot.flags, ["alpha"]);
    const history = capture();
    assert.equal(
      await runBundleDiff(args(["history", url, "--root", root, "--json"]), history.deps),
      0,
    );
    assert.equal(JSON.parse(history.state.stdout).length, 1);
  } finally {
    await closeServer(server);
  }
});

test("xray CLI validates config, extracts a received body and exports CSV", async (t) => {
  const dir = tempDir(t, "graft-utils-cli-xray-");
  const config = join(dir, "rules.yaml");
  writeFileSync(
    config,
    `version: 1
rules:
  - id: inventory
    match: "*/api/inventory*"
    rows: items
    entity: id
    fields: [stock, "pricing.cost"]
overlay:
  title: X-Ray
  position: top-right
  maxRows: 4
`,
  );
  const body = join(dir, "body.json");
  writeFileSync(body, JSON.stringify({ items: [{ id: 7, stock: 12, pricing: { cost: 99 } }] }));
  const checked = capture();
  assert.equal(await runXray(args(["check", config, "--json"]), checked.deps), 0);
  assert.equal(JSON.parse(checked.state.stdout).config.rules[0].id, "inventory");
  const extracted = capture();
  assert.equal(
    await runXray(
      args([
        "extract",
        config,
        "--url",
        "http://127.0.0.1/api/inventory",
        "--body",
        body,
        "--format",
        "ndjson",
      ]),
      extracted.deps,
    ),
    0,
  );
  const record = JSON.parse(extracted.state.stdout.trim());
  assert.equal(record.entityId, "7");
  assert.equal(record.fields.stock, 12);
  const recordsFile = join(dir, "records.json");
  writeFileSync(recordsFile, JSON.stringify([record]));
  const exported = capture();
  assert.equal(await runXray(args(["export", recordsFile, "--format", "csv"]), exported.deps), 0);
  assert.match(
    exported.state.stdout,
    /^ruleId,url,requestId,status,receivedAt,entityId,tags,fields/,
  );
  assert.match(exported.state.stdout, /inventory/);
  assert.equal(readFileSync(config, "utf8").includes("display"), false);
});

test("utility commands stay callable and in the full catalog (hidden from the slim main help)", () => {
  const host = new DaemonHost();
  try {
    const commands = graftCommands(host);
    for (const name of ["cache", "queue", "poll", "bundle-diff", "xray"]) {
      const command = commands.find((item) => item.name === name);
      assert.ok(command, `${name} command missing`);
      assert.equal(command.hidden, true, `${name} is a utility in the full catalog`);
      assert.match(command.help, new RegExp(`Usage: graft ${name}`));
    }
  } finally {
    host.close();
  }
});
