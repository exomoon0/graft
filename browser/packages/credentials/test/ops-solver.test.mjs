// Ops-solver primitives, daemon side: PSL registrable-domain vault binding, signup-domain
// pinning, DOM-secret capture + scrubbing, verifyKey, OTP polling over injected sources, and
// persisted portal cooldowns. Pure node: fake vault CLI runner, fake fetch, fake clocks and
// fake mailboxes — no browser is launched and no secret fixture leaves the process.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  captureSecret,
  capturedSecret,
  clearCapturedSecrets,
  clearPortalCooldown,
  clearSignupDomainPin,
  handleCredentialRequest,
  listPortalCooldowns,
  lookupVaultLogin,
  notePortalCooldown,
  activePortalCooldown,
  pinSignupDomain,
  pollForOtp,
  portalCooldownRemaining,
  registrableDomainOf,
  sameSite,
  scrubCapturedText,
  signupDomainAllows,
  verifyKey,
  verifySecretValue,
} from "../dist/index.js";

const SECRET = "sk-fixture-minted-key-1234567890";

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix));
}

/* ------------------------------------------------------------ PSL binding */

test("registrable domains follow the Public Suffix List incl. private suffixes", () => {
  assert.equal(registrableDomainOf("www.example.com"), "example.com");
  assert.equal(registrableDomainOf("app.example.com"), "example.com");
  assert.equal(registrableDomainOf("toolkit.co.uk"), "toolkit.co.uk");
  assert.equal(registrableDomainOf("evil.co.uk"), "evil.co.uk");
  assert.equal(registrableDomainOf("a.b.example.co.jp"), "example.co.jp");
  assert.equal(registrableDomainOf("shop.example.com.au"), "example.com.au");
  assert.equal(registrableDomainOf("foo.github.io"), "foo.github.io");
  assert.equal(registrableDomainOf("co.uk"), undefined);
  assert.equal(
    registrableDomainOf("github.io"),
    undefined,
    "a bare private suffix has no registrable domain",
  );
  assert.equal(registrableDomainOf("127.0.0.1"), undefined);
  assert.equal(registrableDomainOf("localhost"), undefined);
  assert.equal(registrableDomainOf("app.localhost"), undefined);
  assert.equal(registrableDomainOf("intranet"), undefined);
});

test("sameSite binds by registrable domain and never across it", () => {
  // Subdomain positives across the same registrable domain.
  assert.equal(sameSite("example.com", "www.example.com"), true);
  assert.equal(sameSite("www.example.com", "app.example.com"), true);
  assert.equal(sameSite("toolkit.co.uk", "app.toolkit.co.uk"), true);
  // Negatives: different registrable domains under one public suffix.
  assert.equal(sameSite("toolkit.co.uk", "evil.co.uk"), false);
  assert.equal(sameSite("evil.co.uk", "toolkit.co.uk"), false);
  assert.equal(sameSite("foo.github.io", "bar.github.io"), false);
  assert.equal(sameSite("example.com", "example.net"), false);
  assert.equal(sameSite("example.com", "notexample.com"), false);
  // A bare public suffix matches only itself; IPs and localhost are exact-only.
  assert.equal(sameSite("co.uk", "x.co.uk"), false);
  assert.equal(sameSite("co.uk", "co.uk"), true);
  assert.equal(sameSite("127.0.0.1", "127.0.0.1"), true);
  assert.equal(sameSite("127.0.0.1", "127.0.0.2"), false);
  assert.equal(sameSite("app.localhost", "localhost"), false);
  assert.equal(sameSite("app.localhost", "app.localhost"), true);
});

