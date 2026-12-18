// Controlled loopback carryover service for tests: zero live credentials, zero external network.
// It models two honest site styles:
//  - delegated auth: destination gets its own device-flow token; revoking the source token does
//    not end the destination's independent authorization.
//  - cookie-bound web session: the session cookie is device-bound (a copied cookie is refused),
//    and writes carry a durable request-id ledger so a lost response never duplicates a write.
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const JSON_LIMIT = 64 * 1024;

function jsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > JSON_LIMIT) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    request.on("error", reject);
  });
}

function send(response, status, body, headers = {}) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
}

function cookieOf(request, name) {
  const header = request.headers.cookie ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return "";
}

function deviceOf(request) {
  return typeof request.headers["x-device-id"] === "string" ? request.headers["x-device-id"] : "";
}

function bearerOf(request) {
  const match = /^Bearer\s+(.+)$/i.exec(String(request.headers.authorization ?? "").trim());
  return match?.[1] ?? "";
}

function newState() {
  return {
    delegated: {
      deviceCodes: new Map(),
      tokens: new Map(),
      approvals: 0,
      writeCount: 0,
      writes: new Map(),
      requests: [],
    },
    web: {
      sessions: new Map(),
      logins: [],
      writeCount: 0,
      writes: new Map(),
      requests: [],
    },
  };
}

function deviceStart(state, _request, body) {
  const delegated = state.delegated;
  const deviceCode = randomBytes(12).toString("base64url");
  const userCode = randomBytes(6).toString("hex").toUpperCase();
  delegated.deviceCodes.set(deviceCode, {
    userCode,
    deviceId: String(body.deviceId ?? ""),
    account: String(body.account ?? ""),
    approved: false,
  });
  return {
    status: 200,
    body: { deviceCode, userCode, verificationUri: "/delegated/device/approve" },
  };
}

function deviceApprove(state, _request, body) {
  const delegated = state.delegated;
  const entry = [...delegated.deviceCodes.values()].find(
    (item) => item.userCode === String(body.userCode ?? ""),
  );
  if (!entry || entry.deviceId !== String(body.deviceId ?? ""))
    return { status: 404, body: { error: "UNKNOWN_DEVICE_CODE" } };
  entry.approved = true;
  delegated.approvals += 1;
  return { status: 200, body: { ok: true, account: entry.account } };
}

function deviceToken(state, _request, body) {
  const delegated = state.delegated;
  const entry = delegated.deviceCodes.get(String(body.deviceCode ?? ""));
  if (!entry || !entry.approved) return { status: 400, body: { error: "AUTHORIZATION_PENDING" } };
  const token = randomBytes(24).toString("base64url");
  delegated.tokens.set(token, {
    deviceId: entry.deviceId,
    account: entry.account,
    revoked: false,
  });
  return {
    status: 200,
    body: { accessToken: token, tokenType: "Bearer", account: entry.account },
  };
}

function revokeSource(state, _request, body) {
  const deviceId = String(body.deviceId ?? "");
  let revoked = 0;
  for (const token of state.delegated.tokens.values()) {
    if (token.deviceId === deviceId && !token.revoked) {
      token.revoked = true;
      revoked += 1;
    }
  }
  return { status: 200, body: { ok: true, revoked } };
}

function delegatedToken(state, request) {
  const token = state.delegated.tokens.get(bearerOf(request));
  return !token || token.revoked ? undefined : token;
}

function delegatedResource(state, request) {
  const token = delegatedToken(state, request);
  if (!token) return { status: 401, body: { error: "INVALID_TOKEN" } };
  state.delegated.requests.push({
    path: "/delegated/resource",
    deviceId: deviceOf(request),
    auth: "bearer",
  });
  return { status: 200, body: { ok: true, account: token.account } };
}

function delegatedWrite(state, request, body) {
  if (!delegatedToken(state, request)) return { status: 401, body: { error: "INVALID_TOKEN" } };
  const requestId = String(body.requestId ?? "");
  if (!requestId) return { status: 400, body: { error: "REQUEST_ID_REQUIRED" } };
  const prior = state.delegated.writes.get(requestId);
  if (prior) return { status: 200, body: { ...prior, replayed: true } };
  state.delegated.writeCount += 1;
  const receipt = { requestId, ok: true, writeNumber: state.delegated.writeCount };
  state.delegated.writes.set(requestId, receipt);
  return { status: 200, body: receipt };
}

