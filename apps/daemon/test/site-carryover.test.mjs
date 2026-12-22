// Scoped site carryover: server-minted single-use approval grants (J29), multi-account
// isolation fail-closed (J30), truthful verification with HTTPS /handoff fallback (J31), and
// atomic cancel/expiry/revoke fencing (J32). Fake runtime/CDP only; no Chrome or live secrets.
import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { approvalRows, performApprovalAction } from "../dist/approvals.js";
import { assertEphemeralPublicKey } from "../dist/carryover-envelope.js";
import { clearPreparedCarryoverSessions } from "../dist/core-carryover.js";
import {
  trustCarryoverIssuer,
  CARRYOVER_PROPOSAL_TTL_MS,
  registerCarryoverProposal,
  pendingCarryoverProposal,
  approveCarryoverProposal,
  clearCarryoverGrants,
} from "../dist/carryover-grants.js";
import { registerApprovalsUrl } from "../dist/approvals-url.js";
import { writeDaemonCarryoverPolicy } from "../dist/carryover-policy.js";
import vm from "node:vm";
import { observationCode, observeExactDocument } from "../dist/site-account-observer.js";
import {
  NOW,
  REQUEST_ID,
  SECRET_COOKIE,
  SECRET_LOCAL,
  SECRET_SESSION,
  approveCarryover,
  authEntry,
  callCarryover,
  exportBody,
  fakeRuntime,
  importBody,
  prepareAllowed,
  prepareBody,
  tempDir,
  waitingFor,
} from "./site-carryover-helpers.mjs";

test("login text cannot verify an account and a new navigation epoch invalidates the read", async () => {
  let frameReads = 0;
  const command = async (method) => {
    if (method === "Runtime.evaluate")
      return {
        result: {
          value: {
            url: "https://x.com/login",
            hasLoginForm: true,
            text: "Sign in with username @bob",
            account: "@bob",
          },
        },
      };
    return {
      frameTree: {
        frame: { id: "main", loaderId: String(frameReads), url: "https://x.com/login" },
      },
    };
  };
  assert.equal((await observeExactDocument(7, command)).signedIn, false);
  assert.equal((await observeExactDocument(7, command)).account, undefined);
  const racing = (method) => {
    if (method === "Page.getFrameTree") frameReads++;
    return command(method);
  };
  assert.equal(await observeExactDocument(7, racing), undefined);
});

test("X active-account observation handles legacy switcher, aria-label Account menu, compact profile link, and fails closed on ambiguity", () => {
  const runObservation = (elementsBySelector) => {
    class FakeHTMLElement {
      constructor({ innerText = "", attrs = {}, visible = true } = {}) {
        this.innerText = innerText;
        this.attrs = attrs;
        this.visible = visible;
      }
      getClientRects() {
        return this.visible ? [{}] : [];
      }
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
      }
    }
    const sandbox = {
      HTMLElement: FakeHTMLElement,
      location: { href: "https://x.com/home", hostname: "x.com" },
      document: {
        querySelectorAll(selector) {
          const list = elementsBySelector[selector] ?? [];
          return list.map((item) => new FakeHTMLElement(item));
        },
      },
    };
    return vm.runInNewContext(observationCode(), sandbox);
  };

  const switcherSel =
    '[data-testid="SideNav_AccountSwitcher_Button"], button[aria-label="Account menu"]';
  const profileSel =
    'nav a[aria-label="Profile"][href^="/"], a[data-testid="AppTabBar_Profile_Link"][href^="/"]';

  // Updated X sidebar using aria-label="Account menu" without legacy data-testid
  assert.equal(
    runObservation({ [switcherSel]: [{ innerText: "Display Name\n@alice_dev" }] }).account,
    "@alice_dev",
  );
  // Compact sidebar where button hides handle text, falling back to visible Profile nav link
  assert.equal(
    runObservation({
      [switcherSel]: [{ innerText: "" }],
      [profileSel]: [{ attrs: { href: "/alice_dev" } }],
    }).account,
    "@alice_dev",
  );
  // Multiple distinct handles in switcher must fail closed
  assert.equal(
    runObservation({
      [switcherSel]: [{ innerText: "@alice_dev\n@bob_dev" }],
      [profileSel]: [{ attrs: { href: "/alice_dev" } }],
    }).account,
    null,
  );
  // Hidden elements must be ignored
  assert.equal(
    runObservation({
      [switcherSel]: [{ innerText: "@alice_dev", visible: false }],
      [profileSel]: [{ attrs: { href: "/alice_dev" }, visible: false }],
    }).account,
    null,
  );
});

