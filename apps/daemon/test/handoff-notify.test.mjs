// Hand-off push notifications: explicit allowlist, strict provider URLs, a durable outbox with
// dedupe/retries/quiet hours, generic lock-screen payloads with only an opaque request id, and a
// redacted local preview store. No real network: resolve/post are mocked.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URLSearchParams } from "node:url";
import test from "node:test";
import {
  HANDOFF_OUTBOX_FILE,
  buildHandoffNotificationPayload,
  createHandoffNotifier,
  handoffNotifyRequest,
  loadHandoffNotifyConfig,
  parseHandoffNotifyConfig,
  quietHoursEnd,
} from "../dist/handoff-notify.js";
import { createRemoteViewRequestId } from "../dist/remote-session-token.js";
import { REMOTE_VIEW_FILE, RemoteViewStore } from "../dist/remote-view-store.js";

const BROWSER = "6a1d6f0e-1b2c-4d5e-8f90-112233445566";
const T0 = new Date("2026-12-17T10:00:00.000Z");

function entry(overrides = {}) {
  return {
    id: "wentry1",
    state: "waiting",
    message: "Please sign in with token=supersecret123",
    kind: "auth",
    since: "2026-12-17T09:59:00.000Z",
    tabId: 12,
    url: "https://www.example.com/login?token=urlsecret&session=abc#frag",
    clientInstanceId: BROWSER,
    ...overrides,
  };
}

const WEBHOOK = {
  provider: "webhook",
  url: "https://hooks.example.test/graft",
  remoteViewBaseUrl: "https://graft.example.test",
  allowedSites: ["example.com"],
  linkTtlSeconds: 600,
  maxAttempts: 3,
  retryBaseMs: 1000,
  timeoutMs: 1000,
};

function fakeDeps(responses = [200]) {
  const requests = [];
  const logs = [];
  let now = T0;
  return {
    requests,
    logs,
    setNow: (date) => {
      now = date;
    },
    deps: {
      resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      post: async (pinned, headers, body) => {
        requests.push({ url: pinned.url.toString(), headers, body });
        const status = responses[Math.min(requests.length - 1, responses.length - 1)] ?? 200;
        return { status, location: "" };
      },
      now: () => now,
      log: (line) => logs.push(line),
    },
  };
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "graft-notify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function notifier(dir, config, fake) {
  return createHandoffNotifier({
    directory: dir,
    env: { GRAFT_HANDOFF_NOTIFY: JSON.stringify(config) },
    deps: fake.deps,
    autoSchedule: false,
    log: (line) => fake.logs.push(line),
  });
}

