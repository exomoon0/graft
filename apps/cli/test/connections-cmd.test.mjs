import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { grantMappedRead } from "@graft/location";
import { runConnectionsCli } from "../dist/connections-cmd.js";
import { runScopedConnectionsQuery } from "../dist/mcp-connections.js";

async function seed(now) {
  const dir = await mkdtemp(join(tmpdir(), "graft-connections-cli-"));
  await grantMappedRead(
    {
      user: "agent-a",
      site: "alpha.example.com",
      operation: "docs.read",
      effect: "read",
      now: () => now,
    },
    dir,
  );
  await grantMappedRead(
    {
      user: "agent-b",
      site: "beta.example.com",
      operation: "mail.list",
      effect: "read",
      now: () => now,
    },
    dir,
  );
  await writeFile(
    join(dir, "connections-verifications.json"),
    JSON.stringify({
      version: 1,
      records: [
        {
          site: "alpha.example.com",
          origin: "https://alpha.example.com",
          profile: "work",
          account: "alice@example.com",
          signedIn: true,
          verifiedAt: new Date(now - 30_000).toISOString(),
          password: "must-never-leak-password",
          cookie: "sid=must-never-leak-cookie",
          token: "Bearer must-never-leak-token",
        },
        {
          site: "alpha.example.com",
          origin: "https://alpha.example.com",
          profile: "old",
          account: "alice@example.com",
          signedIn: true,
          verifiedAt: new Date(now - 60 * 60 * 1000).toISOString(),
        },
        {
          site: "beta.example.com",
          origin: "https://beta.example.com",
          profile: "work",
          account: "bob@example.com",
          signedIn: false,
          verifiedAt: new Date(now - 10_000).toISOString(),
        },
      ],
    }),
    { mode: 0o600 },
  );
  return dir;
}

function capture() {
  let out = "";
  let err = "";
  return {
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    get out() {
      return out;
    },
    get err() {
      return err;
    },
  };
}

test("CLI connections list/check/revoke enforces states, zero leakage and immediate revoke", async () => {
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  const dir = await seed(now);
  try {
    const listIo = capture();
    const listCode = await runConnectionsCli(
      { positional: ["list"], flags: { json: true } },
      { ...listIo, dataDir: dir, now },
    );
    assert.equal(listCode, 0);
    assert.doesNotMatch(listIo.out + listIo.err, /must-never-leak/);
    const snap = JSON.parse(listIo.out);
    assert.equal(snap.connections.length, 3);

    // confirmed check exits 0
    const okIo = capture();
    const okCode = await runConnectionsCli(
      {
        positional: ["check"],
        flags: { site: "https://alpha.example.com", profile: "work", json: true },
      },
      { ...okIo, dataDir: dir, now },
    );
    assert.equal(okCode, 0);
    assert.equal(JSON.parse(okIo.out).state, "confirmed");
    assert.doesNotMatch(okIo.out, /must-never-leak/);

    // stale check exits 1
    const staleIo = capture();
    const staleCode = await runConnectionsCli(
      {
        positional: ["check"],
        flags: { site: "https://alpha.example.com", profile: "old", json: true },
      },
      { ...staleIo, dataDir: dir, now },
    );
    assert.equal(staleCode, 1);
    assert.equal(JSON.parse(staleIo.out).state, "stale");

    // signed_out check exits 1
    const outIo = capture();
    const outCode = await runConnectionsCli(
      {
        positional: ["check"],
        flags: { site: "https://beta.example.com", profile: "work", json: true },
      },
      { ...outIo, dataDir: dir, now },
    );
    assert.equal(outCode, 1);
    assert.equal(JSON.parse(outIo.out).state, "signed_out");

    // revoke removes agent-a's access immediately
    const revIo = capture();
    const revCode = await runConnectionsCli(
      {
        positional: ["revoke"],
        flags: { site: "alpha.example.com", principal: "agent-a", json: true },
      },
      { ...revIo, dataDir: dir, now },
    );
    assert.equal(revCode, 0);
    assert.equal(JSON.parse(revIo.out).revoked, 1);

    const deniedIo = capture();
    const deniedCode = await runConnectionsCli(
      {
        positional: ["check"],
        flags: {
          site: "https://alpha.example.com",
          profile: "work",
          principal: "agent-a",
          json: true,
        },
      },
      { ...deniedIo, dataDir: dir, now },
    );
    assert.equal(deniedCode, 1);
    assert.equal(JSON.parse(deniedIo.out).hasGrant, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scoped agent query graft_connections rejects spoofed principals and isolates profiles/origins/agents", async () => {
  const now = Date.parse("2027-01-02T12:00:00.000Z");
  const dir = await seed(now);
  try {
    // Reject spoofed principal args
    for (const key of [
      "user",
      "principal",
      "username",
      "asUser",
      "trustedPrincipal",
      "grantUser",
    ]) {
      const reply = await runScopedConnectionsQuery(
        { action: "list", [key]: "agent-b" },
        { dataDir: dir, trustedPrincipal: "agent-a", now },
      );
      assert.equal(reply.isError, true);
      assert.match(reply.content[0].text, /PRINCIPAL_SPOOF_REJECTED/);
    }

    // agent-a sees only alpha.example.com, never beta.example.com or agent-b or leaked secrets
    const listReply = await runScopedConnectionsQuery(
      { action: "list" },
      { dataDir: dir, trustedPrincipal: "agent-a", now },
    );
    assert.equal(listReply.isError, false);
    const text = listReply.content[0].text;
    assert.doesNotMatch(text, /must-never-leak|agent-b|beta\.example\.com/);
    const snap = JSON.parse(text);
    assert.equal(snap.scopedPrincipal, "agent-a");
    assert.ok(snap.connections.every((c) => c.site === "alpha.example.com"));

    // Cross-profile isolation when session is bound to "work"
    const crossProfile = await runScopedConnectionsQuery(
      { action: "check", site: "https://alpha.example.com", profile: "old" },
      { dataDir: dir, trustedPrincipal: "agent-a", boundProfile: "work", now },
    );
    assert.equal(crossProfile.isError, true);
    assert.match(crossProfile.content[0].text, /PROFILE_ISOLATION_REFUSED/);

    // Explicit permission refusal on site granted only to agent-b
    const crossAgent = await runScopedConnectionsQuery(
      { action: "check", site: "https://beta.example.com", profile: "work" },
      { dataDir: dir, trustedPrincipal: "agent-a", now },
    );
    assert.equal(crossAgent.isError, false);
    const denied = JSON.parse(crossAgent.content[0].text);
    assert.equal(denied.ok, false);
    assert.equal(denied.hasGrant, false);
    assert.match(denied.reason, /PERMISSION_NEEDED/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