test("ask refuses caller approval flags before touching browser state", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  for (const body of [prepareBody(), prepareBody({ approve: true, approved: true })]) {
    const denied = await callCarryover(dir, runtime, waiting.waiting, body);
    assert.equal(denied.ok, false);
    assert.match(denied.error, /CARRYOVER_APPROVAL_REQUIRED/);
  }
  assert.deepEqual(calls, { export: [], import: [], fallback: [] });
});

test("approval gating: prepare requires a waiting auth request in exact scope", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const missing = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ approvalId: "wunknown123456789012" }),
  );
  assert.equal(missing.ok, false);
  assert.match(missing.error, /CARRYOVER_REQUEST_NOT_WAITING/);
  assert.match(missing.error, /viewer-only one-tap link or browser\.handoff auth-card id/);
  const wrongAccount = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ account: "@other" }),
  );
  assert.equal(wrongAccount.ok, false);
  assert.match(wrongAccount.error, /CARRYOVER_SCOPE_MISMATCH/);
  const wrongSite = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ site: "example.com" }),
  );
  assert.equal(wrongSite.ok, false);
  assert.match(wrongSite.error, /CARRYOVER_SCOPE_MISMATCH/);
  const wrongKind = waitingFor(authEntry({ kind: "handoff" }));
  const kindReply = await callCarryover(dir, runtime, wrongKind.waiting, prepareBody());
  assert.equal(kindReply.ok, false);
  assert.match(kindReply.error, /CARRYOVER_SCOPE_MISMATCH/);
});

test("exclusion list and declared unsupported/delegated modes fail closed", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const policyPath = join(dir, "remote-carryover.json");
  await writeFile(
    policyPath,
    JSON.stringify({ version: 1, scopes: [], excludedSites: ["x.com"] }),
    { mode: 0o600 },
  );
  const excluded = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(excluded.ok, false);
  assert.match(excluded.error, /SITE_EXCLUDED/);
  await writeFile(
    policyPath,
    JSON.stringify({
      version: 1,
      scopes: [
        { site: "x.com", account: "@acct", mode: "unsupported", host: "box", profile: "eval" },
      ],
    }),
    { mode: 0o600 },
  );
  const unsupported = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(unsupported.ok, false);
  assert.match(unsupported.error, /UNSUPPORTED_CARRYOVER/);
  await writeFile(
    policyPath,
    JSON.stringify({
      version: 1,
      scopes: [
        { site: "x.com", account: "@acct", mode: "delegated-auth", host: "box", profile: "eval" },
      ],
    }),
    { mode: 0o600 },
  );
  const delegated = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(delegated.ok, false);
  assert.match(delegated.error, /UNSUPPORTED_CARRYOVER/);
});

test("happy path prepare -> export -> import verifies the account and leaks no plaintext", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting.waiting);
  assert.equal(prepared.result.binding.host, "box-host");
  assert.equal(prepared.result.binding.profile, "eval");
  assert.equal(prepared.result.binding.site, "x.com");
  assert.equal(prepared.result.binding.account, "@acct");
  assert.equal(prepared.result.tabId, 7);
  assert.equal(prepared.result.expiresAt > NOW, true);
  assertEphemeralPublicKey(prepared.result.publicKey);

  const exportNoGrant = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    exportBody(prepared, { grant: undefined }),
  );
  assert.equal(exportNoGrant.ok, false);
  assert.match(exportNoGrant.error, /CARRYOVER_APPROVAL_REQUIRED/);

  const exported = await callCarryover(dir, runtime, waiting.waiting, exportBody(prepared));
  assert.equal(exported.ok, true, exported.error);
  const exportJson = JSON.stringify(exported);
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION, "sso-value"])
    assert.equal(exportJson.includes(secret), false, `${secret} leaked from export`);
  assert.equal(exported.result.envelope.meta.cookies, 2);
  assert.equal(calls.export[0].profile, "mac-profile");

  const importNoGrant = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported, { grant: undefined }),
  );
  assert.equal(importNoGrant.ok, false);
  assert.match(importNoGrant.error, /CARRYOVER_APPROVAL_REQUIRED/);

  const imported = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    importBody(prepared, exported),
  );
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "verified-signed-in");
  assert.equal(imported.result.verifiedAccount, "@acct");
  assert.equal(imported.result.requestResolved, true);
  assert.deepEqual(waiting.resolved, [[REQUEST_ID, "done"]]);
  const importJson = JSON.stringify(imported);
  for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION, "sso-value"])
    assert.equal(importJson.includes(secret), false, `${secret} leaked from receipt`);
  assert.equal(importJson.includes("envelope"), false, "receipt never returns ciphertext either");
  const files = await readdir(dir);
  for (const file of files) {
    const text = await readFile(join(dir, file), "utf8");
    for (const secret of [SECRET_COOKIE, SECRET_LOCAL, SECRET_SESSION])
      assert.equal(text.includes(secret), false, `${secret} reached disk in ${file}`);
  }
  const replay = await callCarryover(dir, runtime, waiting.waiting, importBody(prepared, exported));
  assert.equal(replay.ok, false);
  assert.match(replay.error, /CARRYOVER_SESSION_UNKNOWN/);
});

