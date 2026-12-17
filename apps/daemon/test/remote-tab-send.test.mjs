// The receiving half of `graft tab send`: strict schema, forbidden/secret field refusal,
// sanitized URL checks, inbox persistence and opening tabs through browser_code. A fake browser
// records the code cells; no real Chrome is involved.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { CoreTabReceiveResultSchema } from "@graft/protocol";
import { handleCoreTabReceive } from "../dist/remote-tab-send.js";

function socket() {
  return {
    readyState: WebSocket.OPEN,
    sent: [],
    send(text) {
      this.sent.push(JSON.parse(text));
    },
  };
}

function fakeBrowser(respond) {
  const cells = [];
  return {
    cells,
    browser: {
      async execute(_chatId, _toolCallId, input) {
        const code = input?.codeCell?.code ?? "";
        cells.push(code);
        const urls = JSON.parse(/const urls = (\[.*?\]);\n/s.exec(code)?.[1] ?? "[]");
        const value = respond ? respond(urls, cells.length) : { opened: urls, errors: [] };
        return JSON.stringify({ value });
      },
    },
  };
}

async function waitFor(predicate, label = "reply") {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function tempDir(t) {
  return mkdtemp(join(tmpdir(), "graft-tab-receive-")).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

function request(overrides = {}) {
  return {
    kind: "core.tab.receive",
    requestId: randomUUID(),
    from: "laptop",
    tabs: [
      {
        url: "https://www.example.com/login?tab=1",
        title: "Sign in",
        active: true,
        groupId: 2,
        groupTitle: "Work",
      },
    ],
    sites: [
      {
        site: "example.com",
        abilities: [
          {
            name: "read-inbox",
            site: "example.com",
            description: "Read messages",
            effect: "read",
            inputs: { type: "object", properties: { folder: { type: "string" } } },
            ways: ["api"],
            digest: "sha256:abc123",
          },
        ],
        notes: [{ kind: "quirk", key: "polling", value: "Checkout refreshes slowly" }],
      },
    ],
    ...overrides,
  };
}

async function send(browser, dir, body) {
  const ws = socket();
  const handled = handleCoreTabReceive(ws, body, browser, dir);
  if (handled) await waitFor(() => ws.sent.length > 0);
  return { handled, ws, result: ws.sent[0] };
}

test("valid handoff opens tabs, saves a private inbox bundle and reports counts", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const body = request();
  const { handled, result } = await send(browser, dir, body);
  assert.equal(handled, true);
  assert.equal(result.kind, "core.tab.receive.result");
  assert.equal(result.requestId, body.requestId);
  assert.equal(result.ok, true);
  assert.equal(result.opened, 1);
  assert.equal(result.tabs, 1);
  assert.equal(result.abilities, 1);
  assert.equal(result.notes, 1);
  assert.equal(result.error, undefined);
  assert.equal(cells.length, 1);
  assert.ok(cells[0].includes("await browser.openTab(url"));
  assert.ok(cells[0].includes("https://www.example.com/login?tab=1"));
  assert.ok(!cells[0].includes("closeTab"));

  const inbox = join(dir, "remote-inbox", `${body.requestId}.json`);
  const bundle = JSON.parse(await readFile(inbox, "utf8"));
  assert.equal(bundle.version, 1);
  assert.equal(bundle.from, "laptop");
  assert.equal(bundle.tabs[0].url, "https://www.example.com/login?tab=1");
  assert.equal(bundle.sites[0].abilities[0].name, "read-inbox");
  assert.equal(bundle.sites[0].notes[0].key, "polling");
  assert.equal((await stat(inbox)).mode & 0o777, 0o600);
});

test("unknown kinds are ignored and invalid ids get no reply", async (t) => {
  const dir = await tempDir(t);
  const { browser } = fakeBrowser();
  const ws = socket();
  assert.equal(handleCoreTabReceive(ws, { kind: "other" }, browser, dir), false);
  assert.equal(
    handleCoreTabReceive(ws, { ...request(), requestId: "not-a-uuid" }, browser, dir),
    true,
  );
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(ws.sent.length, 0);
});

test("strict schema and forbidden/secret fields are refused without opening or saving", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const cases = [
    [{ ...request(), extra: true }, /INVALID_INPUT/],
    [
      request({ tabs: [{ url: "https://example.com/", cookies: [{ name: "sid" }] }] }),
      /INVALID_INPUT/,
    ],
    [
      request({
        sites: [
          {
            site: "example.com",
            abilities: [
              {
                name: "bad",
                site: "example.com",
                effect: "read",
                inputs: { type: "object", properties: { password: { type: "string" } } },
                ways: ["api"],
                digest: "d",
              },
            ],
            notes: [],
          },
        ],
      }),
      /forbidden field/,
    ],
    [
      request({
        sites: [
          {
            site: "example.com",
            abilities: [],
            notes: [{ kind: "quirk", key: "token", value: "abc" }],
          },
        ],
      }),
      /forbidden field|secret-named key/,
    ],
    [
      request({ tabs: [{ url: "https://example.com/", title: "Bearer abcdefghijklmnop" }] }),
      /credential/,
    ],
    [
      request({
        sites: [
          {
            site: "example.com",
            abilities: [],
            notes: [
              {
                kind: "quirk",
                key: "hint",
                value: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123456",
              },
            ],
          },
        ],
      }),
      /credential/,
    ],
  ];
  for (const [body, pattern] of cases) {
    const { result } = await send(browser, dir, body);
    assert.equal(result.ok, false);
    assert.match(result.error, pattern);
    assert.equal(result.opened, 0);
  }
  assert.equal(cells.length, 0, "refused payloads never reach browser_code");
  await assert.rejects(
    readFile(join(dir, "remote-inbox", `${cases[0][0].requestId}.json`), "utf8"),
    /ENOENT/,
  );
});

