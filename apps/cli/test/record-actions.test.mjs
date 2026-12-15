// End-to-end fixture for the recorder acceptance gap: drive the stop-time collector with
// fixture trace streams (chat trace + session-trace lines + film beats) carrying a
// navigation, a click, a typed secret, a cookie/auth header and token-shaped URLs/keys,
// and prove events.json gains real clip-relative action metadata with zero leakage.
// Pure node: no browser, no ffmpeg, no daemon.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  collectRecordEvents,
  eventsFromTrace,
  eventsFromTraceRecords,
  safeEventUrl,
  writeEvents,
} from "../dist/record-events.js";
import { sanitizeTraceActions } from "../dist/trace-log.js";
import { collectStopEvents } from "../dist/record-cmd.js";

const T0 = 1_700_000_000_000;
const SECRETS = [
  "hunter2-typed-password",
  "session-cookie-value-123",
  "Bearer abcdefghijklmnopqrstuvwxyz",
  "SUPERSECRETTOKEN",
  "otp-987654",
  "mysecretmessage",
];

// A chat trace as the engine emitted it, secrets riding in fields the recorder must drop.
const chatTrace = {
  chatId: "c1",
  trace: [
    {
      actions: [
        {
          kind: "navigate",
          tabId: 7,
          tStart: T0 + 100,
          url: "https://shop.test/checkout?token=SUPERSECRETTOKEN#pay",
          cookie: `session=${SECRETS[1]}`,
          headers: { Authorization: SECRETS[2], Cookie: `session=${SECRETS[1]}` },
        },
        {
          kind: "click",
          tabId: 7,
          tStart: T0 + 450,
          box: { x: 40, y: 60, width: 20, height: 10 },
          text: "Buy",
        },
        {
          kind: "fill",
          tabId: 7,
          tStart: T0 + 600,
          point: { x: 5, y: 6 },
          text: SECRETS[0],
          name: "Password",
          sensitive: true,
        },
        { kind: "press", tabId: 7, tStart: T0 + 700, text: SECRETS[3] },
        { kind: "press", tabId: 7, tStart: T0 + 750, text: "Enter" },
        {
          kind: "scroll",
          tabId: 7,
          tStart: T0 + 900,
          scroll: { x: 0, y: 300, direction: "down" },
        },
        { kind: "switchTab", tabId: 8, tStart: T0 + 1000, text: "Results" },
      ],
    },
  ],
};

// The same run as session-trace lines (`graft trace` file) with per-action metadata.
const traceRecords = [
  {
    ts: new Date(T0 + 1200).toISOString(),
    session: "demo",
    tabId: 7,
    op: "browser_code",
    durationMs: 1100,
    ok: true,
    actionsCompleted: true,
    url: "https://shop.test/checkout?token=SUPERSECRETTOKEN",
    actions: [
      {
        op: "navigate",
        tabId: 7,
        tStart: T0 + 100,
        url: "https://shop.test/checkout?token=SUPERSECRETTOKEN",
      },
      {
        op: "click",
        tabId: 7,
        tStart: T0 + 450,
        box: { x: 40, y: 60, width: 20, height: 10 },
        label: "Buy",
        role: "button",
        name: "Buy",
      },
      {
        op: "fill",
        tabId: 7,
        tStart: T0 + 600,
        point: { x: 5, y: 6 },
        label: SECRETS[0],
        text: SECRETS[0],
        cookie: `session=${SECRETS[1]}`,
      },
      { op: "press", tabId: 7, tStart: T0 + 800, label: SECRETS[4], key: SECRETS[4] },
    ],
  },
  // An older-daemon line with no actions: the URL fallback still lands a navigate.
  {
    ts: new Date(T0 + 2000).toISOString(),
    session: "demo",
    tabId: 9,
    op: "browser_code",
    durationMs: 500,
    ok: true,
    actionsCompleted: true,
    url: "https://shop.test/done?ref=SUPERSECRETTOKEN",
  },
];

const beats = [
  { beat: "sound", at: T0 + 300, cue: "tick", text: SECRETS[5] },
  { beat: "prompt", at: T0 - 50, text: "before the clip" },
];

function assertNoSecrets(events) {
  const json = JSON.stringify(events);
  for (const secret of SECRETS) assert.equal(json.includes(secret), false, `leaked: ${secret}`);
  assert.equal(json.includes("?token="), false, "query string leaked");
  assert.equal(json.includes("#pay"), false, "fragment leaked");
  assert.equal(/cookie|authorization/i.test(json), false, "cookie/auth leaked");
  return json;
}

test("collector emits non-empty navigation/click events with clip-relative ordered times", () => {
  const events = collectRecordEvents({ t0: T0, trace: chatTrace, records: traceRecords, beats });
  assert.ok(events.length >= 6, `expected real actions, got ${events.length}`);
  const kinds = events.map((e) => e.kind);
  assert.ok(kinds.includes("navigate"));
  assert.ok(kinds.includes("click"));
  assert.ok(kinds.includes("type"));
  assert.ok(kinds.includes("press"));
  assert.ok(kinds.includes("scroll"));
  assert.ok(kinds.includes("tab-switch"));
  for (const e of events) {
    assert.ok(e.tMs >= 0 && e.tMs === e.t, `bad clip time on ${e.kind}`);
    assert.equal(e.at - T0, e.tMs);
  }
  assert.ok(
    events.every((e, i) => i === 0 || e.tMs >= events[i - 1].tMs),
    "ordered",
  );
  const nav = events.find((e) => e.kind === "navigate");
  assert.equal(nav.url, "https://shop.test/checkout");
  assert.equal(nav.tMs, 100);
  assert.ok(events.some((e) => e.kind === "click" && e.tMs === 450 && e.tabId === 7));
  assertNoSecrets(events);
});