test("J29: human /approvals approval mints a scoped single-use grant and rejects booleans, tampering and replay", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());

  const first = await callCarryover(
    dir,
    runtime,
    waiting,
    prepareBody({ approve: true, approved: true }),
  );
  assert.equal(first.ok, false);
  assert.match(first.error, /CARRYOVER_APPROVAL_REQUIRED/);
  assert.deepEqual(calls, { export: [], import: [], fallback: [] });

  const rows = approvalRows([authEntry()], NOW, undefined, dir);
  assert.equal(rows[0].carryover.site, "x.com");
  assert.equal(rows[0].carryover.sourceHost, "box-host");
  assert.equal(rows[0].carryover.sourceProfile, "mac-profile");
  assert.equal(rows[0].carryover.destHost, "box-host");
  assert.equal(rows[0].carryover.destProfile, "eval");
  assert.deepEqual(rows[0].carryover.origins.includes("https://x.com"), true);

  await assert.rejects(
    () =>
      performApprovalAction(
        { waiting, directory: dir, hostName: "box-host", now: () => NOW },
        REQUEST_ID,
        "approve-carryover",
        NOW,
        { human: false },
      ),
    /HUMAN_APPROVAL_REQUIRED/,
  );
  assert.equal(approvalRows([authEntry()], NOW, undefined, dir)[0].carryover !== undefined, true);

  const approved = await approveCarryover(dir, waiting, { human: true });
  assert.equal(approved.carryoverApproved, true);
  assert.equal(approvalRows([authEntry()], NOW, undefined, dir)[0].carryover, undefined);

  const prepared = await callCarryover(dir, runtime, waiting, prepareBody());
  assert.equal(prepared.ok, true, prepared.error);
  assert.match(prepared.result.grant, /^graft-carryover-grant\.v1\./);
  const payload = JSON.parse(
    Buffer.from(prepared.result.grant.split(".")[2], "base64url").toString("utf8"),
  );
  assert.equal(payload.approvedBy, "human");
  assert.equal(payload.sourceHost, "box-host");
  assert.equal(payload.sourceProfile, "mac-profile");
  assert.equal(payload.destHost, "box-host");
  assert.equal(payload.destProfile, "eval");
  assert.equal(payload.site, "x.com");
  assert.equal(payload.account, "@acct");
  assert.equal(payload.requestId, REQUEST_ID);
  assert.deepEqual(payload.origins.includes("https://x.com"), true);
  assert.equal(payload.issuer, "box-host");

  const booleanExport = await callCarryover(
    dir,
    runtime,
    waiting,
    exportBody(prepared, { grant: undefined, approve: true, approved: true }),
  );
  assert.equal(booleanExport.ok, false);
  assert.match(booleanExport.error, /CARRYOVER_APPROVAL_REQUIRED/);

  const tamperAccount = await callCarryover(
    dir,
    runtime,
    waiting,
    exportBody(prepared, {
      account: "@other",
      binding: { ...prepared.result.binding, account: "@other" },
    }),
  );
  assert.equal(tamperAccount.ok, false);
  assert.match(tamperAccount.error, /CARRYOVER_GRANT_INVALID/);

  const tamperProfile = await callCarryover(
    dir,
    runtime,
    waiting,
    exportBody(prepared, { sourceProfile: "other-profile" }),
  );
  assert.equal(tamperProfile.ok, false);
  assert.match(tamperProfile.error, /CARRYOVER_GRANT_INVALID/);

  const tamperHost = await callCarryover(
    dir,
    runtime,
    waiting,
    exportBody(prepared, {
      host: "other-host",
      binding: { ...prepared.result.binding, host: "other-host" },
    }),
  );
  assert.equal(tamperHost.ok, false);
  assert.match(tamperHost.error, /CARRYOVER_GRANT_INVALID/);
});