async function fakeOpBin() {
  const bin = await tempDir("ops-fake-bin-");
  const path = join(bin, "op");
  await writeFile(path, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(path, 0o755);
  return bin;
}

function opRunner(itemUrl) {
  const calls = [];
  return {
    calls,
    runner: async (_file, args) => {
      calls.push([...args]);
      if (args[0] === "whoami") return { code: 0, stdout: "{}", stderr: "" };
      if (args[0] === "item" && args[1] === "list")
        return {
          code: 0,
          stdout: JSON.stringify([{ id: "i1", title: "T", urls: [{ href: itemUrl }] }]),
          stderr: "",
        };
      if (args[0] === "item" && args[1] === "get")
        return {
          code: 0,
          stdout: JSON.stringify({
            id: "i1",
            title: "T",
            urls: [{ href: itemUrl }],
            fields: [
              { id: "username", purpose: "USERNAME", value: "alice@example.com" },
              { id: "password", purpose: "PASSWORD", value: SECRET },
            ],
          }),
          stderr: "",
        };
      return { code: 1, stdout: "", stderr: "" };
    },
  };
}

test("vault-cli lookup matches across subdomains of one registrable domain only", async () => {
  const bin = await fakeOpBin();
  const env = { PATH: bin, GRAFT_VAULT_CLI: "op" };
  const { runner } = opRunner("https://www.example.com/login");
  const found = await lookupVaultLogin("https://app.example.com/signin", undefined, {
    env,
    runner,
  });
  assert.equal(found.status, "found");
  assert.equal(found.logins[0].password, SECRET);

  const other = opRunner("https://toolkit.co.uk/login");
  const refused = await lookupVaultLogin("https://evil.co.uk/login", undefined, {
    env,
    runner: other.runner,
  });
  assert.equal(refused.status, "no-match");
  assert.equal(JSON.stringify(refused).includes(SECRET), false);
});

/* ------------------------------------------------------- signup-domain pin */

test("a fresh signup pin holds vault answers to the pinned registrable domain", async () => {
  const dir = await tempDir("ops-pin-");
  let now = 1_000_000;
  const clock = { now: () => now };
  const pin = await pinSignupDomain(dir, "https://www.example.com/signup", clock);
  assert.equal(pin.host, "example.com");
  assert.equal(pin.registrableDomain, "example.com");
  assert.equal(await signupDomainAllows(dir, "https://app.example.com/login", clock), true);
  assert.equal(await signupDomainAllows(dir, "https://accounts.google.com/", clock), false);
  assert.equal(await signupDomainAllows(dir, "https://example.com.evil.test/", clock), false);

  // After expiry, and after an explicit clear, the pin no longer binds.
  now += 16 * 60_000;
  assert.equal(await signupDomainAllows(dir, "https://accounts.google.com/", clock), true);
  await pinSignupDomain(dir, "https://example.com/signup", clock);
  assert.equal(await clearSignupDomainPin(dir, {}), true);
  assert.equal(await signupDomainAllows(dir, "https://accounts.google.com/", clock), true);

  // The login answer refuses the SSO page without even asking the vault CLI.
  const bin = await fakeOpBin();
  const env = { PATH: bin, GRAFT_VAULT_CLI: "op" };
  const { runner, calls } = opRunner("https://accounts.google.com/login");
  const handlerDir = await tempDir("ops-pin-handler-");
  await pinSignupDomain(handlerDir, "https://www.example.com/signup");
  const refused = await handleCredentialRequest(
    { credential: "login", url: "https://accounts.google.com/login" },
    handlerDir,
    undefined,
    { env, runner },
  );
  assert.equal(refused.error, "NO_SAVED_LOGIN");
  assert.match(refused.detail, /pinned/);
  assert.deepEqual(calls, [], "vault CLI must not be consulted off-domain");
});

test("pin and clear travel over the credential channel with sanitized answers", async () => {
  const dir = await tempDir("ops-pin-kind-");
  const pinned = await handleCredentialRequest(
    { credential: "pin-signup-domain", url: "https://app.example.com/signup" },
    dir,
  );
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.registrableDomain, "example.com");
  assert.equal(JSON.stringify(pinned).includes("secret"), false);
  const cleared = await handleCredentialRequest(
    { credential: "clear-signup-pin", url: "https://app.example.com/signup" },
    dir,
  );
  assert.deepEqual(cleared, { pinned: false });
  assert.equal(await signupDomainAllows(dir, "https://other.test/"), true);
});

/* ------------------------------------------------------------ secret capture */

