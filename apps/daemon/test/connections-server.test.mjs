import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { grantMappedRead } from "@graft/location";
import { startConnectionsServer } from "../dist/connections-server.js";
import { recordConnectionVerification } from "../dist/connections-store.js";

async function makeTempDir() {
  return mkdtemp(join(tmpdir(), "graft-connections-daemon-"));
}

test("connections server enforces loopback token & origin guards and leaks zero secrets", async () => {
  const dir = await makeTempDir();
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  await grantMappedRead(
    {
      user: "agent-alice",
      site: "x.com",
      operation: "timeline.read",
      effect: "read",
      now: () => now,
    },
    dir,
  );
  const saved = await recordConnectionVerification(dir, {
    site: "x.com",
    origin: "https://user:secretpw@x.com/home?token=supersecret#hash",
    profile: "work",
    account: "@alice",
    signedIn: true,
    verifiedAt: new Date(now - 30_000).toISOString(),
  });
  assert.equal(saved.origin, "https://x.com");
  const mode = (await stat(join(dir, "connections-verifications.json"))).mode & 0o777;
  assert.equal(mode, 0o600);

  const server = await startConnectionsServer({
    dataDirectory: dir,
    now: () => now,
    readPatches: async () => [{ slug: "x-feed" }],
    readWatchers: async () => [{ id: "w1", title: "Mentions", enabled: true }],
  });

  try {
    // HTML page loads and contains zero password inputs / cookies / tokens.
    const pageRes = await fetch(`${server.origin}/connections`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Connections/);
    assert.doesNotMatch(html, /type=["']?password["']?/i);
    assert.doesNotMatch(html, /secretpw|supersecret|Bearer\s+[A-Za-z0-9._-]{10,}/i);
    assert.doesNotMatch(html, /linear-gradient|radial-gradient/i);
    assert.match(pageRes.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.equal(pageRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(pageRes.headers.get("cache-control"), "no-store");

    // API rejects missing token (401) and cross-origin (403).
    const noTok = await fetch(`${server.origin}/connections/state`);
    assert.equal(noTok.status, 401);
    const badOrigin = await fetch(`${server.origin}/connections/state`, {
      headers: {
        "x-graft-connections-token": server.token,
        origin: "https://evil.example.com",
      },
    });
    assert.equal(badOrigin.status, 403);

    // Authenticated state returns expected fields without secrets.
    const okRes = await fetch(`${server.origin}/connections/state`, {
      headers: { "x-graft-connections-token": server.token },
    });
    assert.equal(okRes.status, 200);
    const snap = await okRes.json();
    assert.equal(snap.connections.length, 1);
    const conn = snap.connections[0];
    assert.equal(conn.origin, "https://x.com");
    assert.equal(conn.profile, "work");
    assert.equal(conn.account, "@alice");
    assert.equal(conn.state, "confirmed");
    assert.deepEqual(conn.principals, ["agent-alice"]);
    assert.deepEqual(conn.patches, [{ slug: "x-feed" }]);
    assert.deepEqual(conn.watchers, [{ id: "w1", title: "Mentions", enabled: true }]);
    const raw = JSON.stringify(snap);
    assert.doesNotMatch(raw, /secretpw|supersecret|password|cookie|bearer/i);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("connections server enforces profile, origin, principal isolation and immediate revoke", async () => {
  const dir = await makeTempDir();
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  await grantMappedRead(
    {
      user: "agent-alice",
      site: "a.example.com",
      operation: "orders.list",
      effect: "read",
      now: () => now,
    },
    dir,
  );
  await grantMappedRead(
    {
      user: "agent-bob",
      site: "a.example.com",
      operation: "orders.list",
      effect: "read",
      now: () => now,
    },
    dir,
  );
  await grantMappedRead(
    {
      user: "agent-bob",
      site: "b.example.com",
      operation: "profile.read",
      effect: "read",
      now: () => now,
    },
    dir,
  );
  await recordConnectionVerification(dir, {
    site: "a.example.com",
    origin: "https://a.example.com",
    profile: "work",
    account: "alice@example.com",
    signedIn: true,
    verifiedAt: new Date(now - 20_000).toISOString(),
  });
  await recordConnectionVerification(dir, {
    site: "a.example.com",
    origin: "https://a.example.com",
    profile: "personal",
    account: "personal@example.com",
    signedIn: false,
    verifiedAt: new Date(now - 20_000).toISOString(),
  });
  await recordConnectionVerification(dir, {
    site: "a.example.com.evil.com",
    origin: "https://a.example.com.evil.com",
    profile: "work",
    account: "evil@evil.com",
    signedIn: true,
    verifiedAt: new Date(now - 20_000).toISOString(),
  });

  const server = await startConnectionsServer({ dataDirectory: dir, now: () => now });
  const headers = {
    "x-graft-connections-token": server.token,
    "content-type": "application/json",
  };
  try {
    // Scoped principal alice only sees a.example.com, never b.example.com or agent-bob.
    const aliceRes = await fetch(
      `${server.origin}/connections/state?principal=agent-alice&site=https://a.example.com`,
      { headers },
    );
    const aliceSnap = await aliceRes.json();
    assert.equal(aliceSnap.connections.length, 2);
    for (const entry of aliceSnap.connections) {
      assert.equal(entry.origin, "https://a.example.com");
      assert.deepEqual(entry.principals, ["agent-alice"]);
      assert.doesNotMatch(JSON.stringify(entry), /agent-bob|b\.example\.com|evil\.com/);
    }

    // Cross-profile isolation: work is confirmed, personal is signed_out.
    const workCheck = await (
      await fetch(`${server.origin}/connections/check`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          site: "https://a.example.com",
          profile: "work",
          principal: "agent-alice",
        }),
      })
    ).json();
    assert.equal(workCheck.ok, true);
    assert.equal(workCheck.state, "confirmed");
    assert.equal(workCheck.account, "alice@example.com");

    const personalCheck = await (
      await fetch(`${server.origin}/connections/check`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          site: "https://a.example.com",
          profile: "personal",
          principal: "agent-alice",
        }),
      })
    ).json();
    assert.equal(personalCheck.ok, false);
    assert.equal(personalCheck.state, "signed_out");

    // Cross-origin isolation: http vs https and evil suffix are never matched.
    const httpCheck = await (
      await fetch(`${server.origin}/connections/check`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          site: "http://a.example.com",
          profile: "work",
          principal: "agent-alice",
        }),
      })
    ).json();
    assert.equal(httpCheck.ok, false);
    assert.equal(httpCheck.state, "unknown");

    // Revoke removes alice's effective access immediately while leaving bob intact.
    const revokeRes = await (
      await fetch(`${server.origin}/connections/revoke`, {
        method: "POST",
        headers,
        body: JSON.stringify({ principal: "agent-alice", site: "a.example.com" }),
      })
    ).json();
    assert.equal(revokeRes.ok, true);
    assert.equal(revokeRes.revoked, 1);

    const afterAlice = await (
      await fetch(`${server.origin}/connections/check`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          site: "https://a.example.com",
          profile: "work",
          principal: "agent-alice",
        }),
      })
    ).json();
    assert.equal(afterAlice.ok, false);
    assert.equal(afterAlice.hasGrant, false);
    assert.match(afterAlice.reason, /PERMISSION_NEEDED/);

    const afterBob = await (
      await fetch(`${server.origin}/connections/check`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          site: "https://a.example.com",
          profile: "work",
          principal: "agent-bob",
        }),
      })
    ).json();
    assert.equal(afterBob.ok, true);
    assert.equal(afterBob.state, "confirmed");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
