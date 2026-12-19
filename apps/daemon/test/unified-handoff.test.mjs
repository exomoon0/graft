// Unified auth hand-off: one browser.handoff({kind:"auth", site, account}) link -> one card with
// active-session carryover approval and manual sign-in. Covers the real human click as the
// approval, J29/J30 security invariants, active-account mismatch blocking before export, and
// single-use link replay/tamper/expiry/revocation. Fake runtime/CDP/HTTP only; no Chrome.
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { TabHandoffHub } from "../dist/tab-handoff.js";
import { tabHandoffCall } from "../dist/tab-handoff-core.js";
import { UnifiedHandoffService } from "../dist/unified-handoff.js";
import {
  NOW,
  SECRET_COOKIE,
  SECRET_LOCAL,
  SECRET_SESSION,
  callCarryover,
  fakeRuntime,
  prepareBody,
  tempDir,
} from "./site-carryover-helpers.mjs";

const DEST = "dest-profile-id";
const SRC = "src-profile-id";
const RUN = "22222222-2222-4222-8222-222222222222";
const INCARNATION = "33333333-3333-4333-8333-333333333333";

function fakeChannel() {
  const listeners = new Set();
  return {
    bind: () => undefined,
    release: () => undefined,
    command: async () => ({}),
    fire: () => undefined,
    onEvent: (handler) => (listeners.add(handler), () => listeners.delete(handler)),
    connected: () => true,
  };
}

function makeTabs() {
  return [
    { tabId: 7, title: "X login", url: "https://x.com/login", active: true, browser: DEST },
    { tabId: 11, title: "X home", url: "https://x.com/home", active: true, browser: SRC },
  ];
}

async function fixture(t, { sourceAccount = "@acct", account = "@acct" } = {}) {
  const dir = await tempDir(t, "graft-unified-handoff-");
  const tabs = makeTabs();
  let now = NOW;
  let activeSource = sourceAccount;
  const { runtime, calls } = fakeRuntime({
    observed: {
      signedIn: true,
      account,
      document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
      evidence: ["account text observed"],
    },
  });
  const hub = new TabHandoffHub({
    cdp: fakeChannel(),
    resolveTarget: async (tabId, browser) => {
      const tab = tabs.find(
        (item) => item.tabId === tabId && (!browser || item.browser === browser),
      );
      if (!tab) throw new Error("TARGET_LOST");
      return {
        target: {
          clientInstanceId: tab.browser,
          browserRunId: RUN,
          tabId,
          tabIncarnation: INCARNATION,
        },
        chatId: "chat-1",
        title: tab.title,
        url: tab.url,
      };
    },
    now: () => now,
    env: {},
  });
  const browser = {
    remoteViewLink: () => ({ remoteViewTabs: () => tabs }),
    tabHandoffs: () => hub,
  };
  const service = new UnifiedHandoffService({
    browser,
    directory: dir,
    hostName: "box-host",
    runtime,
    env: {},
    now: () => now,
    observeSource: async () => ({ signedIn: true, account: activeSource }),
  });
  hub.setUnifiedHandler(service);
  t.after(() => hub.closeAll());
  return {
    dir,
    hub,
    service,
    runtime,
    calls,
    clock: {
      now: () => now,
      advance: (ms) => {
        now += ms;
      },
    },
    source: {
      set: (account) => {
        activeSource = account;
      },
    },
  };
}

function cookieFrom(response) {
  const raw = response.headers.get("set-cookie") ?? "";
  return raw.split(";")[0] ?? "";
}

async function startAuth(hub, overrides = {}) {
  return tabHandoffCall(
    {
      tabHandoff: "start",
      kind: "auth",
      site: "x.com",
      account: "@acct",
      browser: DEST,
      ...overrides,
    },
    hub,
  );
}