test("typed values, token keys and sensitive labels never reach the event text", () => {
  const fromTrace = eventsFromTrace(chatTrace, T0);
  const type = fromTrace.find((e) => e.kind === "type");
  assert.equal(type.text, undefined, "fill carries no typed value");
  assert.equal(type.name, undefined, "sensitive field name dropped");
  const presses = fromTrace.filter((e) => e.kind === "press");
  assert.deepEqual(
    presses.map((e) => e.text),
    [undefined, "Enter"],
  );
  const fromRecords = eventsFromTraceRecords(traceRecords, T0);
  const recordType = fromRecords.find((e) => e.kind === "type");
  assert.equal(recordType.text, undefined);
  assertNoSecrets([...fromTrace, ...fromRecords]);
});

test("the written events.json round-trips the actions with no sensitive content anywhere", async () => {
  const folder = await mkdtemp(join(tmpdir(), "graft-record-actions-"));
  try {
    const events = collectRecordEvents({ t0: T0, records: traceRecords, beats });
    const path = await writeEvents(folder, {
      version: 1,
      recorder: "graft",
      clock: "clip",
      clip: {
        file: "clip.mp4",
        source: "window",
        width: 1280,
        height: 800,
        fps: 30,
        startedAt: T0,
        durationMs: 2000,
        frames: 60,
      },
      events,
    });
    const text = await readFile(path, "utf8");
    const back = JSON.parse(text);
    assert.ok(back.events.length >= 4);
    assert.ok(back.events.some((e) => e.kind === "navigate" && e.tMs === 100));
    assert.ok(back.events.some((e) => e.kind === "click" && e.tMs === 450));
    assert.ok(back.events.every((e) => e.tMs >= 0 && e.tMs === e.t));
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, `leaked: ${secret}`);
    assert.equal(/cookie|authorization/i.test(text), false);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("duplicate actions from overlapping sources are logged once", () => {
  const events = collectRecordEvents({ t0: T0, trace: chatTrace, records: traceRecords });
  const clicks = events.filter((e) => e.kind === "click" && e.tMs === 450);
  assert.equal(clicks.length, 1);
});

test("sanitizeTraceActions drops secret-shaped fields before they touch disk", () => {
  const clean = sanitizeTraceActions([
    {
      op: "click",
      tabId: 3,
      tStart: T0 + 10,
      label: "Buy",
      text: SECRETS[0],
      cookie: `session=${SECRETS[1]}`,
      headers: { Authorization: SECRETS[2] },
      url: "https://a.test/x?token=SUPERSECRETTOKEN",
    },
    { op: "fill", tabId: 3, tStart: T0 + 20, label: "Password", name: "Password" },
  ]);
  const json = JSON.stringify(clean);
  for (const secret of SECRETS) assert.equal(json.includes(secret), false, `leaked: ${secret}`);
  assert.equal(clean[0].label, "Buy");
  assert.equal(clean[0].url, "https://a.test/x");
  assert.equal(clean[1].label, undefined);
});

test("stop-time collection reads the on-disk session trace inside the clip window", async () => {
  const home = await mkdtemp(join(tmpdir(), "graft-record-trace-"));
  const previous = process.env.GRAFT_DATA_DIR;
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(home, "traces"), { recursive: true });
    // One line inside the clip (with a secret riding along), one after it (must not land).
    const lines = [
      JSON.stringify({
        ts: new Date(T0 + 1200).toISOString(),
        session: "demo",
        tabId: 7,
        op: "browser_code",
        durationMs: 1100,
        ok: true,
        actionsCompleted: true,
        url: "https://shop.test/checkout?token=SUPERSECRETTOKEN",
        actions: traceRecords[0].actions,
        cookie: `session=${SECRETS[1]}`,
      }),
      JSON.stringify({
        ts: new Date(T0 + 60_000).toISOString(),
        session: "demo",
        tabId: 7,
        op: "browser_code",
        durationMs: 100,
        ok: true,
        actionsCompleted: true,
        url: "https://shop.test/later",
        actions: [{ op: "click", tabId: 7, tStart: T0 + 59_000, label: "Late" }],
      }),
    ];
    await writeFile(join(home, "traces", "demo.jsonl"), `${lines.join("\n")}\n`);
    process.env.GRAFT_DATA_DIR = join(home, "data");
    const { events, traced } = await collectStopEvents(
      { startedAt: T0, chatId: "demo" },
      T0 + 5000,
    );
    assert.equal(traced, true);
    assert.ok(events.some((e) => e.kind === "navigate" && e.tMs === 100 && e.tabId === 7));
    assert.ok(events.some((e) => e.kind === "click" && e.tMs === 450));
    assert.equal(
      events.some((e) => e.tMs === 59_000),
      false,
      "after-window action excluded",
    );
    assertNoSecrets(events);
    // Without --chat the same lines are found across sessions (recorder's own excluded).
    const all = await collectStopEvents({ startedAt: T0 }, T0 + 5000);
    assert.ok(all.events.some((e) => e.kind === "click" && e.tMs === 450));
  } finally {
    if (previous === undefined) delete process.env.GRAFT_DATA_DIR;
    else process.env.GRAFT_DATA_DIR = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test("safeEventUrl keeps origin+path only", () => {
  assert.equal(
    safeEventUrl("https://user:pw@a.test:8443/p?q=SUPERSECRETTOKEN#f"),
    "https://a.test:8443/p",
  );
  assert.equal(safeEventUrl(""), undefined);
});
