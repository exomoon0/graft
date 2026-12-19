// Shared fixtures/helpers for scoped site carryover tests: fake CDP/runtime/queue/socket.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { performApprovalAction } from "../dist/approvals.js";
import { handleCoreCarryover } from "../dist/core-carryover.js";

export const NOW = 1_800_000_000_000;

export const SECRET_COOKIE = "cookie-secret-value-123";
export const SECRET_LOCAL = "local-secret-value-456";
export const SECRET_SESSION = "session-secret-value-789";
export const REQUEST_ID = "w0123456789abcdef0123";
export const CLIENT = "11111111-1111-4111-8111-111111111111";

export function fixtureBundle() {
  return {
    version: 1,
    createdAt: 1_700_000_000_000,
    origins: [
      {
        origin: "https://x.com",
        localStorage: { authToken: SECRET_LOCAL },
        sessionStorage: { step: SECRET_SESSION },
      },
      {
        origin: "https://accounts.x.com",
        localStorage: { sso: "sso-value" },
        sessionStorage: {},
      },
      {
        origin: "https://evil.example",
        localStorage: { stolen: "must-not-travel" },
        sessionStorage: {},
      },
    ],
    cookies: [
      {
        name: "auth_token",
        value: SECRET_COOKIE,
        domain: ".x.com",
        path: "/",
        secure: true,
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "sso_session",
        value: "sso-cookie",
        domain: "accounts.x.com",
        path: "/",
        secure: true,
      },
      { name: "other", value: "other-cookie", domain: "evil.example", path: "/" },
      { name: "lookalike", value: "lookalike-cookie", domain: "notx.com", path: "/" },
    ],
  };
}

export function fakeCdp(handlers) {
  const calls = [];
  const send = async (method, params = {}) => {
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected CDP method: ${method}`);
    return await handler(params);
  };
  return { send, calls };
}

export async function tempDir(t, prefix = "graft-site-carryover-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

export function fakeSocket() {
  const messages = [];
  return {
    messages,
    readyState: WebSocket.OPEN,
    send(text) {
      messages.push(JSON.parse(text));
    },
  };
}

export async function waitReply(socket, requestId) {
  for (let i = 0; i < 1200; i++) {
    const found = socket.messages.find((message) => message.requestId === requestId);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`no reply for ${requestId}`);
}

export function waitingFor(entry) {
  const queue = new Map([[entry.id, entry]]);
  const resolved = [];
  return {
    resolved,
    waiting: {
      sync() {},
      queue: {
        get: (id) => queue.get(id),
        list: () => [...queue.values()],
      },
      resolve: (id, answer) => {
        resolved.push([id, answer]);
        queue.delete(id);
        return true;
      },
    },
  };
}

export async function approveCarryover(directory, waiting, options = {}) {
  return await performApprovalAction(
    {
      waiting,
      directory,
      hostName: options.hostName ?? "box-host",
      now: () => options.now ?? NOW,
    },
    options.requestId ?? REQUEST_ID,
    "approve-carryover",
    options.now ?? NOW,
    { human: options.human === true },
  );
}

export function authEntry(overrides = {}) {
  return {
    id: REQUEST_ID,
    state: "waiting",
    message: "Please sign in",
    kind: "auth",
    since: "2026-12-18T09:59:00.000Z",
    tabId: 7,
    url: "https://x.com/login",
    clientInstanceId: CLIENT,
    profile: "eval",
    expected: { origin: "https://x.com", account: "@acct" },
    ...overrides,
  };
}

export function fakeRuntime({
  observed,
  dbscDetected = false,
  bundle,
  summary: overrideSummary,
  exportError,
} = {}) {
  const calls = { export: [], import: [], fallback: [] };
  const summary = {
    origins: 2,
    cookies: 2,
    localStorageEntries: 2,
    sessionStorageEntries: 1,
    importedCookies: 2,
  };
  return {
    calls,
    runtime: {
      async exportScoped(input) {
        calls.export.push(input);
        if (exportError) throw exportError;
        return {
          bundle: bundle ?? fixtureBundle(),
          summary: overrideSummary ?? summary,
          skippedCookies: 2,
          skippedOrigins: 1,
          warnings: [],
        };
      },
      async importScoped(input) {
        calls.import.push(input);
        return {
          summary,
          observed: observed ?? {
            signedIn: true,
            account: "@acct",
            document: { tabId: 7, navigationEpoch: "fixture", url: "https://x.com/settings" },
            evidence: ["account text observed"],
            observedAt: "2026-12-18T10:00:00.000Z",
          },
          dbscDetected,
          reloaded: "navigate",
        };
      },
      async fallbackLiveHandoff(input) {
        calls.fallback.push(input);
        return {
          url: `https://box.tailnet.ts.net/handoff/live-${input.reason}`,
          handoffId: "live-handoff-1",
          expiresAt: 1_800_000_000_000,
          requestPath: `/remote-view/requests/${input.requestId}`,
        };
      },
    },
  };
}

export function depsFor(directory, runtime, waiting, options = {}) {
  // Fixture default: the source Chrome shows the approved account. Tests that exercise the
  // source-account guard pass their own observer (including undefined/throwing for fail-closed).
  const observeSource =
    options.observeSource === undefined
      ? async (input) => ({ signedIn: true, account: input.account })
      : options.observeSource;
  return {
    browser: options.browser ?? {},
    directory,
    hostName: options.hostName ?? "box-host",
    runtime,
    ...(waiting ? { waiting } : {}),
    now: options.now ?? (() => NOW),
    ...(observeSource ? { observeSource } : {}),
  };
}

export async function callCarryover(directory, runtime, waiting, body, options = {}) {
  const socket = fakeSocket();
  const requestId = randomUUID();
  const handled = handleCoreCarryover(
    socket,
    { kind: "core.carryover", requestId, ...body },
    depsFor(directory, runtime, waiting, options),
  );
  assert.equal(handled, true);
  return await waitReply(socket, requestId);
}

export function prepareBody(overrides = {}) {
  return {
    action: "prepare",
    approvalId: REQUEST_ID,
    host: "box",
    sourceHost: "box-host",
    sourceProfile: "mac-profile",
    site: "x.com",
    account: "@acct",
    ...overrides,
  };
}

export function exportBody(prepared, overrides = {}) {
  return {
    action: "export",
    approvalId: REQUEST_ID,
    host: "box",
    sourceHost: "box-host",
    sourceProfile: "mac-profile",
    site: "x.com",
    account: "@acct",
    publicKey: prepared.result.publicKey,
    binding: prepared.result.binding,
    grant: prepared.result.grant,
    ...overrides,
  };
}

export function importBody(prepared, exported, overrides = {}) {
  return {
    action: "import",
    approvalId: REQUEST_ID,
    host: "box",
    sourceHost: "box-host",
    sessionId: prepared.result.sessionId,
    envelope: exported.result.envelope,
    binding: prepared.result.binding,
    grant: prepared.result.grant,
    ...overrides,
  };
}

/** Runs the policy=allow prepare step and returns its minted grant. */
export async function prepareAllowed(directory, runtime, waiting, overrides = {}) {
  const prepared = await callCarryover(directory, runtime, waiting, prepareBody(overrides));
  assert.equal(prepared.ok, true, prepared.error);
  assert.ok(prepared.result.grant, "allow prepare returns a server-minted grant");
  return prepared;
}