test("notify config requires an allowlist and rejects unsafe URLs and unknown keys", () => {
  const parsed = parseHandoffNotifyConfig(WEBHOOK);
  assert.deepEqual(parsed.allowedSites, ["example.com"]);
  assert.equal(parsed.linkTtlSeconds, 600);
  assert.equal(parsed.maxAttempts, 3);
  assert.equal(parsed.retryBaseMs, 1000);

  const invalid = (patch, pattern) =>
    assert.throws(() => parseHandoffNotifyConfig({ ...WEBHOOK, ...patch }), pattern);
  invalid({ allowedSites: undefined }, /allowedSites/);
  invalid({ allowedSites: [] }, /allowedSites/);
  invalid({ allowedSites: ["not a site"] }, /not a site/);
  invalid({ unexpected: true }, /unknown key/);
  invalid({ url: "https://user:pass@hooks.example.test/x" }, /user name/);
  invalid({ url: "https://hooks.example.test/x?token=1" }, /query string/);
  invalid({ url: "https://hooks.example.test/x#frag" }, /query string or fragment/);
  invalid({ provider: "smtp" }, /provider/);
  invalid({ quietHours: { start: "25:00", end: "07:00" } }, /HH:MM/);
  invalid({ quietHours: { start: "22:00", end: "22:00" } }, /differ/);
  invalid({ quietHours: { start: "22:00", end: "07:00", timezone: "Mars/Olympus" } }, /zone/);
  invalid({ quietHours: { start: "22:00", end: "07:00", extra: 1 } }, /unknown key/);

  const clamped = parseHandoffNotifyConfig({
    ...WEBHOOK,
    linkTtlSeconds: 1,
    maxAttempts: 99,
    retryBaseMs: 1,
    timeoutMs: 999999,
  });
  assert.equal(clamped.linkTtlSeconds, 30);
  assert.equal(clamped.maxAttempts, 10);
  assert.equal(clamped.retryBaseMs, 500);
  assert.equal(clamped.timeoutMs, 30_000);

  const ntfy = parseHandoffNotifyConfig({
    ...WEBHOOK,
    provider: "ntfy",
    topic: "graft-handoffs",
    token: "tk_provider",
    url: "https://ntfy.example.test",
  });
  assert.equal(ntfy.provider, "ntfy");
  assert.equal(ntfy.topic, "graft-handoffs");
  assert.throws(
    () => parseHandoffNotifyConfig({ ...WEBHOOK, provider: "ntfy", topic: "bad topic!" }),
    /topic/,
  );
  assert.throws(
    () => parseHandoffNotifyConfig({ ...WEBHOOK, provider: "pushover", token: "app" }),
    /token and user/,
  );
});

test("notify config loads from env or handoff-notify.json; absent is a no-op", async (t) => {
  const dir = await tempDir(t);
  assert.equal(await loadHandoffNotifyConfig(dir, {}), undefined);
  const fromEnv = await loadHandoffNotifyConfig(dir, {
    GRAFT_HANDOFF_NOTIFY: JSON.stringify(WEBHOOK),
  });
  assert.equal(fromEnv?.provider, "webhook");
  await import("node:fs/promises").then(({ writeFile }) =>
    writeFile(join(dir, "handoff-notify.json"), JSON.stringify({ ...WEBHOOK, maxAttempts: 2 })),
  );
  const fromFile = await loadHandoffNotifyConfig(dir, {});
  assert.equal(fromFile?.maxAttempts, 2);
});

test("payload and provider requests carry only an opaque request id and generic text", () => {
  const requestId = createRemoteViewRequestId();
  assert.match(requestId, /^[A-Za-z0-9_-]{16,64}$/);
  const payload = buildHandoffNotificationPayload(
    { requestId, expiresAt: "2026-12-17T10:10:00.000Z" },
    { remoteViewBaseUrl: "https://graft.example.test" },
  );
  assert.deepEqual(Object.keys(payload).sort(), [
    "event",
    "expiresAt",
    "link",
    "message",
    "requestId",
    "title",
  ]);
  assert.equal(payload.title, "Graft needs you");
  assert.equal(payload.message, "Open Graft to review this request.");
  assert.equal(payload.link, `https://graft.example.test/remote-view/requests/${requestId}`);
  assert.ok(!payload.link.includes("?"));
  assert.ok(!JSON.stringify(payload).includes("token"));

  const config = parseHandoffNotifyConfig(WEBHOOK);
  const webhook = handoffNotifyRequest(config, payload);
  assert.equal(webhook.url, WEBHOOK.url);
  assert.equal(webhook.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(webhook.body), payload);

  const ntfyConfig = parseHandoffNotifyConfig({
    ...WEBHOOK,
    provider: "ntfy",
    topic: "graft-handoffs",
    token: "tk_provider_secret",
    url: "https://ntfy.example.test",
  });
  const ntfy = handoffNotifyRequest(ntfyConfig, payload);
  assert.equal(ntfy.url, "https://ntfy.example.test/");
  assert.equal(ntfy.headers.authorization, "Bearer tk_provider_secret");
  assert.ok(!ntfy.body.includes("tk_provider_secret"));
  const ntfyBody = JSON.parse(ntfy.body);
  assert.equal(ntfyBody.click, payload.link);
  assert.equal(ntfyBody.title, payload.title);
  assert.equal(ntfyBody.message, payload.message);

  const pushoverConfig = parseHandoffNotifyConfig({
    ...WEBHOOK,
    provider: "pushover",
    token: "app-token",
    user: "user-key",
    url: undefined,
  });
  const pushover = handoffNotifyRequest(pushoverConfig, payload);
  assert.equal(pushover.url, "https://api.pushover.net/1/messages.json");
  assert.ok(!pushover.url.includes("?"));
  const form = new URLSearchParams(pushover.body);
  assert.equal(form.get("token"), "app-token");
  assert.equal(form.get("user"), "user-key");
  assert.equal(form.get("url"), payload.link);
  assert.equal(form.get("title"), payload.title);
  assert.equal(form.get("message"), payload.message);
});