function postAction(url, cookie, body, headers = {}) {
  return fetch(`${url}/action`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: new URL(url).origin,
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

test("one auth link shows one card; the human click approves carryover and resolves", async (t) => {
  const f = await fixture(t);
  const receipt = await startAuth(f.hub);
  assert.equal(receipt.kind, "auth");
  assert.equal(receipt.site, "x.com");
  assert.equal(receipt.account, "@acct");
  assert.match(receipt.url, /^http:\/\/127\.0\.0\.1:\d+\/handoff\/[A-Za-z0-9_-]+$/);
  assert.equal(receipt.link, receipt.url);
  assert.deepEqual(receipt.choices, ["use-active", "manual"]);
  assert.equal(receipt.source.available, true);
  assert.equal(receipt.source.mismatch, undefined);

  // The caller cannot self-approve before the human click: booleans are ignored and no export runs.
  const selfApprove = await callCarryover(
    f.dir,
    f.runtime,
    f.service.carryoverWaiting(),
    prepareBody({
      approvalId: receipt.requestId,
      sourceProfile: SRC,
      targetProfile: DEST,
      approve: true,
      approved: true,
    }),
    { now: () => f.clock.now() },
  );
  assert.equal(selfApprove.ok, false);
  assert.match(selfApprove.error, /CARRYOVER_APPROVAL_REQUIRED/);
  assert.equal(f.calls.export.length, 0);

  const page = await fetch(receipt.url);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Sign in to x\.com/);
  assert.match(html, /Account: @acct/);
  assert.match(html, /Use my active x\.com session/);
  assert.match(html, /Sign in manually/);
  assert.doesNotMatch(html, /<script[^>]+src=/);
  const cookie = cookieFrom(page);

  const acted = await postAction(receipt.url, cookie, { action: "use-active" });
  assert.equal(acted.status, 200);
  const body = await acted.json();
  assert.equal(body.ok, true, body.error);
  assert.equal(body.state.status, "verified");
  assert.equal(body.state.site, "x.com");
  assert.equal(f.calls.export.length, 1);
  assert.equal(f.calls.import.length, 1);
  assert.equal(f.calls.export[0].profile, SRC);
  assert.equal(f.calls.export[0].tabId, 11);
  assert.equal(f.calls.import[0].profile, DEST);
  assert.equal(f.calls.import[0].tabId, 7);

  const wire = JSON.stringify(body) + html;
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION])
    assert.equal(wire.includes(secret), false, `${secret} leaked`);
  for (const file of await readdir(f.dir)) {
    const text = await readFile(join(f.dir, file), "utf8");
    for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION])
      assert.equal(text.includes(secret), false, `${secret} reached disk in ${file}`);
  }

  // Replaying the same link after the committed click fails closed.
  const replay = await postAction(receipt.url, cookie, { action: "use-active" });
  assert.equal(replay.status, 409);
  // A tampered token is refused.
  const tampered = receipt.url.replace(/\/handoff\/[^/]+$/, "/handoff/tampered-token-value");
  const bad = await postAction(tampered, cookie, { action: "manual" });
  assert.equal(bad.status, 410);
});

test("source active-account mismatch warns before export and allows retry after switching", async (t) => {
  const f = await fixture(t, { sourceAccount: "@exomoon0", account: "@cardsstacked" });
  const receipt = await startAuth(f.hub, { account: "@cardsstacked" });
  assert.equal(receipt.source.available, true);
  assert.equal(receipt.source.activeAccount, "@exomoon0");
  assert.equal(receipt.source.mismatch, true);
  assert.match(
    receipt.source.message,
    /^Currently active on source Chrome: @exomoon0\. Switch to @cardsstacked in Chrome first, then click Approve\.$/,
  );
  const page = await fetch(receipt.url);
  const html = await page.text();
  assert.match(
    html,
    /Currently active on source Chrome: @exomoon0\. Switch to @cardsstacked in Chrome first, then click Approve\./,
  );
  const cookie = cookieFrom(page);

  const blocked = await postAction(receipt.url, cookie, { action: "use-active" });
  assert.equal(blocked.status, 200);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.ok, false);
  assert.match(
    blockedBody.error,
    /Currently active on source Chrome: @exomoon0\. Switch to @cardsstacked in Chrome first, then click Approve\./,
  );
  assert.equal(blockedBody.state.status, "awaiting");
  assert.equal(f.calls.export.length, 0, "mismatch blocks before export");
  assert.equal(f.calls.import.length, 0);

  f.source.set("@cardsstacked");
  const retried = await postAction(receipt.url, cookie, { action: "use-active" });
  assert.equal(retried.status, 200);
  const retriedBody = await retried.json();
  assert.equal(retriedBody.ok, true, retriedBody.error);
  assert.equal(retriedBody.state.status, "verified");
  assert.equal(f.calls.export.length, 1);
  assert.equal(f.calls.import.length, 1);
});

