// The approvals inbox over real loopback HTTP, against the real waiting runtime: rows derive
// from pending hand-offs, and Approve / Hand Back / Cancel mutate that same state (answers to
// the tab's browser, queue entries ended or kept). Loading the page reads only — no tab focus.
/* global AbortController, AbortSignal, Response, TextDecoder, URLSearchParams */
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openChatStore } from "@graft/store";
import { installAttention } from "../dist/attention-runtime.js";
import { approvalRows, startApprovalsServer } from "../dist/approvals.js";
import { approvalsHtml } from "../dist/approvals-html.js";
import { BrowserControlService } from "../dist/browser-control-service.js";
import { ChatService } from "../dist/chat-service.js";
import { CoreAttention } from "../dist/core-attention.js";
import { startCoreTransport } from "../dist/core-transport.js";
import { FakePiPort } from "./fake-pi-port.mjs";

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
  let pending = [tab(12, "Please sign in", { kind: "auth" })];
  const runtime = installAttention({
    directory: await mkdtemp(join(tmpdir(), "approvals-")),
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

test("hand back focuses the tab and keeps the entry waiting (fallback, no viewer)", async () => {
  const fx = await fixture();
  try {
    const [{ id }] = fx.runtime.queue.list();
    const res = await fx.post({ id, action: "handback" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, action: "handback", focused: true });
    assert.deepEqual(fx.focused, [id]);
    assert.deepEqual(fx.answers, [], "handing back answers nothing");
    assert.equal(fx.runtime.queue.list().length, 1, "still waiting after hand back");
  } finally {
    await fx.close();
  }
});

test("with a viewer relay wired, rows carry its link and hand back returns it without focusing", async () => {
  const fx = await fixture({
    viewer: { viewerUrlFor: (entry) => `http://127.0.0.1:9/view/${entry.tabId}` },
  });
  try {
    const { body } = await fx.state();
    assert.equal(body.entries[0].viewerUrl, "http://127.0.0.1:9/view/12");
    const res = await fx.post({ id: body.entries[0].id, action: "handback" });
    assert.deepEqual(await res.json(), {
      ok: true,
      action: "handback",
      focused: false,
      viewerUrl: "http://127.0.0.1:9/view/12",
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
    const unknownBack = await fx.post({ id: "wnope", action: "handback" });
    assert.equal(unknownBack.status, 404);
    assert.deepEqual(fx.answers, []);
    assert.deepEqual(fx.focused, []);
    assert.equal(fx.runtime.queue.list().length, 1, "refused actions mutate nothing");
  } finally {
    await fx.close();
  }
});

test("the page takes its colours, type and spacing from the shared token file", async () => {
  const tokens = await readFile(
    new URL("../../../packages/ui/src/tokens.css", import.meta.url),
    "utf8",
  );
  const html = approvalsHtml();
  // The dark-material values the page uses, each spelled in tokens.css's final blocks.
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
    assert.ok(tokens.includes(`${name}: ${value}`), `${name}: ${value} is in tokens.css`);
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
  const service = new ChatService({ dataDirectory: directory, store, pi: new FakePiPort() });
  const attention = new CoreAttention(directory, service);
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
  attention.waiting = runtime;
  const transport = await startCoreTransport(
    directory,
    service,
    new BrowserControlService(),
    undefined,
    attention,
  );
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
    await attention.close();
    service.projects.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
