// The approvals inbox over real loopback HTTP, against the real waiting runtime: rows derive
// from pending hand-offs, and Approve / Hand Back / Cancel mutate that same state (answers to
// the tab's browser, queue entries ended or kept). Loading the page reads only — no tab focus.
/* global AbortController, AbortSignal, Response, TextDecoder, URLSearchParams */
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openChatStore } from "@graft/store";
import { installAttention } from "../dist/attention-runtime.js";
import { approvalRows, startApprovalsServer } from "../dist/approvals.js";
import { registerCarryoverProposal } from "../dist/carryover-grants.js";
import { approvalsHtml } from "../dist/approvals-html.js";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { startCoreTransport } from "../dist/core-transport.js";

const browser = "6a1d6f0e-1b2c-4d5e-8f90-112233445566";
const STARTED = 1_700_000_000_000;
const NOW = STARTED + 4 * 60_000 + 30_000;

function tab(tabId, message, extra = {}) {
  return {
    clientInstanceId: browser,
    tabId,
    url: "https://www.example.com/login",
    handoff: { message, startedAt: STARTED + tabId, ...extra },
  };
}

async function fixture({ viewer } = {}) {
  const answers = [];
  const focused = [];
  const directory = await mkdtemp(join(tmpdir(), "approvals-"));
  let pending = [tab(12, "Please sign in", { kind: "auth" })];
  const runtime = installAttention({
    directory,
    browser: {
      pendingTabs: () => pending,
      answerHandoff: (client, tabId, answer) => {
        answers.push([client, tabId, answer]);
        // As the real browser does: an answered hand-off ends, so it stops reporting pending.
        pending = pending.filter((item) => item.tabId !== tabId);
        return true;
      },
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  const server = await startApprovalsServer({
    waiting: runtime,
    directory,
    now: () => NOW,
    focus: (entry) => {
      focused.push(entry.id);
      return true;
    },
    ...(viewer ? { viewer } : {}),
  });
  const post = (body, headers = {}) =>
    fetch(`${server.origin}/approvals/action`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-graft-approvals-token": server.token,
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  return {
    answers,
    directory,
    focused,
    runtime,
    server,
    post,
    setPending: (next) => {
      pending = next;
    },
    state: async (token = server.token) => {
      const res = await fetch(`${server.origin}/approvals/state?t=${token}`);
      return { status: res.status, body: await res.json().catch(() => ({})) };
    },
    close: async () => {
      await server.close();
      runtime.close();
    },
  };
}

test("rows derive from pending hand-offs: site, reason kind, elapsed, tab", async () => {
  const fx = await fixture();
  try {
    const { status, body } = await fx.state();
    assert.equal(status, 200);
    assert.equal(body.count, 1);
    const [row] = body.entries;
    assert.equal(row.site, "example.com");
    assert.equal(row.kind, "auth");
    assert.equal(row.kindLabel, "Sign-in");
    assert.equal(row.message, "Please sign in");
    assert.equal(row.tabId, 12);
    assert.equal(row.elapsedMs, NOW - (STARTED + 12));
    assert.equal(row.viewerUrl, undefined, "no viewer relay wired: fallback path");
  } finally {
    await fx.close();
  }
});

test("kind labels cover human checks and go-aheads; a bad address yields no site", () => {
  const entry = (kind, url = "https://a.test/x") => ({
    id: "w1",
    state: "waiting",
    message: "m",
    kind,
    since: new Date(STARTED).toISOString(),
    tabId: 1,
    url,
    clientInstanceId: browser,
  });
  const rows = approvalRows(
    [entry("captcha"), entry("cliff-edge"), entry("handoff"), entry("odd", "not a url")],
    STARTED + 1_000,
  );
  assert.deepEqual(
    rows.map((r) => r.kindLabel),
    ["Human check", "Your go-ahead", "Hand-off", "Hand-off"],
  );
  assert.equal(rows[3].site, "");
  assert.equal(rows[0].elapsedMs, 1_000);
});

test("human /approvals approve-carryover mints a scoped grant without resolving the request", async () => {
  const fx = await fixture();
  try {
    const [entry] = fx.runtime.queue.list();
    registerCarryoverProposal(
      fx.directory,
      {
        sourceHost: "mac-host",
        sourceProfile: "mac-profile",
        destHost: "box-host",
        destProfile: "eval",
        origins: ["https://x.com"],
        site: "x.com",
        account: "@acct",
        requestId: entry.id,
      },
      NOW,
    );
    const { body } = await fx.state();
    assert.equal(body.entries[0].carryover.site, "x.com");
    assert.equal(body.entries[0].carryover.sourceHost, "mac-host");
    assert.match(approvalsHtml(), /Approve carryover/);
    const res = await fx.post({ id: entry.id, action: "approve-carryover" });
    assert.equal(res.status, 200);
    const outcome = await res.json();
    assert.equal(outcome.carryoverApproved, true);
    assert.equal(outcome.resolved, false);
    assert.equal(outcome.carryoverExpiresAt > NOW, true);
    assert.deepEqual(fx.answers, [], "carryover approval does not answer the hand-off");
    assert.equal(fx.runtime.queue.list().length, 1, "request stays waiting for the carryover");
    const after = await fx.state();
    assert.equal(after.body.entries[0].carryover, undefined);
  } finally {
    await fx.close();
  }
});

test("approve answers done to the tab's browser and ends the queue entry", async () => {
  const fx = await fixture();
  try {
    const [{ id }] = fx.runtime.queue.list();
    const res = await fx.post({ id, action: "approve" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      action: "approve",
      resolved: true,
      answer: "done",
    });
    assert.deepEqual(fx.answers, [[browser, 12, "done"]]);
    assert.deepEqual(fx.runtime.queue.list(), []);
  } finally {
    await fx.close();
  }
});

test("cancel answers cancelled to the tab's browser and ends the queue entry", async () => {
  const fx = await fixture();
  try {
    const [{ id }] = fx.runtime.queue.list();
    const res = await fx.post({ id, action: "cancel" });
    assert.equal(res.status, 200);
    assert.deepEqual(fx.answers, [[browser, 12, "cancelled"]]);
    assert.deepEqual(fx.runtime.queue.list(), []);
  } finally {
    await fx.close();
  }
});

test("takeover focuses the tab and keeps the entry waiting (fallback, no viewer)", async () => {
  const fx = await fixture();
  try {
    const [{ id }] = fx.runtime.queue.list();
    const res = await fx.post({ id, action: "takeover" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      action: "takeover",
      focused: true,
      humanControl: true,
    });
    assert.deepEqual(fx.focused, [id]);
    assert.deepEqual(fx.answers, [], "takeover answers nothing");
    assert.equal(fx.runtime.queue.list().length, 1, "still waiting after takeover");
  } finally {
    await fx.close();
  }
});

test("handback returns control to the agent without resolving the request", async () => {
  const released = [];
  const fx = await fixture();
  try {
    const [{ id }] = fx.runtime.queue.list();
    const server = await startApprovalsServer({
      waiting: fx.runtime,
      now: () => NOW,
      releaseLease: async (requestId) => (released.push(requestId), { released: true }),
    });
    const res = await fetch(`${server.origin}/approvals/action`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-graft-approvals-token": server.token },
      body: JSON.stringify({ id, action: "handback" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      ok: true,
      action: "handback",
      resolved: false,
      released: true,
    });
    assert.deepEqual(released, [id]);
    assert.deepEqual(fx.answers, [], "handback does not answer the hand-off");
    assert.equal(fx.runtime.queue.list().length, 1);
    await server.close();
  } finally {
    await fx.close();
  }
});

test("with a viewer relay wired, rows carry its link and takeover returns it without focusing", async () => {
  const fx = await fixture({
    viewer: { viewerUrlFor: (entry) => `http://127.0.0.1:9/view/${entry.tabId}` },
  });
  try {
    const { body } = await fx.state();
    assert.equal(body.entries[0].viewerUrl, "http://127.0.0.1:9/view/12");
    const res = await fx.post({ id: body.entries[0].id, action: "takeover" });
    assert.deepEqual(await res.json(), {
      ok: true,
      action: "takeover",
      focused: false,
      viewerUrl: "http://127.0.0.1:9/view/12",
      humanControl: true,
    });
    assert.deepEqual(fx.focused, [], "the viewer path never focuses a local tab");
    assert.equal(fx.runtime.queue.list().length, 1);
  } finally {
    await fx.close();
  }
});

test("loading the page, state and stream focuses nothing and answers nothing", async () => {
  const fx = await fixture();
  try {
    const page = await fetch(`${fx.server.origin}/approvals`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /text\/html/);
    const html = await page.text();
    assert.match(html, /name="viewport"/);
    assert.match(html, /Waiting on you/);
    assert.match(html, /Nothing is waiting on you/);
    await fx.state();
    const stream = await fetch(`${fx.server.origin}/approvals/events?t=${fx.server.token}`, {
      signal: AbortSignal.timeout(2_000),
    }).catch((error) => error);
    if (stream instanceof Response) {
      const text = await stream.body
        .getReader()
        .read()
        .then(({ value }) => new TextDecoder().decode(value))
        .catch(() => "");
      assert.match(text, /event: snapshot/);
      await stream.body.cancel().catch(() => undefined);
    }
    assert.deepEqual(fx.focused, []);
    assert.deepEqual(fx.answers, []);
  } finally {
    await fx.close();
  }
});

test("the stream pushes a snapshot when a new tab pauses", async () => {
  const fx = await fixture();
  fx.setPending([]);
  try {
    const controller = new AbortController();
    const res = await fetch(`${fx.server.origin}/approvals/events?t=${fx.server.token}`, {
      signal: controller.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = Date.now() + 5_000;
    fx.setPending([tab(7, "Solve the check", { kind: "captcha" })]);
    fx.runtime.sync();
    while (!text.includes("Solve the check") && Date.now() < until) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    controller.abort();
    assert.match(text, /Human check/);
  } finally {
    await fx.close();
  }
});

test("empty inbox: no rows, and the page carries the empty state", async () => {
  const fx = await fixture();
  fx.setPending([]);
  try {
    const { body } = await fx.state();
    assert.deepEqual(body.entries, []);
    assert.equal(body.count, 0);
  } finally {
    await fx.close();
  }
});

test("actions need the token, a JSON body and a same-site origin; unknown ids are 404", async () => {
  const fx = await fixture();
  try {
    const [{ id }] = fx.runtime.queue.list();
    const noToken = await fetch(`${fx.server.origin}/approvals/action`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, action: "approve" }),
    });
    assert.equal(noToken.status, 401);
    const wrongToken = await fx.post(
      { id, action: "approve" },
      { "x-graft-approvals-token": "nope" },
    );
    assert.equal(wrongToken.status, 401);
    const plain = await fx.post("id=x", { "content-type": "text/plain" });
    assert.equal(plain.status, 415, "a form-style post is never an action");
    const crossSite = await fx.post(
      { id, action: "approve" },
      { "sec-fetch-site": "cross-site", origin: "https://evil.test" },
    );
    assert.equal(crossSite.status, 403);
    const badAction = await fx.post({ id, action: "explode" });
    assert.equal(badAction.status, 400);
    const unknown = await fx.post({ id: "wnope", action: "approve" });
    assert.equal(unknown.status, 404);
    assert.match((await unknown.json()).error, /NOT_WAITING/);
    const unknownBack = await fx.post({ id: "wnope", action: "takeover" });
    assert.equal(unknownBack.status, 404);
    assert.deepEqual(fx.answers, []);
    assert.deepEqual(fx.focused, []);
    assert.equal(fx.runtime.queue.list().length, 1, "refused actions mutate nothing");
  } finally {
    await fx.close();
  }
});

test("a cross-site top-level navigation loads the inbox page; api routes stay strict", async () => {
  const fx = await fixture();
  try {
    const navigate = {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };
    const raw = (path, headers, method = "GET", body) =>
      new Promise((resolve, reject) => {
        const url = new URL(path, fx.server.origin);
        const req = httpRequest(
          {
            hostname: url.hostname,
            port: url.port,
            path: url.pathname + url.search,
            method,
            headers,
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () =>
              resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
            );
          },
        );
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });
    // Opening the link from a terminal/chat/other page: cross-site document navigation.
    const page = await raw("/approvals", navigate);
    assert.equal(page.status, 200, "the inbox page loads from a cross-site navigation");
    assert.match(page.body, /approvals/i);
    // A subresource-shaped load is not a navigation and stays refused.
    assert.equal(
      (await raw("/approvals", { ...navigate, "sec-fetch-dest": "script" })).status,
      403,
    );
    // The api routes never get the navigation allowance, even for a navigate-shaped GET.
    const state = await raw(`/approvals/state?t=${fx.server.token}`, navigate);
    assert.equal(state.status, 403, "state stays same-origin + token checked");
    // And a mutation dressed as a navigation is refused by the guard before anything runs.
    const [{ id }] = fx.runtime.queue.list();
    const action = await raw(
      "/approvals/action",
      {
        ...navigate,
        "content-type": "application/json",
        "x-graft-approvals-token": fx.server.token,
      },
      "POST",
      JSON.stringify({ id, action: "approve" }),
    );
    assert.equal(action.status, 403);
    assert.deepEqual(fx.answers, [], "refused actions mutate nothing");
    assert.equal(fx.runtime.queue.list().length, 1);
  } finally {
    await fx.close();
  }
});

test("the page carries its colours, type and spacing from the graft tokens", async () => {
  const html = approvalsHtml();
  // The dark-material token values the page carries inline.
  const shared = [
    ["--graft-s-1", "4px"],
    ["--graft-s-2", "8px"],
    ["--graft-s-3", "12px"],
    ["--graft-s-4", "16px"],
    ["--graft-s-6", "24px"],
    ["--graft-shell", "#141414"],
    ["--graft-surface", "#171717"],
    ["--graft-hairline", "rgb(255 255 255 / 7%)"],
    ["--graft-needs", "#f5a623"],
    ["--graft-error", "#c98b7e"],
    ["--fg-1", "#f3f3f1"],
    ["--fg-2", "#ecebe8a3"],
    ["--fg-3", "#ecebe866"],
    ["--ink-dry", "#ffffff1f"],
    ["--ink-wet-hi", "#ffffff33"],
    ["--fs-xs", "11.5px"],
    ["--fs-sm", "12.5px"],
    ["--fs-md", "13.5px"],
    ["--fs-lg", "15px"],
    ["--lh", "1.5"],
    ["--fw-reg", "400"],
    ["--fw-med", "500"],
    ["--r-pill", "999px"],
    ["--r-card", "12px"],
    ["--r-row", "8px"],
    ["--hair", "1px"],
  ];
  for (const [name, value] of shared) {
    assert.ok(html.includes(`${name}: ${value}`), `${name}: ${value} is on the page`);
  }
  // The hand-off surfaces' rules: ochre text only, hairline borders, pill buttons.
  assert.match(html, /\.approve\{color:var\(--graft-needs\)\}/);
  assert.match(html, /border:var\(--hair\) solid var\(--ink-dry\)/);
  assert.match(html, /border-radius:var\(--r-pill\)/);
  // One centred 720px column of hairline rows (no card grid), with a clear action hierarchy:
  // Approve carries a tinted fill, Open Live Tab is the quiet outline, Cancel rests apart.
  assert.match(html, /max-width:720px/);
  assert.doesNotMatch(html, /grid-template-columns:1fr 1fr/);
  assert.match(html, /\.actions \.approve\{background:color-mix\(in srgb,var\(--graft-needs\)/);
  assert.match(html, /\.actions \.cancel\{[^}]*margin-left:auto/);
  assert.match(html, /Open Live Tab/);
});

test("the core transport starts the inbox beside the connection file and closes it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "approvals-transport-"));
  const store = openChatStore(directory);
  const runtime = installAttention({
    directory,
    browser: {
      pendingTabs: () => [tab(5, "Please sign in", { kind: "auth" })],
      answerHandoff: () => true,
    },
    routines: () => [],
    queue: { add: () => undefined },
    log: () => undefined,
  });
  const transport = await startCoreTransport(directory, {
    browserControl: new BrowserControlService(),
    waiting: runtime,
    store,
  });
  try {
    assert.ok(transport.approvalsUrl, "the transport reports the inbox link");
    const saved = JSON.parse(await readFile(join(directory, "approvals-connection.json"), "utf8"));
    assert.equal(saved.url, transport.approvalsUrl);
    const token = new URLSearchParams(new URL(transport.approvalsUrl).hash.slice(1)).get("token");
    const origin = new URL(transport.approvalsUrl).origin;
    const state = await (await fetch(`${origin}/approvals/state?t=${token}`)).json();
    assert.equal(state.count, 1);
    assert.equal(state.entries[0].site, "example.com");
    const page = await fetch(transport.approvalsUrl);
    assert.equal(page.status, 200);
  } finally {
    await transport.close();
    runtime.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
