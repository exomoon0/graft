// graft approvals / graft patches: the loopback side-server CLIs. The connection file
// and fetch are faked (and the patches slug listing injected), so no daemon, port, or
// browser is involved — the shape of the requests and replies is what is pinned.
import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "browserkit/dist/args.js";
import { APPROVALS_HELP, runApprovals } from "../dist/approvals-cmd.js";
import { runPatches } from "../dist/patches-cmd.js";

const args = (argv) => parseArgs(argv);

function harness(overrides = {}) {
  const io = { stdout: "", stderr: "" };
  const deps = {
    stdout: (text) => (io.stdout += text),
    stderr: (text) => (io.stderr += text),
    ...overrides,
  };
  return { io, deps };
}

const approvalsConnection = {
  url: "http://127.0.0.1:1234/approvals#token=tok123",
  origin: "http://127.0.0.1:1234",
  port: 1234,
};

function fakeFetch(calls, responder) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const body = responder(url, init);
    return {
      ok: body.status < 300,
      status: body.status,
      text: async () => JSON.stringify(body.json ?? {}),
    };
  };
}

test("approvals help names list as the id source (no stale graft attention reference)", () => {
  assert.match(APPROVALS_HELP, /Ids come from list\./);
  assert.ok(!APPROVALS_HELP.includes("graft attention"), "no stale attention reference");
});

test("approvals list reads /approvals/state with the token header; approve/deny post actions", async () => {
  const calls = [];
  const fetchImpl = fakeFetch(calls, (url) => {
    if (String(url).endsWith("/approvals/state"))
      return {
        status: 200,
        json: {
          entries: [
            {
              id: "w1",
              site: "github.com",
              message: "Please sign in",
              kindLabel: "Sign-in",
              since: "2026-01-01T00:00:00Z",
            },
          ],
        },
      };
    return { status: 200, json: { ok: true } };
  });
  const loadConnection = async () => approvalsConnection;

  const list = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args([]), list.deps), 0);
  assert.match(list.io.stdout, /w1/);
  assert.match(list.io.stdout, /Please sign in/);
  assert.equal(calls[0].url, "http://127.0.0.1:1234/approvals/state");
  assert.equal(calls[0].init.headers["x-graft-approvals-token"], "tok123");

  const approve = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args(["approve", "w1"]), approve.deps), 0);
  assert.match(approve.io.stdout, /Approved w1/);
  assert.deepEqual(JSON.parse(calls[1].init.body), { id: "w1", action: "approve" });

  const deny = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args(["deny", "w1"]), deny.deps), 0);
  assert.match(deny.io.stdout, /Denied w1/);
  assert.deepEqual(JSON.parse(calls[2].init.body), { id: "w1", action: "deny" });

  const legacyCancel = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args(["cancel", "w1"]), legacyCancel.deps), 0);
  assert.match(legacyCancel.io.stderr, /cancel is deprecated; use deny/);
  assert.deepEqual(JSON.parse(calls[3].init.body), { id: "w1", action: "deny" });

  const open = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args(["open"]), open.deps), 0);
  assert.equal(open.io.stdout.trim(), approvalsConnection.url);
});

test("approvals: usage errors exit 2, a missing server exits 1 with guidance, HTTP errors surface", async () => {
  const loadConnection = async () => approvalsConnection;
  const usage = harness({
    loadConnection,
    fetchImpl: fakeFetch([], () => ({ status: 200, json: {} })),
  });
  assert.equal(await runApprovals(args(["approve"]), usage.deps), 2);

  const missing = harness({ loadConnection: async () => undefined });
  assert.equal(await runApprovals(args(["list"]), missing.deps), 1);
  assert.match(missing.io.stderr, /not running/);

  const failing = harness({
    loadConnection,
    fetchImpl: fakeFetch([], () => ({
      status: 404,
      json: { error: "NOT_WAITING: nothing is waiting with id w9" },
    })),
  });
  assert.equal(await runApprovals(args(["approve", "w9"]), failing.deps), 1);
  assert.match(failing.io.stderr, /NOT_WAITING/);
});