test("a captured secret stays in the vault: callers and scrubbed text never see it", async () => {
  clearCapturedSecrets();
  try {
    const ref = captureSecret({
      url: "https://app.example.com/keys",
      value: SECRET,
      name: "API Key",
    });
    assert.equal(ref.registrableDomain, "example.com");
    assert.equal(ref.handle, "example.com:api-key");
    assert.equal(JSON.stringify(ref).includes(SECRET), false);
    assert.equal(capturedSecret(ref.handle)?.value, SECRET, "host-bound read only");
    const scrubbed = scrubCapturedText(`created ${SECRET} and token=${SECRET} done`);
    assert.equal(scrubbed.includes(SECRET), false);
    assert.match(scrubbed, /\[removed\]/);

    const dir = await tempDir("ops-capture-");
    const answer = await handleCredentialRequest(
      {
        credential: "capture-secret",
        url: "https://app.example.com/keys",
        secret: SECRET,
        name: "API Key",
      },
      dir,
    );
    assert.equal(answer.captured, true);
    assert.equal(answer.handle, "example.com:api-key");
    assert.equal(JSON.stringify(answer).includes(SECRET), false, "secret in the answer");
  } finally {
    clearCapturedSecrets();
  }
});

/* --------------------------------------------------------------- verifyKey */

test("verifyKey presents the captured secret host-side and returns status only", async () => {
  clearCapturedSecrets();
  try {
    const ref = captureSecret({
      url: "https://app.example.com/keys",
      value: SECRET,
      name: "api-key",
    });
    const seen = [];
    let now = 5_000;
    const fetchImpl = async (url, init) => {
      seen.push({ url: String(url), auth: init.headers.authorization });
      now += 37;
      return { status: 200 };
    };
    const ok = await verifyKey(ref.handle, "https://api.example.com/me", {
      fetchImpl,
      now: () => now,
    });
    assert.deepEqual(ok, { status: "ok", httpStatus: 200, latencyMs: 37 });
    assert.equal(seen[0].auth, `Bearer ${SECRET}`, "daemon presents it, code never holds it");
    assert.equal(JSON.stringify(ok).includes(SECRET), false);

    const unauthorized = await verifyKey(ref.handle, "https://api.example.com/me", {
      fetchImpl: async () => ({ status: 401 }),
      now: () => now,
    });
    assert.equal(unauthorized.status, "unauthorized");

    const missing = await verifyKey("nope.example.com:api-key", "https://api.example.com/me", {
      fetchImpl: async () => {
        throw new Error("must not be called");
      },
    });
    assert.deepEqual(missing, { status: "not-found", latencyMs: 0 });

    const boom = await verifyKey(ref.handle, "https://api.example.com/me", {
      fetchImpl: async () => {
        throw new Error(`gave up on ${SECRET}`);
      },
      now: () => now,
    });
    assert.equal(boom.status, "error");
    assert.equal(JSON.stringify(boom).includes(SECRET), false);

    await assert.rejects(
      verifyKey(ref.handle, "http://api.example.com/me", { fetchImpl }),
      /https/,
    );
    const direct = await verifySecretValue(SECRET, "http://127.0.0.1:9/me", {
      fetchImpl: async () => ({ status: 403 }),
      scheme: "ApiKey",
      now: () => now,
    });
    assert.equal(direct.status, "forbidden");
  } finally {
    clearCapturedSecrets();
  }
});

/* ---------------------------------------------------------------- OTP poll */

function fakeClock(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
    sleep: async (ms) => {
      now += ms;
    },
  };
}