test("manual choice falls back to the existing live viewer; list/stop/expiry fail closed", async (t) => {
  const f = await fixture(t);
  const receipt = await startAuth(f.hub);
  const page = await fetch(receipt.url);
  const cookie = cookieFrom(page);
  const manual = await postAction(receipt.url, cookie, { action: "manual" });
  assert.equal(manual.status, 200);
  const body = await manual.json();
  assert.equal(body.ok, true, body.error);
  assert.equal(body.state.status, "manual");
  assert.match(body.redirect, /^http:\/\/127\.0\.0\.1:\d+\/handoff\/[A-Za-z0-9_-]+$/);
  assert.notEqual(body.redirect, receipt.url);
  const listed = await tabHandoffCall({ tabHandoff: "list" }, f.hub);
  const unified = listed.find((item) => item.id === receipt.requestId);
  assert.equal(unified?.kind, "auth");
  assert.equal(unified?.site, "x.com");
  const replay = await postAction(receipt.url, cookie, { action: "manual" });
  assert.equal(replay.status, 409);

  const second = await startAuth(f.hub, { account: "@acct", ttlSeconds: 30 });
  const secondPage = await fetch(second.url);
  const secondCookie = cookieFrom(secondPage);
  f.clock.advance(31_000);
  f.hub.sweep();
  const expired = await postAction(second.url, secondCookie, { action: "manual" });
  assert.equal(expired.status, 410);
  const expiredPage = await fetch(second.url);
  assert.equal(expiredPage.status, 410);
  const stopped = await tabHandoffCall({ tabHandoff: "stop", id: receipt.requestId }, f.hub);
  assert.equal(stopped.stopped, true);
});

test("auth hand-off opens the site in the destination profile when no matching tab is open", async (t) => {
  const dir = await tempDir(t, "graft-unified-open-");
  const opened = [];
  const browser = {
    connectedBrowsers: () => [
      { clientInstanceId: "091b9308-1ee9-420e-b71f-a564a5a27701", urls: [] },
    ],
    remoteViewLink: () => ({ remoteViewTabs: () => [] }),
    execute: async (_chatId, _toolCallId, raw) => {
      opened.push(raw);
      return JSON.stringify({
        steps: [
          {
            result: {
              kind: "tab",
              tab: {
                target: { tabId: 21 },
                url: "https://x.com/login",
                title: "X",
              },
            },
          },
        ],
      });
    },
  };
  const service = new UnifiedHandoffService({
    browser,
    directory: dir,
    hostName: "box-host",
    now: () => NOW,
    observeSource: async () => undefined,
  });
  const prepared = await service.start({
    requestId: "w0123456789abcdef0123",
    kind: "auth",
    site: "x.com",
    account: "@acct",
    expiresAt: NOW + 60_000,
    browser: "091b9308-1ee9-420e-b71f-a564a5a27701",
  });
  assert.equal(prepared.destTabId, 21);
  assert.equal(prepared.destUrl, "https://x.com/login");
  assert.equal(opened.length, 1);
  assert.equal(opened[0].steps[0].op, "openTab");
  assert.equal(opened[0].steps[0].url, "https://x.com");
  assert.equal(opened[0].steps[0].clientInstanceId, "091b9308-1ee9-420e-b71f-a564a5a27701");
});

test("F2/J30: a source account change after the card is approved blocks carryover before any export", async (t) => {
  const f = await fixture(t);
  const receipt = await startAuth(f.hub);
  assert.notEqual(receipt.source.mismatch, true, "the source starts on the approved account");
  const page = await fetch(receipt.url);
  const cookie = cookieFrom(page);
  f.source.set("@someoneelse");
  const blocked = await postAction(receipt.url, cookie, { action: "use-active" });
  assert.equal(blocked.status, 200);
  const blockedBody = await blocked.json();
  assert.equal(blockedBody.ok, false);
  assert.match(blockedBody.error, /Currently active on source Chrome: @someoneelse/);
  assert.equal(f.calls.export.length, 0, "zero state leaves the source after approval");
  assert.equal(f.calls.import.length, 0);
  f.source.set("@acct");
  const retried = await postAction(receipt.url, cookie, { action: "use-active" });
  const retriedBody = await retried.json();
  assert.equal(retriedBody.ok, true, retriedBody.error);
  assert.equal(f.calls.export.length, 1);
});

test("F4/J31: the manual live view inherits the waiting auth request's binding", async (t) => {
  const f = await fixture(t);
  const starts = [];
  const original = f.hub.start.bind(f.hub);
  f.hub.start = async (options) => {
    starts.push(options);
    return original(options);
  };
  const receipt = await startAuth(f.hub);
  const page = await fetch(receipt.url);
  const cookie = cookieFrom(page);
  const manual = await postAction(receipt.url, cookie, { action: "manual" });
  assert.equal(manual.status, 200);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].request, {
    id: receipt.requestId,
    kind: "auth",
    expectedAccount: "@acct",
  });
});