test("J29: grant is single-use per step and caller booleans never replace it", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  const prepared = await prepareAllowed(dir, runtime, waiting);
  const exported = await callCarryover(dir, runtime, waiting, exportBody(prepared));
  assert.equal(exported.ok, true, exported.error);

  const replayExport = await callCarryover(dir, runtime, waiting, exportBody(prepared));
  assert.equal(replayExport.ok, false);
  assert.match(replayExport.error, /CARRYOVER_GRANT_USED/);

  const booleanImport = await callCarryover(
    dir,
    runtime,
    waiting,
    importBody(prepared, exported, { grant: undefined, approve: true, approved: true }),
  );
  assert.equal(booleanImport.ok, false);
  assert.match(booleanImport.error, /CARRYOVER_APPROVAL_REQUIRED/);
  assert.equal(calls.import.length, 0);

  const imported = await callCarryover(dir, runtime, waiting, importBody(prepared, exported));
  assert.equal(imported.ok, true, imported.error);
  assert.equal(imported.result.outcome, "verified-signed-in");
});

test("J29: policy scope changes and off invalidate grants on both source export and destination import", async (t) => {
  const destDir = await tempDir(t, "graft-carryover-dest-");
  const sourceDir = await tempDir(t, "graft-carryover-source-");
  clearPreparedCarryoverSessions(destDir);
  clearPreparedCarryoverSessions(sourceDir);
  t.after(() => {
    clearPreparedCarryoverSessions(destDir);
    clearPreparedCarryoverSessions(sourceDir);
  });
  await writeDaemonCarryoverPolicy(destDir, { policy: "allow" });
  await writeDaemonCarryoverPolicy(sourceDir, { policy: "allow" });
  const { runtime } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());

  const info = await callCarryover(destDir, runtime, waiting, { action: "info" });
  assert.equal(info.ok, true, info.error);
  const prepared = await prepareAllowed(destDir, runtime, waiting);

  await writeDaemonCarryoverPolicy(sourceDir, { policy: "off" });
  const sourceOff = await callCarryover(sourceDir, runtime, waiting, exportBody(prepared));
  assert.equal(sourceOff.ok, false);
  assert.match(sourceOff.error, /UNSUPPORTED_CARRYOVER/);

  await writeDaemonCarryoverPolicy(sourceDir, { policy: "allow" });
  await trustCarryoverIssuer(sourceDir, info.result.hostName, info.result.grantPublicKey);
  const exported = await callCarryover(sourceDir, runtime, waiting, exportBody(prepared));
  assert.equal(exported.ok, true, exported.error);

  await writeDaemonCarryoverPolicy(destDir, { policy: "off" });
  const destOff = await callCarryover(destDir, runtime, waiting, importBody(prepared, exported));
  assert.equal(destOff.ok, false);
  assert.match(destOff.error, /UNSUPPORTED_CARRYOVER/);
});

test("J29: ask grant invalidates when policy origins change after approval", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  await callCarryover(dir, runtime, waiting, prepareBody());
  await approveCarryover(dir, waiting, { human: true });
  const prepared = await callCarryover(dir, runtime, waiting, prepareBody());
  assert.equal(prepared.ok, true, prepared.error);
  await writeDaemonCarryoverPolicy(dir, {
    policy: "ask",
    excludedSites: ["accounts.x.com"],
  });
  const changed = await callCarryover(dir, runtime, waiting, exportBody(prepared));
  assert.equal(changed.ok, false);
  assert.match(changed.error, /CARRYOVER_GRANT_INVALID/);
});

test("J29: destination refuses a grant minted by another daemon even when its key is pinned", async (t) => {
  const destDir = await tempDir(t, "graft-carryover-dest-");
  const otherDir = await tempDir(t, "graft-carryover-other-");
  clearPreparedCarryoverSessions(destDir);
  clearPreparedCarryoverSessions(otherDir);
  t.after(() => {
    clearPreparedCarryoverSessions(destDir);
    clearPreparedCarryoverSessions(otherDir);
  });
  await writeDaemonCarryoverPolicy(destDir, { policy: "allow" });
  await writeDaemonCarryoverPolicy(otherDir, { policy: "allow" });
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  const otherInfo = await callCarryover(otherDir, runtime, waiting, { action: "info" });
  assert.equal(otherInfo.ok, true, otherInfo.error);
  await trustCarryoverIssuer(destDir, otherInfo.result.hostName, otherInfo.result.grantPublicKey);
  const otherPrepared = await prepareAllowed(otherDir, runtime, waiting);
  const destPrepared = await prepareAllowed(destDir, runtime, waiting);
  const exported = await callCarryover(destDir, runtime, waiting, exportBody(destPrepared));
  assert.equal(exported.ok, true, exported.error);
  const imported = await callCarryover(
    destDir,
    runtime,
    waiting,
    importBody(destPrepared, exported, { grant: otherPrepared.result.grant }),
  );
  assert.equal(imported.ok, false);
  assert.match(imported.error, /CARRYOVER_GRANT_INVALID/);
  assert.match(imported.error, /issued by this daemon/);
  assert.equal(calls.import.length, 0);
});