test("unsanitized tab URLs are refused", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const badUrls = [
    ["https://example.com/page#frag", /fragment/],
    ["https://user:pass@example.com/page", /user name or password/],
    ["https://example.com/page?token=secret", /auth or signed/],
    ["https://example.com/page?X-Amz-Signature=abc&X-Amz-Credential=x", /auth or signed/],
    ["https://example.com/page?session=abc", /auth or signed/],
    ["javascript:alert(1)", /INVALID_INPUT/],
    ["file:///etc/passwd", /INVALID_INPUT/],
  ];
  for (const [url, pattern] of badUrls) {
    const { result } = await send(browser, dir, request({ tabs: [{ url }], sites: [] }));
    assert.equal(result.ok, false, url);
    assert.match(result.error, pattern, url);
  }
  assert.equal(cells.length, 0);
});

test("credential-looking note text is scrubbed before saving and opening failures are reported", async (t) => {
  const dir = await tempDir(t);
  const ok = fakeBrowser();
  const body = request({
    tabs: [{ url: "https://example.com/checkout", title: "Checkout" }],
    sites: [
      {
        site: "example.com",
        abilities: [],
        notes: [{ kind: "quirk", key: "hint", value: "use token=topsecretvalue here" }],
      },
    ],
  });
  const { result } = await send(ok.browser, dir, body);
  assert.equal(result.ok, true);
  const saved = await readFile(join(dir, "remote-inbox", `${body.requestId}.json`), "utf8");
  assert.ok(!saved.includes("topsecretvalue"));
  assert.match(saved, /<redacted>/);

  const failing = fakeBrowser(() => ({ opened: [], errors: ["remote tab failed"] }));
  const failed = await send(failing.browser, dir, request());
  assert.equal(failed.result.ok, false);
  assert.match(failed.result.error, /remote tab failed/);
});

test("large handoffs are chunked under the code-cell limit", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const tabs = Array.from({ length: 50 }, (_, index) => ({
    url: `https://example.com/${"a".repeat(300)}/${index}`,
  }));
  const { result } = await send(browser, dir, request({ tabs, sites: [] }));
  assert.equal(result.ok, true);
  assert.equal(result.opened, 50);
  assert.ok(cells.length > 1, "large handoffs split into several browser_code cells");
  for (const code of cells) assert.ok(code.length <= 14_000 + 500);
});

test("a repeated request id replays the receipt and never opens duplicate tabs", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const body = request();
  const first = await send(browser, dir, body);
  const second = await send(browser, dir, body);
  assert.equal(first.result.ok, true);
  assert.equal(second.result.ok, true);
  assert.equal(second.result.requestId, body.requestId);
  assert.equal(second.result.opened, 1);
  assert.equal(cells.length, 1, "the same request id must execute once");
  const receiptPath = join(dir, "remote-inbox", `${body.requestId}.receipt.json`);
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.equal(receipt.state, "complete");
  assert.equal(receipt.result.ok, true);
  assert.equal((await stat(receiptPath)).mode & 0o777, 0o600);
});