test("outbox retries with backoff, dedupes by entry id, and persists delivered state", async (t) => {
  const dir = await tempDir(t);
  const fake = fakeDeps([500, 200]);
  const notify = notifier(dir, WEBHOOK, fake);

  const first = await notify.notify(entry({ id: "w1" }), T0);
  assert.equal(first.queued, true);
  assert.match(first.requestId, /^[A-Za-z0-9_-]{16,64}$/);
  assert.equal(fake.requests.length, 1);
  const outbox1 = JSON.parse(await readFile(join(dir, HANDOFF_OUTBOX_FILE), "utf8"));
  assert.equal(outbox1.items.length, 1);
  assert.equal(outbox1.items[0].attempts, 1);
  assert.equal(outbox1.items[0].status, "pending");
  assert.equal(outbox1.items[0].nextAttemptAt, new Date(T0.getTime() + 1000).toISOString());
  assert.equal(outbox1.items[0].site, "example.com");

  const duplicate = await notify.notify(entry({ id: "w1" }), T0);
  assert.equal(duplicate.deduped, true);
  assert.equal(duplicate.requestId, first.requestId);
  assert.equal(fake.requests.length, 1, "dedupe never sends a second request");

  const early = await notify.processDue(new Date(T0.getTime() + 500));
  assert.equal(early.attempted, 0);
  assert.equal(fake.requests.length, 1);

  const second = await notify.processDue(new Date(T0.getTime() + 1000));
  assert.equal(second.delivered, 1);
  assert.equal(fake.requests.length, 2);
  const outbox2 = JSON.parse(await readFile(join(dir, HANDOFF_OUTBOX_FILE), "utf8"));
  assert.equal(outbox2.items[0].status, "delivered");
  assert.equal(outbox2.items[0].attempts, 2);
  const after = await notify.processDue(new Date(T0.getTime() + 60_000));
  assert.equal(after.attempted, 0, "a delivered item is never retried");
});

test("a pending outbox item resumes after restart and stops at maxAttempts", async (t) => {
  const dir = await tempDir(t);
  const config = { ...WEBHOOK, maxAttempts: 3, retryBaseMs: 1000 };
  const first = notifier(dir, config, fakeDeps([500, 500, 500]));
  await first.notify(entry({ id: "restart" }), T0);
  first.close();

  const resumed = fakeDeps([500, 500]);
  const second = notifier(dir, config, resumed);
  const one = await second.processDue(new Date(T0.getTime() + 1000));
  assert.equal(one.failed, 1);
  assert.equal(resumed.requests.length, 1);
  const two = await second.processDue(new Date(T0.getTime() + 3000));
  assert.equal(two.failed, 1);
  assert.equal(resumed.requests.length, 2);
  const outbox = JSON.parse(await readFile(join(dir, HANDOFF_OUTBOX_FILE), "utf8"));
  assert.equal(outbox.items[0].status, "failed");
  assert.equal(outbox.items[0].attempts, 3);
  const done = await second.processDue(new Date(T0.getTime() + 600_000));
  assert.equal(done.attempted, 0);
});