test("pollForOtp finds a fresh code from a plus-alias inbox and returns code only", async () => {
  const clock = fakeClock(100_000);
  let reads = 0;
  const source = async () => {
    reads += 1;
    if (reads < 3) return [];
    return [
      {
        from: "Site <no-reply@site.test>",
        to: "user+shop@inbox.test",
        subject: "Your verification code",
        body: "Your one-time code is 482913. It expires soon.",
        dateMs: 100_000,
      },
    ];
  };
  const result = await pollForOtp({
    source,
    sender: "site.test",
    alias: "shop",
    sinceMs: 99_000,
    timeoutMs: 30_000,
    intervalMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.deepEqual(result, { found: true, code: "482913", from: "Site <no-reply@site.test>" });
});

test("pollForOtp is bounded and cancellable, with a clean handoff signal when missing", async () => {
  const clock = fakeClock(0);
  const missing = await pollForOtp({
    source: async () => [{ from: "a@b.test", body: "no digits worth reading" }],
    timeoutMs: 5_000,
    intervalMs: 1_000,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.deepEqual(missing, {
    found: false,
    code: null,
    reason: "OTP_NOT_FOUND",
    handoff: missing.handoff,
  });
  assert.match(missing.handoff, /handoff|hand off/i);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await pollForOtp({
    source: async () => {
      throw new Error("must not be read");
    },
    signal: controller.signal,
    timeoutMs: 5_000,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(cancelled.reason, "CANCELLED");
});

test("pollForOtp skips stale mail, survives a transient source failure, honors patterns", async () => {
  const clock = fakeClock(200_000);
  let reads = 0;
  const source = async () => {
    reads += 1;
    if (reads === 1) throw new Error("imap hiccup (no credentials echoed)");
    return [
      { from: "x@y.test", body: "code 111111", dateMs: 100_000 },
      { from: "x@y.test", body: "reference ZZ-7788 end", dateMs: 199_000 },
    ];
  };
  const result = await pollForOtp({
    source,
    sinceMs: 150_000,
    pattern: /ZZ-(\d{4})/,
    timeoutMs: 10_000,
    intervalMs: 500,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.deepEqual(result, { found: true, code: "7788", from: "x@y.test" });
});

/* --------------------------------------------------------------- cooldowns */

test("persisted cooldowns bind by registrable domain and clear on request", async () => {
  const dir = await tempDir("ops-cooldown-");
  let now = 10_000_000;
  const clock = { now: () => now };
  const entry = await notePortalCooldown(dir, "https://app.toolkit.co.uk/paywall", "PAYWALL", {
    ...clock,
    reason: "paywall shown",
  });
  assert.equal(entry.domain, "toolkit.co.uk");
  assert.equal(entry.until - entry.notedAt, 10 * 60_000);
  assert.equal(
    (await activePortalCooldown(dir, "https://www.toolkit.co.uk/", clock))?.kind,
    "PAYWALL",
  );
  assert.equal(await activePortalCooldown(dir, "https://evil.co.uk/", clock), undefined);
  assert.ok((await portalCooldownRemaining(dir, "toolkit.co.uk", clock)) > 0);

  // Persisted on disk beside the other daemon indexes, readable back verbatim.
  const onDisk = JSON.parse(await readFile(join(dir, "cooldowns.json"), "utf8"));
  assert.equal(onDisk.cooldowns[0].domain, "toolkit.co.uk");
  assert.equal((await listPortalCooldowns(dir, clock)).length, 1);

  // Expired entries prune; clearing one domain leaves the rest.
  await notePortalCooldown(dir, "https://rate.example.test/", "RATE_LIMITED", {
    ...clock,
    ttlMs: 1_000,
  });
  now += 2_000;
  assert.deepEqual(
    (await listPortalCooldowns(dir, clock)).map((item) => item.domain),
    ["toolkit.co.uk"],
  );
  assert.equal(await clearPortalCooldown(dir, "https://toolkit.co.uk/", clock), true);
  assert.equal(await clearPortalCooldown(dir, "https://toolkit.co.uk/", clock), false);
  assert.deepEqual(await listPortalCooldowns(dir, clock), []);
});

test("cooldown kinds travel over the credential channel", async () => {
  const dir = await tempDir("ops-cooldown-kind-");
  const noted = await handleCredentialRequest(
    { credential: "cooldown-note", url: "https://idcheck.example.test/verify", kind: "ID_CHECK" },
    dir,
  );
  assert.equal(noted.cooldown.kind, "ID_CHECK");
  const checked = await handleCredentialRequest(
    { credential: "cooldown-check", url: "https://sub.idcheck.example.test/" },
    dir,
  );
  assert.equal(checked.cooldown?.kind, "ID_CHECK");
  assert.ok(checked.remainingMs > 0);
  const listed = await handleCredentialRequest(
    { credential: "cooldown-list", url: "https://idcheck.example.test/" },
    dir,
  );
  assert.equal(listed.cooldowns.length, 1);
  const cleared = await handleCredentialRequest(
    { credential: "cooldown-clear", url: "https://idcheck.example.test/" },
    dir,
  );
  assert.deepEqual(cleared, { cleared: true });
});