test("concurrent duplicates with one request id wait for one execution and both get the reply", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const body = request();
  const a = socket();
  const b = socket();
  assert.equal(handleCoreTabReceive(a, body, browser, dir), true);
  assert.equal(handleCoreTabReceive(b, body, browser, dir), true);
  await waitFor(() => a.sent.length > 0 && b.sent.length > 0, "both duplicate replies");
  assert.equal(a.sent[0].ok, true);
  assert.equal(b.sent[0].ok, true);
  assert.equal(cells.length, 1);
});

test("a pending receipt from a crash mid-open returns OUTCOME_UNKNOWN without opening", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "remote-inbox");
  await mkdir(inbox, { recursive: true });
  const body = request();
  await writeFile(
    join(inbox, `${body.requestId}.receipt.json`),
    JSON.stringify({ state: "pending" }),
    { mode: 0o600 },
  );
  const { browser, cells } = fakeBrowser();
  const { result } = await send(browser, dir, body);
  assert.equal(result.ok, false);
  assert.match(result.error, /OUTCOME_UNKNOWN/);
  assert.equal(result.opened, 0);
  assert.equal(cells.length, 0, "an unresolved receipt must not re-open tabs");
});

test("a corrupt receipt also fails closed as OUTCOME_UNKNOWN", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "remote-inbox");
  await mkdir(inbox, { recursive: true });
  const body = request();
  await writeFile(join(inbox, `${body.requestId}.receipt.json`), "{not-json", { mode: 0o600 });
  const { browser, cells } = fakeBrowser();
  const { result } = await send(browser, dir, body);
  assert.equal(result.ok, false);
  assert.match(result.error, /OUTCOME_UNKNOWN/);
  assert.equal(cells.length, 0);
});

const postcondition = { kind: "text", selector: "#status", contains: "Saved" };
const priorStep = {
  id: "fill-form",
  action: "write",
  idempotent: false,
  status: "verified",
  receipt: { effect: "confirmed", outcome: "changed", verification: "satisfied" },
  postcondition: { kind: "visible", selector: "#form" },
};

test("checked action receipts and the last verified step are stored in the result and receipt ledger", async (t) => {
  const dir = await tempDir(t);
  const { browser } = fakeBrowser();
  const body = request({
    action: {
      stepId: "open-tabs",
      kind: "open",
      idempotent: true,
      postcondition: { kind: "text", selector: "#status", contains: "Done" },
    },
    continuation: {
      version: 1,
      sourceHost: "mac",
      profile: { id: "profile-a", name: "work" },
      tabs: [{ host: "mac", profile: { id: "profile-a" }, tabId: 11 }],
      lastVerifiedStep: priorStep,
    },
  });
  const { result } = await send(browser, dir, body);
  CoreTabReceiveResultSchema.parse(result);
  assert.equal(result.ok, true);
  assert.equal(result.actionReceipt.effect, "confirmed");
  assert.equal(result.actionReceipt.outcome, "changed");
  assert.equal(result.actionReceipt.verification, "not_observed");
  assert.match(result.actionReceipt.next, /before retrying/);
  assert.equal(result.lastVerifiedStep.id, "open-tabs");
  assert.equal(result.uncertain, undefined);
  const receipt = JSON.parse(
    await readFile(join(dir, "remote-inbox", `${body.requestId}.receipt.json`), "utf8"),
  );
  assert.equal(receipt.state, "complete");
  assert.equal(receipt.result.actionReceipt.effect, "confirmed");
  assert.equal(receipt.result.lastVerifiedStep.id, "open-tabs");
  const bundle = JSON.parse(
    await readFile(join(dir, "remote-inbox", `${body.requestId}.json`), "utf8"),
  );
  assert.equal(bundle.action.stepId, "open-tabs");
  assert.equal(bundle.continuation.sourceHost, "mac");
});