test("quiet hours defer delivery until the window ends", async (t) => {
  const dir = await tempDir(t);
  const config = {
    ...WEBHOOK,
    quietHours: { start: "22:00", end: "07:00", timezone: "UTC" },
  };
  const fake = fakeDeps([200]);
  const notify = notifier(dir, config, fake);
  const late = new Date("2026-12-17T23:00:00.000Z");
  const result = await notify.notify(entry({ id: "quiet1" }), late);
  assert.equal(result.queued, true);
  assert.equal(fake.requests.length, 0);
  assert.equal(result.nextAttemptAt, "2026-12-18T07:00:00.000Z");
  const stored = JSON.parse(await readFile(join(dir, REMOTE_VIEW_FILE), "utf8"));
  assert.equal(
    stored.requests[result.requestId].expiresAt,
    "2026-12-18T07:10:00.000Z",
    "link expiry starts after quiet hours",
  );

  const during = await notify.processDue(new Date("2026-12-18T02:00:00.000Z"));
  assert.equal(during.attempted, 0);
  assert.equal(fake.requests.length, 0);

  const morning = await notify.processDue(new Date("2026-12-18T07:00:00.000Z"));
  assert.equal(morning.delivered, 1);
  assert.equal(fake.requests.length, 1);
  assert.equal(quietHoursEnd(late, config.quietHours)?.toISOString(), "2026-12-18T07:00:00.000Z");
  assert.equal(
    quietHoursEnd(new Date("2026-12-18T06:59:00.000Z"), config.quietHours)?.toISOString(),
    "2026-12-18T07:00:00.000Z",
  );
  assert.equal(quietHoursEnd(new Date("2026-12-18T12:00:00.000Z"), config.quietHours), undefined);
  // 16:30Z is 22:00 in Asia/Kolkata; the quiet window ends at 07:00 IST (01:30Z).
  const kolkata = { start: "22:00", end: "07:00", timezone: "Asia/Kolkata" };
  assert.equal(
    quietHoursEnd(new Date("2026-12-17T16:30:00.000Z"), kolkata)?.toISOString(),
    "2026-12-18T01:30:00.000Z",
  );
});

test("sites outside allowedSites are never queued or notified", async (t) => {
  const dir = await tempDir(t);
  const fake = fakeDeps([200]);
  const notify = notifier(dir, WEBHOOK, fake);
  const skipped = await notify.notify(entry({ id: "nope", url: "https://evil.example/login" }), T0);
  assert.equal(skipped.skipped, "site is not in allowedSites");
  assert.equal(fake.requests.length, 0);
  await assert.rejects(readFile(join(dir, HANDOFF_OUTBOX_FILE), "utf8"), /ENOENT/);
  const sub = await notify.notify(entry({ id: "sub", url: "https://login.example.com/check" }), T0);
  assert.equal(sub.skipped, "site is not in allowedSites");
  assert.equal(fake.requests.length, 0);
});