const DELEGATED_ROUTES = {
  "/delegated/device/start": { method: "POST", run: deviceStart },
  "/delegated/device/approve": { method: "POST", run: deviceApprove },
  "/delegated/device/token": { method: "POST", run: deviceToken },
  "/delegated/revoke-source": { method: "POST", run: revokeSource },
  "/delegated/resource": { method: "GET", run: delegatedResource },
  "/delegated/write": { method: "POST", run: delegatedWrite },
};

function sessionFor(state, request) {
  const sid = cookieOf(request, "sid");
  const session = sid ? state.web.sessions.get(sid) : undefined;
  if (!session) return { status: 401, body: { error: "NOT_SIGNED_IN" } };
  if (session.deviceId !== deviceOf(request))
    return { status: 403, body: { error: "SESSION_DEVICE_BOUND" } };
  return { session };
}

function webLogin(state, _request, body) {
  const deviceId = String(body.deviceId ?? "");
  const account = String(body.account ?? "");
  if (!deviceId || !account) return { status: 400, body: { error: "DEVICE_AND_ACCOUNT_REQUIRED" } };
  const sid = randomBytes(18).toString("base64url");
  state.web.sessions.set(sid, { deviceId, account });
  state.web.logins.push({ deviceId, account });
  return {
    status: 200,
    body: { ok: true, account },
    headers: { "set-cookie": `sid=${sid}; HttpOnly; Path=/; SameSite=Strict` },
  };
}

function webSession(state, request) {
  const checked = sessionFor(state, request);
  if (!checked.session) return checked;
  return { status: 200, body: { ok: true, account: checked.session.account } };
}

function webWrite(state, request, body) {
  const checked = sessionFor(state, request);
  if (!checked.session) return checked;
  const requestId = String(body.requestId ?? "");
  if (!requestId) return { status: 400, body: { error: "REQUEST_ID_REQUIRED" } };
  const prior = state.web.writes.get(requestId);
  if (prior) return { status: 200, body: { ...prior, replayed: true } };
  state.web.writeCount += 1;
  const receipt = { requestId, ok: true, writeNumber: state.web.writeCount };
  state.web.writes.set(requestId, receipt);
  state.web.requests.push({ path: "/web/write", deviceId: deviceOf(request), requestId });
  const drop = body.dropResponse === true || request.headers["x-drop-response"] === "1";
  return { status: 200, body: receipt, ...(drop ? { drop: true } : {}) };
}

const WEB_ROUTES = {
  "/web/login": { method: "POST", run: webLogin },
  "/web/session": { method: "GET", run: webSession },
  "/web/write": { method: "POST", run: webWrite },
};

function routeOf(routes, path, request, state, body) {
  const route = routes[path];
  if (!route || route.method !== request.method) return undefined;
  return route.run(state, request, body);
}

function publicCounts(state) {
  return {
    delegatedApprovals: state.delegated.approvals,
    delegatedWrites: state.delegated.writeCount,
    webLogins: state.web.logins.length,
    webWrites: state.web.writeCount,
  };
}

async function bodyOrError(request) {
  if (request.method === "GET") return { ok: true, body: {} };
  try {
    return { ok: true, body: await jsonBody(request) };
  } catch {
    return { ok: false };
  }
}

function sendResult(response, result) {
  if (result.drop) {
    response.socket?.destroy();
    return;
  }
  send(response, result.status ?? 200, result.body, result.headers ?? {});
}

function directRoute(state, url, request) {
  if (url.pathname === "/health") return { status: 200, body: { ok: true } };
  if (url.pathname === "/test/state" && request.method === "GET")
    return { status: 200, body: publicCounts(state) };
  return undefined;
}

async function handle(state, request, response) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const direct = directRoute(state, url, request);
  if (direct) return sendResult(response, direct);
  const parsed = await bodyOrError(request);
  if (!parsed.ok) return send(response, 400, { error: "INVALID_BODY" });
  const result =
    routeOf(DELEGATED_ROUTES, url.pathname, request, state, parsed.body) ??
    routeOf(WEB_ROUTES, url.pathname, request, state, parsed.body);
  if (!result) return send(response, 404, { error: "NOT_FOUND" });
  sendResult(response, result);
}

export async function startLoopbackCarryoverService() {
  const state = newState();
  const server = createServer((request, response) => {
    void handle(state, request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: "INTERNAL" });
    });
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    site: `127.0.0.1:${address.port}`,
    counts: () => publicCounts(state),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export async function postJson(origin, path, body, headers = {}) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", connection: "close", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : {} };
}

export async function getJson(origin, path, headers = {}) {
  const response = await fetch(`${origin}${path}`, {
    headers: { connection: "close", ...headers },
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}