test("J29: allow still requires a grant and refuses protected sensitive hosts", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const protectedReply = await callCarryover(
    dir,
    runtime,
    waiting.waiting,
    prepareBody({ site: "paypal.com", account: "owner@example.test" }),
  );
  assert.equal(protectedReply.ok, false);
  assert.match(protectedReply.error, /SITE_EXCLUDED/);
  assert.deepEqual(calls, { export: [], import: [], fallback: [] });
});

test("source active-account mismatch blocks export before transfer and stays retryable", async (t) => {
  const dir = await tempDir(t);
  await writeDaemonCarryoverPolicy(dir, { policy: "allow" });
  clearPreparedCarryoverSessions(dir);
  t.after(() => clearPreparedCarryoverSessions(dir));
  const { runtime, calls } = fakeRuntime();
  const { waiting } = waitingFor(authEntry());
  let active = "@exomoon0";
  const observeSource = async () => ({ signedIn: true, account: active });
  const prepared = await callCarryover(dir, runtime, waiting, prepareBody(), { observeSource });
  assert.equal(prepared.ok, true, prepared.error);
  const blocked = await callCarryover(dir, runtime, waiting, exportBody(prepared), {
    observeSource,
  });
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /CARRYOVER_SOURCE_ACCOUNT_MISMATCH/);
  assert.match(
    blocked.error,
    /Currently active on source Chrome: @exomoon0\. Switch to @acct in Chrome first, then click Approve\./,
  );
  assert.equal(calls.export.length, 0, "no partial export");
  assert.equal(calls.import.length, 0);
  active = "@acct";
  const exported = await callCarryover(dir, runtime, waiting, exportBody(prepared), {
    observeSource,
  });
  assert.equal(exported.ok, true, exported.error);
  assert.equal(calls.export.length, 1);
});

test("CARRYOVER_APPROVAL_REQUIRED includes the exact clickable /approvals URL when the inbox is registered", async (t) => {
  const dir = await tempDir(t);
  clearPreparedCarryoverSessions(dir);
  t.after(() => {
    clearPreparedCarryoverSessions(dir);
    registerApprovalsUrl(undefined);
  });
  const { runtime } = fakeRuntime();
  const waiting = waitingFor(authEntry());
  const url = "http://100.64.12.34:4781/approvals#token=abc123_XYZ";
  registerApprovalsUrl(url);
  const denied = await callCarryover(dir, runtime, waiting.waiting, prepareBody());
  assert.equal(denied.ok, false);
  assert.match(denied.error, /CARRYOVER_APPROVAL_REQUIRED/);
  assert.ok(denied.error.includes(url), `exact URL missing: ${denied.error}`);
  assert.match(denied.error, /approve the carryover request, then retry/);
});

test("carryover proposal TTL is 15 minutes and still expires fail-closed", async (t) => {
  const dir = await tempDir(t);
  clearCarryoverGrants(dir);
  t.after(() => clearCarryoverGrants(dir));
  assert.equal(CARRYOVER_PROPOSAL_TTL_MS, 15 * 60_000);
  const binding = {
    sourceHost: "box-host",
    sourceProfile: "mac-profile",
    destHost: "box-host",
    destProfile: "eval",
    origins: ["https://x.com"],
    site: "x.com",
    account: "@acct",
    requestId: REQUEST_ID,
  };
  registerCarryoverProposal(dir, binding, NOW);
  assert.ok(pendingCarryoverProposal(dir, REQUEST_ID, NOW + 14 * 60_000 + 59_000));
  assert.equal(pendingCarryoverProposal(dir, REQUEST_ID, NOW + 15 * 60_000 + 1), undefined);
  assert.throws(
    () => approveCarryoverProposal(dir, REQUEST_ID, NOW + 15 * 60_000 + 1),
    /CARRYOVER_APPROVAL_REQUIRED/,
  );
  registerCarryoverProposal(dir, binding, NOW);
  const approved = approveCarryoverProposal(dir, REQUEST_ID, NOW + 15 * 60_000 - 1);
  assert.ok(approved.token.startsWith("graft-carryover-grant.v1."));
});