test("a pending receipt after a submit preserves last verified step/postcondition and never opens again", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "remote-inbox");
  await mkdir(inbox, { recursive: true });
  const body = request({
    action: {
      stepId: "submit-order",
      kind: "submit",
      idempotent: false,
      postcondition,
    },
    continuation: {
      version: 1,
      sourceHost: "mac",
      profile: { id: "profile-a" },
      tabs: [{ host: "mac", profile: { id: "profile-a" }, tabId: 11 }],
      lastVerifiedStep: { ...priorStep, postcondition },
    },
  });
  await writeFile(
    join(inbox, `${body.requestId}.receipt.json`),
    JSON.stringify({
      state: "pending",
      progress: {
        opened: 0,
        total: 1,
        lastVerifiedStep: { ...priorStep, id: "submit-order", action: "submit", postcondition },
        actionReceipt: {
          effect: "unverifiable",
          outcome: "unknown",
          verification: "unknown",
          next: "Inspect the result before retrying. The input may have been delivered.",
        },
      },
    }),
    { mode: 0o600 },
  );
  const { browser, cells } = fakeBrowser();
  const first = await send(browser, dir, body);
  assert.equal(first.result.ok, false);
  assert.match(first.result.error, /OUTCOME_UNKNOWN/);
  assert.equal(first.result.opened, 0);
  assert.equal(first.result.uncertain.outcome, "outcome-unknown");
  assert.equal(first.result.uncertain.stepId, "submit-order");
  assert.equal(first.result.uncertain.next, "inspect_postcondition");
  assert.deepEqual(first.result.uncertain.postcondition, postcondition);
  assert.equal(first.result.lastVerifiedStep.id, "submit-order");
  assert.equal(first.result.actionReceipt.verification, "unknown");
  const second = await send(browser, dir, body);
  assert.equal(second.result.ok, false);
  assert.match(second.result.error, /OUTCOME_UNKNOWN/);
  assert.equal(cells.length, 0, "a pending submit is never replayed blindly");
});

test("a corrupt receipt fails closed and asks the human without executing the write", async (t) => {
  const dir = await tempDir(t);
  const inbox = join(dir, "remote-inbox");
  await mkdir(inbox, { recursive: true });
  const body = request({
    action: { stepId: "submit-order", kind: "submit", idempotent: false },
  });
  await writeFile(join(inbox, `${body.requestId}.receipt.json`), "{not-json", { mode: 0o600 });
  const { browser, cells } = fakeBrowser();
  const { result } = await send(browser, dir, body);
  assert.equal(result.ok, false);
  assert.match(result.error, /OUTCOME_UNKNOWN/);
  assert.equal(result.uncertain.stepId, "submit-order");
  assert.equal(result.uncertain.next, "ask_human");
  assert.equal(cells.length, 0);
});

test("an ambiguous submit failure returns a checked receipt and replay never resubmits", async (t) => {
  const dir = await tempDir(t);
  const body = request({
    action: {
      stepId: "submit-order",
      kind: "submit",
      idempotent: false,
      postcondition,
    },
    continuation: {
      version: 1,
      sourceHost: "mac",
      profile: { id: "profile-a" },
      tabs: [{ host: "mac", profile: { id: "profile-a" }, tabId: 11 }],
      lastVerifiedStep: { ...priorStep, postcondition },
    },
  });
  const failing = fakeBrowser(() => ({ opened: [], errors: ["submit timed out after send"] }));
  const first = await send(failing.browser, dir, body);
  assert.equal(first.result.ok, false);
  assert.equal(first.result.actionReceipt.effect, "unverifiable");
  assert.equal(first.result.actionReceipt.verification, "unknown");
  assert.match(first.result.actionReceipt.next, /before retrying/);
  assert.equal(first.result.uncertain.outcome, "outcome-unknown");
  assert.equal(first.result.uncertain.stepId, "submit-order");
  assert.equal(first.result.uncertain.next, "inspect_postcondition");
  assert.equal(first.result.lastVerifiedStep.id, "fill-form", "prior verified step is preserved");
  assert.equal(failing.cells.length, 1);
  const replay = await send(failing.browser, dir, body);
  assert.equal(replay.result.ok, false);
  assert.equal(replay.result.uncertain.stepId, "submit-order");
  assert.equal(failing.cells.length, 1, "the same request id replays the receipt, not the submit");
});

test("continuation live refs refuse unsanitized expected URLs and forbidden fields", async (t) => {
  const dir = await tempDir(t);
  const { browser, cells } = fakeBrowser();
  const badUrl = request({
    continuation: {
      version: 1,
      sourceHost: "mac",
      profile: { id: "profile-a" },
      tabs: [
        {
          host: "mac",
          profile: { id: "profile-a" },
          tabId: 11,
          expected: { url: "https://example.com/page?token=secret" },
        },
      ],
    },
  });
  const first = await send(browser, dir, badUrl);
  assert.equal(first.result.ok, false);
  assert.match(first.result.error, /refused: continuation live tab expected URL/);
  const badKey = request({
    continuation: {
      version: 1,
      sourceHost: "mac",
      profile: { id: "profile-a" },
      tabs: [{ host: "mac", profile: { id: "profile-a" }, tabId: 11, cookies: [] }],
    },
  });
  const second = await send(browser, dir, badKey);
  assert.equal(second.result.ok, false);
  assert.match(second.result.error, /INVALID_INPUT/);
  assert.equal(cells.length, 0);
});
