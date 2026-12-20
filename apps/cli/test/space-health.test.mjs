import assert from "node:assert/strict";
import test from "node:test";
import {
  classifySpaceHealth,
  collectSpaceHealth,
  formatSpaceHealth,
  parseSpaceObservedFacts,
  spaceHealthProbeCell,
} from "../dist/space-health.js";
import { SpaceManager } from "../dist/space-manager.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const baseSpace = (overrides = {}) => ({
  name: "shared",
  kind: "shared",
  createdAt: 1,
  updatedAt: 1,
  locked: false,
  ...overrides,
});

test("classifySpaceHealth covers blocked, locked, logged-out, signed-in, offline, stopped and unknown", () => {
  const blocked = classifySpaceHealth({
    space: baseSpace(),
    observed: { observed: true, blocked: true, challenge: "Cloudflare" },
    browserConnected: true,
  });
  assert.equal(blocked.status, "blocked");
  assert.ok(blocked.states.includes("blocked"));

  const locked = classifySpaceHealth({
    space: baseSpace({
      locked: true,
      lock: {
        owner: "worker-a",
        ownerPid: 42,
        session: "space-shared",
        acquiredAt: 1,
        heartbeatAt: 1,
        expiresAt: 2,
      },
    }),
    observed: { observed: true, signedIn: true },
    browserConnected: true,
  });
  assert.equal(locked.status, "locked");
  assert.ok(locked.states.includes("signed-in"));

  const loggedOut = classifySpaceHealth({
    space: baseSpace(),
    observed: { observed: true, loginForm: true, signedIn: false },
    browserConnected: true,
  });
  assert.equal(loggedOut.status, "logged-out");

  const signedIn = classifySpaceHealth({
    space: baseSpace(),
    observed: { observed: true, signedIn: true, account: "me@example.com" },
    browserConnected: true,
  });
  assert.equal(signedIn.status, "signed-in");

  const offline = classifySpaceHealth({
    space: baseSpace({ kind: "isolated", profile: "space-work" }),
    browserConnected: false,
  });
  assert.equal(offline.status, "offline");

  const stopped = classifySpaceHealth({
    space: baseSpace({ stoppedAt: 10 }),
  });
  assert.equal(stopped.status, "stopped");

  const unknown = classifySpaceHealth({
    space: baseSpace(),
    observed: { observed: true, signedIn: "unknown" },
    browserConnected: true,
  });
  assert.equal(unknown.status, "unknown");
});

test("parseSpaceObservedFacts maps browser probe fixtures and drops unknown fields", () => {
  const parsed = parseSpaceObservedFacts({
    observed: true,
    url: "https://example.com/account",
    signedIn: true,
    loginForm: false,
    blocked: false,
    account: "me@example.com",
    tabs: 3,
    source: "active-tab-dom",
    observedAt: "2026-12-20T00:00:00.000Z",
    secret: "never keep this",
  });
  assert.equal(parsed.observed, true);
  assert.equal(parsed.signedIn, true);
  assert.equal(parsed.account, "me@example.com");
  assert.equal("secret" in parsed, false);
  const cell = spaceHealthProbeCell();
  assert.match(cell, /browser\.tabs\(\)/);
  assert.match(cell, /hasLoginForm/);
  assert.match(cell, /challengeMatch/);
});

test("collectSpaceHealth probes each Space profile and reports offline for missing isolated profiles", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "graft-space-health-"));
  const manager = new SpaceManager({
    dataDir,
    profiles: {
      async create() {},
      async stop() {},
      async remove() {},
      async list() {
        return [];
      },
    },
  });
  try {
    await manager.create("work", { isolated: true });
    const seen = [];
    const host = {
      browser: undefined,
      async browsers() {
        return {
          browsers: [
            { clientInstanceId: "11111111-aaaa-4111-8111-111111111111", name: "shared" },
            { clientInstanceId: "22222222-bbbb-4222-8222-222222222222", name: "other" },
          ],
        };
      },
      async runInBrowser(code, options) {
        seen.push({ code, options });
        if (options.browser === "shared")
          return {
            observed: true,
            url: "https://x.com/home",
            loginForm: false,
            blocked: false,
            signedIn: true,
            account: "@exomoon0",
          };
        return {
          observed: true,
          url: "https://example.com/login",
          loginForm: true,
          signedIn: false,
        };
      },
    };
    const entries = await collectSpaceHealth(host, manager);
    const byName = new Map(entries.map((entry) => [entry.space, entry]));
    assert.equal(byName.get("work").status, "offline");
    assert.equal(byName.get("shared").status, "signed-in");
    assert.ok(seen.some((call) => call.options.browser === "shared"));
    const text = formatSpaceHealth(entries);
    assert.match(text, /signed-in/);
    assert.match(text, /offline/);
  } finally {
    manager.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