test("push payload has no page details/secrets; preview is redacted; errors scrub tokens", async (t) => {
  const dir = await tempDir(t);
  const config = {
    ...WEBHOOK,
    provider: "webhook",
    url: "https://hooks.example.test/graft",
  };
  const fake = fakeDeps([200]);
  const notify = notifier(dir, config, fake);
  const item = entry({
    id: "secret1",
    routineTitle: "Sign in to example",
    url: "https://user:pass@www.example.com/login?token=urlsecret&session=abc#frag",
  });
  const result = await notify.notify(item, T0);
  assert.equal(result.queued, true);
  const sent = fake.requests[0];
  assert.ok(!sent.url.includes("token"));
  assert.ok(!sent.body.includes("urlsecret"));
  assert.ok(!sent.body.includes("supersecret123"));
  assert.ok(!sent.body.includes("Please sign in"));
  assert.ok(!sent.body.includes("example.com"));
  const body = JSON.parse(sent.body);
  assert.equal(body.requestId, result.requestId);
  assert.equal(body.link, `https://graft.example.test/remote-view/requests/${result.requestId}`);

  const stored = JSON.parse(await readFile(join(dir, REMOTE_VIEW_FILE), "utf8"));
  const record = stored.requests[result.requestId];
  assert.equal(record.url, "https://www.example.com/login");
  assert.equal(record.site, "example.com");
  assert.match(record.message, /<redacted>/);
  assert.ok(!record.message.includes("supersecret123"));
  assert.equal(record.title, "Sign in to example");
  assert.ok(!JSON.stringify(stored).includes("urlsecret"));
  assert.ok(!JSON.stringify(stored).includes("session=abc"));

  const failingDir = await tempDir(t);
  const failing = fakeDeps([500]);
  const ntfyConfig = {
    ...WEBHOOK,
    provider: "ntfy",
    topic: "graft-handoffs",
    token: "tk_supersecret_token",
    url: "https://ntfy.example.test",
  };
  const failNotifier = notifier(failingDir, ntfyConfig, failing);
  failing.deps.post = async () => {
    throw new Error("POST https://ntfy.example.test/x?token=tk_supersecret_token failed");
  };
  await failNotifier.notify(entry({ id: "err1" }), T0);
  assert.ok(failing.logs.some((line) => /attempt 1 failed/.test(line)));
  for (const line of failing.logs) {
    assert.ok(!line.includes("tk_supersecret_token"), line);
    assert.ok(!line.includes("supersecret123"), line);
  }
});

test("preview store redacts, dedupes, expires, and records open/dismiss exchanges", async (t) => {
  const dir = await tempDir(t);
  const store = new RemoteViewStore(dir, () => T0.getTime());
  const requestId = createRemoteViewRequestId();
  const record = await store.create(entry({ id: "p1" }), requestId, T0, 60);
  assert.equal(record.url, "https://www.example.com/login");
  assert.match(record.message, /<redacted>/);
  assert.equal(record.status, "pending");
  assert.equal(record.expiresAt, new Date(T0.getTime() + 60_000).toISOString());

  const sameEntry = await store.create(entry({ id: "p1" }), createRemoteViewRequestId(), T0, 60);
  assert.equal(sameEntry.requestId, requestId, "dedupes on the entry id");
  const preview = await store.preview(requestId, T0);
  assert.equal(preview.requestId, requestId);
  assert.equal(preview.status, "pending");
  await assert.rejects(store.preview("short", T0), /invalid/);
  await assert.rejects(
    store.preview(createRemoteViewRequestId(), T0),
    (error) => error.code === "not_found",
  );

  const opened = await store.exchange(requestId, "open", new Date(T0.getTime() + 1000));
  assert.equal(opened.status, "opened");
  const reopened = new RemoteViewStore(dir, () => T0.getTime());
  const persisted = await reopened.preview(requestId, new Date(T0.getTime() + 2000));
  assert.equal(persisted.status, "opened");
  await assert.rejects(
    reopened.exchange(requestId, "open", new Date(T0.getTime() + 3000)),
    (error) => error.code === "opened",
  );
  const dismissId = createRemoteViewRequestId();
  await reopened.create(entry({ id: "p-dismiss" }), dismissId, T0, 60);
  const dismissed = await reopened.exchange(dismissId, "dismiss", new Date(T0.getTime() + 3000));
  assert.equal(dismissed.status, "dismissed");
  await assert.rejects(
    reopened.exchange(dismissId, "open", new Date(T0.getTime() + 4000)),
    (error) => error.code === "dismissed",
  );
  const expiredId = createRemoteViewRequestId();
  await reopened.create(entry({ id: "p2" }), expiredId, T0, 30);
  await assert.rejects(
    reopened.preview(expiredId, new Date(T0.getTime() + 31_000)),
    (error) => error.code === "expired",
  );
});
