// Opt-in implicit-feed guard: a settings-like route or open dialog that triggers a background
// feed request is surfaced (and the destination is remembered), while feed navigation itself and
// the default off setting stay quiet. Fixture is local and uses a generic placeholder origin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BrowserExecutorResultSchema } from "@browserkit/protocol";
import {
  ImplicitFeedGuard,
  implicitFeedGuardNote,
  protectedFeedRoute,
  feedRoute,
} from "../dist/observe/implicit-feed.js";

const fixture = readFileSync(
  new URL("./fixtures/implicit-feed-guard.html", import.meta.url),
  "utf8",
);
const ROUTE = "https://app.fixture.test/settings/account";
const FEED = "https://app.fixture.test/api/timeline/home?count=20";

test("the local fixture is a settings route with a dialog and a background timeline fetch", () => {
  assert.match(fixture, /data-route="\/settings\/account"/);
  assert.match(fixture, /<dialog open/);
  assert.match(fixture, /fetch\("\/api\/timeline\/home/);
  assert.doesNotMatch(fixture, /x\.com|twitter/i);
  assert.equal(protectedFeedRoute(ROUTE, false), true);
  assert.equal(protectedFeedRoute(ROUTE, true), true);
  assert.equal(feedRoute(ROUTE), false);
  assert.equal(feedRoute("https://app.fixture.test/home"), true);
});

test("opt-in off stays quiet; opt-in on flags a dialog-background feed load", () => {
  const guard = new ImplicitFeedGuard();
  const base = {
    routeUrl: ROUTE,
    dialogOpen: true,
    requests: [{ url: FEED, method: "GET", type: "Fetch" }],
  };
  assert.deepEqual(guard.inspect({ ...base, enabled: false }), []);
  const found = guard.inspect({ ...base, enabled: true });
  assert.equal(found.length, 1);
  assert.equal(found[0].reason, "dialog-background-feed");
  assert.equal(found[0].url, "https://app.fixture.test/api/timeline/home");
  assert.equal(found[0].destination, ROUTE);
  assert.match(found[0].evidence, /timeline/);
  assert.match(found[0].evidence, /open dialog/);
  const note = implicitFeedGuardNote(found);
  assert.match(note, /route-triggered|route-triggered/);
  assert.match(note, /no feed navigation was issued/);
  assert.match(note, /do not treat that background feed as requested content/);
});

test("a remembered destination is flagged before the feed request appears", () => {
  const guard = new ImplicitFeedGuard();
  guard.inspect({
    enabled: true,
    routeUrl: ROUTE,
    dialogOpen: false,
    requests: [{ url: FEED, method: "GET", type: "Fetch" }],
  });
  const predicted = guard.inspect({
    enabled: true,
    routeUrl: ROUTE,
    dialogOpen: false,
    requests: [],
  });
  assert.equal(predicted.length, 1);
  assert.equal(predicted[0].reason, "known-destination");
  assert.equal(predicted[0].knownDestination, true);
  assert.match(predicted[0].evidence, /previously loaded a feed implicitly/);
});

test("a feed route itself, explicit feed navigation and non-protected routes are not flagged", () => {
  const guard = new ImplicitFeedGuard();
  const request = [{ url: FEED, method: "GET", type: "Fetch" }];
  assert.deepEqual(
    guard.inspect({
      enabled: true,
      routeUrl: "https://app.fixture.test/home",
      dialogOpen: false,
      requests: request,
    }),
    [],
  );
  assert.deepEqual(
    guard.inspect({
      enabled: true,
      routeUrl: ROUTE,
      dialogOpen: true,
      explicitFeedNavigation: true,
      requests: request,
    }),
    [],
  );
  assert.deepEqual(
    guard.inspect({
      enabled: true,
      routeUrl: "https://app.fixture.test/articles/42",
      dialogOpen: false,
      requests: request,
    }),
    [],
  );
  assert.deepEqual(
    guard.inspect({
      enabled: true,
      routeUrl: ROUTE,
      dialogOpen: false,
      requests: [{ url: "https://app.fixture.test/assets/logo.svg", type: "Image" }],
    }),
    [],
  );
});

test("GraphQL operation names in a request body count as feed loads", () => {
  const guard = new ImplicitFeedGuard();
  const found = guard.inspect({
    enabled: true,
    routeUrl: ROUTE,
    dialogOpen: true,
    requests: [
      {
        url: "https://app.fixture.test/i/api/graphql/abc123",
        method: "POST",
        type: "XHR",
        requestBody: JSON.stringify({ operationName: "HomeTimeline", variables: {} }),
      },
    ],
  });
  assert.equal(found.length, 1);
  assert.match(found[0].evidence, /GraphQL HomeTimeline/);
});

test("implicit feed findings fit the semantic read result schema", () => {
  const parsed = BrowserExecutorResultSchema.parse({
    kind: "semantic",
    source: "website",
    trust: "untrusted",
    target: {
      clientInstanceId: "11111111-1111-4111-8111-111111111111",
      browserRunId: "22222222-2222-4222-8222-222222222222",
      tabId: 7,
      tabIncarnation: "33333333-3333-4333-8333-333333333333",
    },
    documentEpoch: 1,
    snapshotId: "44444444-4444-4444-8444-444444444444",
    url: ROUTE,
    nodes: [],
    truncated: false,
    implicitFeedLoads: [
      {
        url: "https://app.fixture.test/api/timeline/home",
        method: "GET",
        evidence: "GET https://app.fixture.test/api/timeline/home on an open dialog",
        reason: "dialog-background-feed",
        destination: ROUTE,
      },
    ],
  });
  assert.equal(parsed.kind, "semantic");
  assert.equal(parsed.implicitFeedLoads?.length, 1);
});

test("the implicitFeedGuard setting is registered and opt-in off by default", async () => {
  const store = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ ...store }),
        set: async (value) => Object.assign(store, value),
        onChanged: { addListener() {} },
      },
    },
    debugger: {
      attach: async () => undefined,
      detach: async () => undefined,
      sendCommand: async () => ({}),
      getTargets: async () => [],
      onEvent: { addListener() {} },
      onDetach: { addListener() {} },
    },
    runtime: { id: "x" },
    tabs: { onRemoved: { addListener() {} } },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined },
  };
  const { settingsCall } = await import("../dist/native-browser-settings.js");
  const before = await settingsCall({});
  assert.equal(before.implicitFeedGuard.value, false);
  assert.deepEqual(before.implicitFeedGuard.values, [true, false]);
  await settingsCall({ settings: "set", values: { implicitFeedGuard: true } });
  const after = await settingsCall({});
  assert.equal(after.implicitFeedGuard.value, true);
});

test("engineConfig exposes the opt-in setting off by default and on when stored", async () => {
  let stored = {};
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => stored,
        set: async (value) => {
          stored = { ...stored, ...value };
        },
      },
    },
  };
  const { engineConfig } = await import("../dist/engine-config.js");
  assert.equal(await engineConfig.implicitFeedGuard(), false);
  stored = { "graft-implicit-feed-guard": true };
  assert.equal(await engineConfig.implicitFeedGuard(), true);
});