const patchesConnection = {
  url: "http://127.0.0.1:4321/patches/",
  origin: "http://127.0.0.1:4321",
  port: 4321,
};

test("patches list/url/open print links from patches-connection.json", async () => {
  const loadConnection = async () => patchesConnection;
  const listSlugs = async () => ["inbox-digest", "prices"];

  const list = harness({ loadConnection, listSlugs });
  assert.equal(await runPatches(args([]), list.deps), 0);
  assert.match(
    list.io.stdout,
    /inbox-digest\s+http:\/\/127\.0\.0\.1:4321\/patches\/inbox-digest\//,
  );
  assert.match(list.io.stdout, /prices\s+http:\/\/127\.0\.0\.1:4321\/patches\/prices\//);

  const url = harness({ loadConnection, listSlugs });
  assert.equal(await runPatches(args(["url"]), url.deps), 0);
  assert.equal(url.io.stdout.trim(), patchesConnection.url);

  const open = harness({ loadConnection, listSlugs });
  assert.equal(await runPatches(args(["open", "prices"]), open.deps), 0);
  assert.equal(open.io.stdout.trim(), "http://127.0.0.1:4321/patches/prices/");

  const usage = harness({ loadConnection, listSlugs });
  assert.equal(await runPatches(args(["open"]), usage.deps), 2);

  const missing = harness({ loadConnection: async () => undefined, listSlugs });
  assert.equal(await runPatches(args(["list"]), missing.deps), 1);
  assert.match(missing.io.stderr, /not running/);
});

test("patches unifies site Boosts and local Patch pages: list, show, open, enable/disable", async () => {
  const loadConnection = async () => patchesConnection;
  const listSlugs = async () => ["inbox-digest"];
  const boosts = [
    {
      id: "b1",
      name: "Hide Shorts",
      enabled: true,
      sites: [{ type: "domain", value: "example.com" }],
    },
  ];
  const toggles = [];
  const deps = () => ({
    loadConnection,
    listSlugs,
    listBoosts: async () => boosts,
    getBoost: async (id) => boosts.find((boost) => boost.id === id),
    setBoostEnabled: async (id, enabled) => {
      toggles.push({ id, enabled });
      return { id, enabled };
    },
  });

  const list = harness(deps());
  assert.equal(await runPatches(args(["list"]), list.deps), 0);
  assert.match(
    list.io.stdout,
    /page\s+inbox-digest\s+http:\/\/127\.0\.0\.1:4321\/patches\/inbox-digest\//,
  );
  assert.match(list.io.stdout, /boost\s+b1\s+Hide Shorts\s+enabled\s+example\.com/);

  const listJson = harness(deps());
  assert.equal(await runPatches(args(["list", "--json"]), listJson.deps), 0);
  const parsed = JSON.parse(listJson.io.stdout);
  assert.equal(parsed.patches[0].slug, "inbox-digest");
  assert.equal(parsed.boosts[0].id, "b1");

  const showPage = harness(deps());
  assert.equal(await runPatches(args(["show", "inbox-digest"]), showPage.deps), 0);
  assert.match(showPage.io.stdout, /page\s+inbox-digest/);

  const showBoost = harness(deps());
  assert.equal(await runPatches(args(["show", "b1", "--json"]), showBoost.deps), 0);
  assert.equal(JSON.parse(showBoost.io.stdout).kind, "boost");

  const openBoost = harness(deps());
  assert.equal(await runPatches(args(["open", "b1"]), openBoost.deps), 0);
  assert.equal(openBoost.io.stdout.trim(), "https://example.com/");

  const disable = harness(deps());
  assert.equal(await runPatches(args(["disable", "b1"]), disable.deps), 0);
  assert.match(disable.io.stdout, /Disabled boost b1/);
  assert.deepEqual(toggles, [{ id: "b1", enabled: false }]);

  const pageToggle = harness(deps());
  assert.equal(await runPatches(args(["enable", "inbox-digest"]), pageToggle.deps), 2);
  assert.match(pageToggle.io.stderr, /always served/);
});

test("approvals watch NDJSON and takeover/handback carry the same typed request id", async () => {
  const request = {
    version: 1,
    id: "w0123456789abcdef0123",
    state: "waiting",
    kind: "auth",
    message: "Please sign in",
    site: "github.com",
    url: "https://github.com/login",
    since: "2026-01-01T00:00:00Z",
    tabId: 12,
    profile: { id: "browser-a", name: "eval" },
  };
  const calls = [];
  const fetchImpl = fakeFetch(calls, (url) => {
    if (String(url).endsWith("/approvals/state"))
      return {
        status: 200,
        json: {
          entries: [
            {
              id: request.id,
              requestId: request.id,
              profile: "browser-a",
              request,
              site: "github.com",
              message: "Please sign in",
              kindLabel: "Sign-in",
              since: request.since,
            },
          ],
        },
      };
    return {
      status: 200,
      json: {
        ok: true,
        action: "takeover",
        humanControl: true,
        viewerUrl: "http://127.0.0.1:9/remote-view/requests/w0123456789abcdef0123",
      },
    };
  });
  const loadConnection = async () => approvalsConnection;
  const watch = harness({
    fetchImpl,
    loadConnection,
    maxPolls: 1,
    sleep: async () => undefined,
  });
  assert.equal(await runApprovals(args(["watch"]), watch.deps), 0);
  const line = JSON.parse(watch.io.stdout.trim());
  assert.equal(line.event, "waiting");
  assert.equal(line.id, request.id);
  assert.equal(line.requestId, request.id);
  assert.equal(line.profile, "browser-a");
  assert.equal(line.request.id, request.id);

  const takeover = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args(["takeover", request.id]), takeover.deps), 0);
  assert.match(takeover.io.stdout, /Took over w0123456789abcdef0123/);
  assert.match(takeover.io.stdout, /remote-view\/requests\/w0123456789abcdef0123/);
  const actionCall = calls.find((call) => String(call.url).endsWith("/approvals/action"));
  assert.deepEqual(JSON.parse(actionCall.init.body), { id: request.id, action: "takeover" });

  const handback = harness({ fetchImpl, loadConnection });
  assert.equal(await runApprovals(args(["handback", request.id]), handback.deps), 0);
  assert.match(handback.io.stdout, /Handed back w0123456789abcdef0123 to the agent/);
});

test("approvals open --host prints a Tailscale/P2P-reachable remote inbox URL and rejects a loopback-only one", async () => {
  const reachable = harness({
    remote: {
      host: "box",
      request: async (body) =>
        body.action === "url"
          ? { ok: true, result: { url: "http://100.64.12.34:4781/approvals#token=tok" } }
          : { ok: true },
    },
  });
  assert.equal(await runApprovals(args(["open"]), reachable.deps), 0);
  assert.equal(reachable.io.stdout.trim(), "http://100.64.12.34:4781/approvals#token=tok");

  const loopback = harness({
    remote: {
      host: "box",
      request: async () => ({
        ok: true,
        result: { url: "http://127.0.0.1:4781/approvals#token=tok" },
      }),
    },
  });
  assert.equal(await runApprovals(args(["open"]), loopback.deps), 1);
  assert.match(loopback.io.stderr, /EXECUTION_LOCATION_UNSUPPORTED/);
  assert.match(loopback.io.stderr, /loopback-only/);
  assert.match(loopback.io.stderr, /GRAFT_LISTEN_TAILNET=1 or a private P2P bind/);
  assert.doesNotMatch(loopback.io.stderr, /run open on box/);
});
