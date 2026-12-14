import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SecretFetchError,
  SecretFetchManager,
  SecretHostError,
  SecretLeaseError,
  SecretRedirectError,
  hostMatchesAnyBinding,
  hostMatchesBinding,
  parseHostBinding,
  redactSecret,
  secretEncodings,
  urlMatchesBinding,
} from "../dist/secret-fetch.js";
function listen(server, host = "127.0.0.1") {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, host, () => {
      resolveListen(server.address().port);
    });
  });
}
function close(server) {
  return new Promise((resolveClose) => {
    server.close(() => resolveClose());
  });
}
function fixture() {
  const hits = [];
  let port = 0;
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    hits.push(path);
    const base = `http://127.0.0.1:${port}`;
    if (path === "/redirect-same") {
      response.writeHead(302, { location: "/target" });
      response.end();
      return;
    }
    if (path === "/redirect-cross") {
      response.writeHead(302, { location: `http://127.0.0.2:${port}/steal` });
      response.end();
      return;
    }
    if (path === "/leak") {
      const authorization = String(request.headers.authorization ?? "");
      response.writeHead(200, {
        "content-type": "application/json",
        "x-echo": authorization,
      });
      response.end(JSON.stringify({ auth: authorization, url: `${base}${path}` }));
      return;
    }
    if (path.startsWith("/echo")) {
      const parsed = new URL(`${base}${path}`);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          path,
          authorization: request.headers.authorization ?? null,
          apiKey: request.headers["x-api-key"] ?? null,
          token: parsed.searchParams.get("token"),
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, path }));
  });
  return listen(server).then((listeningPort) => {
    port = listeningPort;
    return { server, hits, url: `http://127.0.0.1:${listeningPort}`, port: listeningPort };
  });
}
test("host bindings are exact or explicitly suffixed", () => {
  assert.equal(hostMatchesBinding("api.example.test", parseHostBinding("api.example.test")), true);
  assert.equal(
    hostMatchesBinding("other.example.test", parseHostBinding("api.example.test")),
    false,
  );
  assert.equal(hostMatchesBinding("example.test", parseHostBinding(".example.test")), true);
  assert.equal(hostMatchesBinding("a.b.example.test", parseHostBinding(".example.test")), true);
  assert.equal(hostMatchesBinding("example.test", parseHostBinding("*.example.test")), false);
  assert.equal(hostMatchesBinding("a.example.test", parseHostBinding("*.example.test")), true);
  assert.equal(hostMatchesAnyBinding("a.example.test", [".other.test", "a.example.test"]), true);
  assert.throws(() => parseHostBinding("*"), /exact host or an explicit suffix/);
  assert.throws(() => parseHostBinding("https://api.example.test"), /Invalid secret host binding/);
});
test("bearer, template header, query, and basic slots attach exactly once", async () => {
  const server = await fixture();
  const manager = new SecretFetchManager({ allowLocalhostHttp: true, maxUsesDefault: 5 });
  try {
    manager.register({
      id: "bearer",
      value: "bearer-value",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
    });
    const bearer = await manager.secretFetch("bearer", `${server.url}/echo`);
    assert.equal(bearer.json().authorization, "Bearer bearer-value");
    assert.equal(bearer.sanitized, false);
    manager.register({
      id: "template",
      value: "key-value",
      hosts: ["127.0.0.1"],
      slot: { kind: "header", name: "x-api-key", template: "key={{secret}}&v=1" },
    });
    const template = await manager.secretFetch("template", `${server.url}/echo`);
    assert.equal(template.json().apiKey, "key=key-value&v=1");
    manager.register({
      id: "query",
      value: "query value",
      hosts: ["127.0.0.1"],
      slot: { kind: "query", name: "token" },
    });
    const query = await manager.secretFetch("query", `${server.url}/echo-with-query?other=1`);
    assert.equal(query.json().token, "query value");
    manager.register({
      id: "basic",
      value: "basic-value",
      hosts: ["127.0.0.1"],
      slot: { kind: "basic", username: "agent" },
    });
    const basic = await manager.secretFetch("basic", `${server.url}/echo`);
    assert.equal(
      basic.json().authorization,
      `Basic ${Buffer.from("agent:basic-value").toString("base64")}`,
    );
    assert.equal(manager.leases().length, 4);
    assert.equal(server.hits.filter((path) => path.startsWith("/echo")).length, 4);
  } finally {
    manager.close();
    await close(server.server);
  }
});
test("a non-matching host is refused before any request is sent", async () => {
  const server = await fixture();
  const manager = new SecretFetchManager({ allowLocalhostHttp: true });
  try {
    manager.register({
      id: "bound",
      value: "never-sent",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
    });
    await assert.rejects(
      manager.secretFetch("bound", `http://127.0.0.2:${server.port}/echo`),
      (error) => {
        assert.ok(error instanceof SecretHostError);
        assert.equal(error.decision, "denied");
        assert.match(error.message, /bound to 127\.0\.0\.1/);
        return true;
      },
    );
    assert.equal(server.hits.length, 0);
    assert.equal(manager.auditLog().at(-1)?.decision, "denied");
    assert.equal(manager.lease("bound")?.remainingUses, 1);
  } finally {
    manager.close();
    await close(server.server);
  }
});
test("plain HTTP is refused unless loopback HTTP is explicitly enabled", async () => {
  const server = await fixture();
  const manager = new SecretFetchManager();
  try {
    manager.register({
      id: "https-only",
      value: "never-sent",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
    });
    await assert.rejects(manager.secretFetch("https-only", `${server.url}/echo`), (error) => {
      assert.ok(error instanceof SecretHostError);
      assert.match(error.message, /HTTPS-only/);
      return true;
    });
    assert.equal(server.hits.length, 0);
  } finally {
    manager.close();
    await close(server.server);
  }
});
test("same-host redirects are verified and followed; cross-host redirects are refused", async () => {
  const server = await fixture();
  const manager = new SecretFetchManager({ allowLocalhostHttp: true, maxUsesDefault: 5 });
  try {
    manager.register({
      id: "same",
      value: "same-host",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
      maxUses: 2,
    });
    const followed = await manager.secretFetch("same", `${server.url}/redirect-same`);
    assert.equal(followed.status, 200);
    assert.equal(followed.redirected, true);
    assert.equal(followed.url, `${server.url}/target`);
    assert.equal(manager.lease("same")?.uses, 2);
    assert.equal(manager.lease("same")?.remainingUses, 0);
    manager.register({
      id: "cross",
      value: "cross-host",
      hosts: ["127.0.0.1", "127.0.0.2"],
      slot: { kind: "bearer" },
      maxUses: 3,
    });
    let stolen = 0;
    const stealServer = createServer((_request, response) => {
      stolen += 1;
      response.end("stolen");
    });
    await new Promise((resolveListen, rejectListen) => {
      stealServer.once("error", rejectListen);
      stealServer.listen(server.port, "127.0.0.2", () => resolveListen());
    });
    try {
      await assert.rejects(
        manager.secretFetch("cross", `${server.url}/redirect-cross`),
        (error) => {
          assert.ok(error instanceof SecretRedirectError);
          assert.equal(error.decision, "redirect_blocked");
          assert.match(error.message, /cross-host redirect/);
          return true;
        },
      );
      assert.equal(stolen, 0);
      assert.equal(server.hits.filter((path) => path === "/steal").length, 0);
      assert.equal(manager.auditLog().at(-1)?.decision, "redirect_blocked");
    } finally {
      await close(stealServer);
    }
  } finally {
    manager.close();
    await close(server.server);
  }
});
test("lease caps, TTL expiry, revocation, and unknown ids fail closed", async () => {
  let now = 5_000_000;
  const server = await fixture();
  const manager = new SecretFetchManager({
    allowLocalhostHttp: true,
    clock: () => now,
    auditLimit: 20,
  });
  try {
    manager.register({
      id: "once",
      value: "one-use",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
      maxUses: 1,
    });
    await manager.secretFetch("once", `${server.url}/echo`);
    await assert.rejects(manager.secretFetch("once", `${server.url}/echo`), (error) => {
      assert.ok(error instanceof SecretLeaseError);
      assert.equal(error.decision, "lease_exhausted");
      return true;
    });
    manager.register({
      id: "short",
      value: "short-lived",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
      ttlMs: 1_000,
    });
    now += 1_001;
    await assert.rejects(manager.secretFetch("short", `${server.url}/echo`), (error) => {
      assert.ok(error instanceof SecretLeaseError);
      assert.equal(error.decision, "expired");
      return true;
    });
    manager.register({
      id: "revoked",
      value: "revoked-value",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
    });
    assert.equal(manager.revoke("revoked"), true);
    assert.equal(manager.revoke("missing"), false);
    await assert.rejects(manager.secretFetch("revoked", `${server.url}/echo`), (error) => {
      assert.ok(error instanceof SecretHostError);
      assert.match(error.message, /revoked/);
      return true;
    });
    await assert.rejects(manager.secretFetch("unknown", `${server.url}/echo`), (error) => {
      assert.ok(error instanceof SecretHostError);
      assert.match(error.message, /not registered/);
      return true;
    });
    assert.equal(server.hits.filter((path) => path.startsWith("/echo")).length, 1);
    const decisions = manager.auditLog().map((entry) => entry.decision);
    assert.deepEqual(decisions, ["allowed", "lease_exhausted", "expired", "denied", "denied"]);
    manager.revokeAll();
    assert.equal(
      manager.leases().every((lease) => lease.revoked),
      true,
    );
  } finally {
    manager.close();
    await close(server.server);
  }
});
test("errors, audit records, and optional responses are redacted", async () => {
  const secret = "top-secret-value";
  const encoded = encodeURIComponent(secret);
  const base64 = Buffer.from(secret).toString("base64");
  const failing = new SecretFetchManager({
    allowLocalhostHttp: true,
    fetchImpl: async () => {
      throw new Error(`upstream said ${secret} ${encoded} ${base64}`);
    },
  });
  try {
    failing.register({
      id: "leaky-error",
      value: secret,
      hosts: [".example.test"],
      slot: { kind: "bearer" },
    });
    await assert.rejects(
      failing.secretFetch("leaky-error", "https://api.example.test/items"),
      (error) => {
        assert.ok(error instanceof SecretFetchError);
        assert.equal(error.message.includes(secret), false);
        assert.equal(error.message.includes(base64), false);
        assert.match(error.message, /\[redacted\]/);
        return true;
      },
    );
    const auditJson = JSON.stringify(failing.auditLog());
    assert.equal(auditJson.includes(secret), false);
    assert.equal(auditJson.includes(base64), false);
  } finally {
    failing.close();
  }
  const server = await fixture();
  const sanitizing = new SecretFetchManager({
    allowLocalhostHttp: true,
    sanitizeResponses: true,
  });
  const plain = new SecretFetchManager({ allowLocalhostHttp: true });
  try {
    for (const [id, manager] of [
      ["sanitized", sanitizing],
      ["plain", plain],
    ]) {
      manager.register({
        id,
        value: "leak-me-value",
        hosts: ["127.0.0.1"],
        slot: { kind: "bearer" },
      });
    }
    const safe = await sanitizing.secretFetch("sanitized", `${server.url}/leak`);
    assert.equal(safe.sanitized, true);
    assert.equal(safe.text().includes("leak-me-value"), false);
    assert.match(safe.text(), /\[redacted\]/);
    assert.match(safe.headers["x-echo"] ?? "", /\[redacted\]/);
    assert.equal(safe.json().auth, "Bearer [redacted]");
    const raw = await plain.secretFetch("plain", `${server.url}/leak`);
    assert.equal(raw.sanitized, false);
    assert.equal(raw.json().auth, "Bearer leak-me-value");
  } finally {
    sanitizing.close();
    plain.close();
    await close(server.server);
  }
});
test("encodings and the standalone redactor cover raw, URL, and base64 forms", () => {
  const secret = "a b+c/d";
  const forms = secretEncodings(secret);
  for (const form of [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64"),
    Buffer.from(secret).toString("base64url"),
  ]) {
    assert.equal(forms.includes(form), true, form);
  }
  const text = `raw=${secret} url=${encodeURIComponent(secret)} b64=${Buffer.from(secret).toString("base64")}`;
  const scrubbed = redactSecret(text, secret);
  assert.equal(scrubbed.includes(secret), false);
  assert.equal(scrubbed.includes(Buffer.from(secret).toString("base64")), false);
  assert.equal(scrubbed.match(/\[redacted\]/g)?.length, 3);
});
test("SQLite audit is private and never stores a secret", async () => {
  const dir = mkdtempSync(join(tmpdir(), "graft-secret-audit-"));
  const dbPath = join(dir, "audit.sqlite");
  const server = await fixture();
  const manager = new SecretFetchManager({
    allowLocalhostHttp: true,
    auditDb: dbPath,
    auditLimit: 3,
  });
  try {
    manager.register({
      id: "sqlite",
      value: "db-secret-value",
      hosts: ["127.0.0.1"],
      slot: { kind: "bearer" },
      maxUses: 5,
    });
    await manager.secretFetch("sqlite", `${server.url}/echo`);
    await manager
      .secretFetch("sqlite", `http://127.0.0.2:${server.port}/echo`)
      .catch(() => undefined);
    assert.equal(manager.auditLog().length, 2);
    assert.equal(JSON.stringify(manager.auditLog()).includes("db-secret-value"), false);
    assert.equal(statSync(dbPath).mode & 0o777, 0o600);
  } finally {
    manager.close();
    await close(server.server);
    rmSync(dir, { recursive: true, force: true });
  }
});
function redirectingFetch(location, hits) {
  return async (input) => {
    const href = String(input instanceof globalThis.Request ? input.url : input);
    hits.push(href);
    if (hits.length === 1) {
      return new globalThis.Response(null, { status: 302, headers: { location } });
    }
    return new globalThis.Response("ok", { status: 200 });
  };
}
test("bindings include the port: non-default ports need an explicit match", () => {
  const plain = parseHostBinding("api.example.test");
  assert.equal(urlMatchesBinding(new URL("https://api.example.test/x"), plain), true);
  assert.equal(urlMatchesBinding(new URL("https://api.example.test:8443/x"), plain), false);
  const ported = parseHostBinding("api.example.test:8443");
  assert.equal(ported.port, 8443);
  assert.equal(urlMatchesBinding(new URL("https://api.example.test:8443/x"), ported), true);
  assert.equal(urlMatchesBinding(new URL("https://api.example.test/x"), ported), false);
});
test("a request to an unbound port on the right host is refused", async () => {
  const hits = [];
  const manager = new SecretFetchManager({ fetchImpl: redirectingFetch("/", hits) });
  try {
    manager.register({
      id: "p",
      value: "port-secret-value",
      hosts: ["api.example.test"],
      slot: { kind: "bearer" },
    });
    await assert.rejects(
      manager.secretFetch("p", "https://api.example.test:9999/x"),
      SecretHostError,
    );
    assert.equal(hits.length, 0);
  } finally {
    manager.close();
  }
});
test("a same-host redirect to another port is refused", async () => {
  const hits = [];
  const manager = new SecretFetchManager({
    fetchImpl: redirectingFetch("https://api.example.test:8443/steal", hits),
  });
  try {
    manager.register({
      id: "p",
      value: "port-secret-value",
      hosts: ["api.example.test"],
      slot: { kind: "bearer" },
      maxUses: 5,
    });
    await assert.rejects(
      manager.secretFetch("p", "https://api.example.test/x"),
      SecretRedirectError,
    );
    assert.equal(hits.length, 1);
  } finally {
    manager.close();
  }
});
test("an https to http downgrade redirect is refused even on localhost", async () => {
  const hits = [];
  const manager = new SecretFetchManager({
    allowLocalhostHttp: true,
    fetchImpl: redirectingFetch("http://localhost/steal", hits),
  });
  try {
    manager.register({
      id: "d",
      value: "downgrade-secret",
      hosts: ["localhost"],
      slot: { kind: "bearer" },
      maxUses: 5,
    });
    await assert.rejects(manager.secretFetch("d", "https://localhost/x"), SecretRedirectError);
    assert.equal(hits.length, 1);
  } finally {
    manager.close();
  }
});
test("redaction scrubs lower and upper hex forms", () => {
  const secret = "hex-secret-42";
  const hex = Buffer.from(secret, "utf8").toString("hex");
  assert.ok(secretEncodings(secret).includes(hex));
  const out = redactSecret(`a=${hex} b=${hex.toUpperCase()}`, secret);
  assert.equal(out.includes(hex), false);
  assert.equal(out.includes(hex.toUpperCase()), false);
  assert.equal(out, "a=[redacted] b=[redacted]");
});
test("short secrets do not mangle unrelated text", () => {
  assert.equal(redactSecret("abcdef abcdef", "abc"), "abcdef abcdef");
  assert.equal(redactSecret("the cat sat", "at"), "the cat sat");
  assert.equal(redactSecret("token=abc; x", "abc"), "token=[redacted]; x");
  assert.equal(redactSecret("abc", "abc"), "[redacted]");
});
