// Destination policy unit tests: metadata and link-local are always refused, private and
// loopback are configurable (both default true), and resolved addresses are checked/pinned
// exactly once so DNS rebinding cannot slip past the pre-connect decision.
import assert from "node:assert/strict";
import test from "node:test";
import {
  checkDestination,
  classifyAddress,
  classifyHostname,
  formatAuthorityHost,
  normalizeHost,
  parseAddressLiteral,
} from "../dist/network-policy.js";

const PERMISSIVE = { allowPrivateNetwork: true, allowLoopback: true };
const STRICT = { allowPrivateNetwork: false, allowLoopback: false };
const NO_PRIVATE = { allowPrivateNetwork: false, allowLoopback: true };
const NO_LOOPBACK = { allowPrivateNetwork: true, allowLoopback: false };

test("metadata addresses are always refused, including mapped, NAT64 and IPv6 forms", () => {
  for (const address of [
    "169.254.169.254",
    "169.254.170.2",
    "100.100.100.200",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "64:ff9b::a9fe:a9fe",
    "fd00:ec2::254",
    "fd20:ce::254",
    "[fd00:ec2::254]",
  ]) {
    for (const policy of [PERMISSIVE, STRICT, NO_PRIVATE, NO_LOOPBACK]) {
      const verdict = classifyAddress(address, policy);
      assert.equal(verdict?.category, "metadata", `${address} ${JSON.stringify(policy)}`);
    }
  }
});

test("link-local addresses are always refused under every policy", () => {
  for (const address of [
    "169.254.1.1",
    "169.254.255.254",
    "fe80::1",
    "fe80::a9fe:a9fe",
    "febf::1",
  ]) {
    for (const policy of [PERMISSIVE, STRICT, NO_PRIVATE, NO_LOOPBACK])
      assert.equal(classifyAddress(address, policy)?.category, "link-local", address);
  }
});

test("loopback is allowed by default and fails closed when allowLoopback is false", () => {
  for (const address of ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "::127.0.0.1"]) {
    assert.equal(classifyAddress(address, PERMISSIVE), undefined, address);
    assert.equal(classifyAddress(address, NO_PRIVATE), undefined, address);
    assert.equal(classifyAddress(address, NO_LOOPBACK)?.category, "loopback", address);
    assert.equal(classifyAddress(address, STRICT)?.category, "loopback", address);
  }
});

test("private network ranges are allowed by default and fail closed when disabled", () => {
  for (const address of [
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.10",
    "100.64.0.1",
    "0.0.0.0",
    "fd00::5",
    "fc12::1",
    "::ffff:10.0.0.5",
    "64:ff9b::a00:5",
  ]) {
    assert.equal(classifyAddress(address, PERMISSIVE), undefined, address);
    assert.equal(classifyAddress(address, NO_LOOPBACK), undefined, address);
    assert.equal(classifyAddress(address, NO_PRIVATE)?.category, "private", address);
    assert.equal(classifyAddress(address, STRICT)?.category, "private", address);
  }
});

test("public addresses stay allowed under every policy", () => {
  for (const address of ["93.184.215.14", "1.1.1.1", "2606:2800:220:1:248:1893:25c8:1946"]) {
    for (const policy of [PERMISSIVE, STRICT, NO_PRIVATE, NO_LOOPBACK])
      assert.equal(classifyAddress(address, policy), undefined, address);
  }
});

test("hostname rules catch metadata names, local names and literal spellings before DNS", () => {
  for (const host of [
    "metadata.google.internal",
    "METADATA.GOOGLE.INTERNAL.",
    "metadata.goog",
    "x.metadata.goog",
    "instance-data.ec2.internal",
  ])
    assert.equal(classifyHostname(host, PERMISSIVE)?.category, "metadata", host);
  assert.equal(classifyHostname("localhost", PERMISSIVE), "resolve");
  assert.equal(classifyHostname("app.localhost", PERMISSIVE), "resolve");
  assert.equal(classifyHostname("localhost", NO_LOOPBACK)?.category, "loopback");
  assert.equal(classifyHostname("app.localhost", NO_LOOPBACK)?.category, "loopback");
  assert.equal(classifyHostname("printer.local", PERMISSIVE), "resolve");
  assert.equal(classifyHostname("db.internal", PERMISSIVE), "resolve");
  assert.equal(classifyHostname("printer.local", NO_PRIVATE)?.category, "private");
  assert.equal(classifyHostname("db.internal", NO_PRIVATE)?.category, "private");
  assert.equal(classifyHostname("[::ffff:169.254.169.254]", PERMISSIVE)?.category, "metadata");
  assert.equal(classifyHostname("169.254.169.254", PERMISSIVE)?.category, "metadata");
});

test("address literal parsing normalizes IPv6 and recognizes mapped forms", () => {
  assert.deepEqual(parseAddressLiteral("127.0.0.1"), { address: "127.0.0.1", family: 4 });
  assert.deepEqual(parseAddressLiteral("[::1]"), {
    address: "0:0:0:0:0:0:0:1",
    family: 6,
  });
  assert.deepEqual(parseAddressLiteral("::ffff:169.254.169.254"), {
    address: "0:0:0:0:0:ffff:a9fe:a9fe",
    family: 6,
  });
  assert.equal(parseAddressLiteral("example.com"), undefined);
  assert.equal(normalizeHost(" EXAMPLE.COM. "), "example.com");
  assert.equal(formatAuthorityHost("::1"), "[::1]");
  assert.equal(formatAuthorityHost("127.0.0.1"), "127.0.0.1");
});

test("checkDestination pins a literal without calling the resolver", async () => {
  let calls = 0;
  const resolve = async () => {
    calls++;
    return [{ address: "169.254.169.254", family: 4 }];
  };
  const publicLiteral = await checkDestination("93.184.215.14", 443, PERMISSIVE, resolve);
  assert.equal(publicLiteral.ok, true);
  assert.equal(publicLiteral.literal, true);
  assert.equal(publicLiteral.address, "93.184.215.14");
  const metadata = await checkDestination("169.254.169.254", 80, PERMISSIVE, resolve);
  assert.equal(metadata.ok, false);
  assert.equal(metadata.violation.category, "metadata");
  assert.equal(calls, 0);
});

test("checkDestination resolves once and returns the checked pin", async () => {
  let calls = 0;
  const resolve = async (host) => {
    calls++;
    assert.equal(host, "public.example");
    return [
      { address: "93.184.215.14", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ];
  };
  const result = await checkDestination("public.example", 443, STRICT, resolve);
  assert.equal(result.ok, true);
  assert.equal(result.address, "93.184.215.14");
  assert.equal(result.family, 4);
  assert.equal(result.literal, false);
  assert.equal(calls, 1);
});

test("checkDestination canonicalizes resolved IPv6 answers for the connection pin", async () => {
  const result = await checkDestination("v6.example", 443, PERMISSIVE, async () => [
    { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.family, 6);
  assert.equal(result.address, "2606:2800:220:1:248:1893:25c8:1946");
});

test("DNS resolution into metadata, loopback or private ranges fails closed", async () => {
  const to =
    (address, family = address.includes(":") ? 6 : 4) =>
    async () => [{ address, family }];
  const meta = await checkDestination("rebind.example", 80, NO_LOOPBACK, to("169.254.169.254"));
  assert.equal(meta.ok, false);
  assert.equal(meta.violation.category, "metadata");
  assert.match(meta.violation.reason, /rebind\.example resolved to metadata/);
  const metaV6 = await checkDestination("rebind.example", 80, PERMISSIVE, to("fd00:ec2::254"));
  assert.equal(metaV6.ok, false);
  assert.equal(metaV6.violation.category, "metadata");
  const loop = await checkDestination("rebind.example", 80, NO_LOOPBACK, to("127.0.0.1"));
  assert.equal(loop.ok, false);
  assert.equal(loop.violation.category, "loopback");
  const priv = await checkDestination("rebind.example", 80, NO_PRIVATE, to("10.0.0.5"));
  assert.equal(priv.ok, false);
  assert.equal(priv.violation.category, "private");
  const mixed = await checkDestination("mixed.example", 80, NO_LOOPBACK, async () => [
    { address: "93.184.215.14", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ]);
  assert.equal(mixed.ok, false, "one blocked answer refuses the whole resolution");
  assert.equal(mixed.violation.category, "loopback");
});

test("resolver failure and empty answers fail closed", async () => {
  const failed = await checkDestination("nowhere.example", 80, PERMISSIVE, async () => {
    throw new Error("ENOTFOUND");
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.violation.category, "resolution");
  const empty = await checkDestination("nowhere.example", 80, PERMISSIVE, async () => []);
  assert.equal(empty.ok, false);
  assert.equal(empty.violation.category, "resolution");
});

test("hostname local rules fail closed before DNS when disabled", async () => {
  let calls = 0;
  const resolve = async () => {
    calls++;
    return [{ address: "93.184.215.14", family: 4 }];
  };
  const local = await checkDestination("localhost", 80, NO_LOOPBACK, resolve);
  assert.equal(local.ok, false);
  assert.equal(local.violation.category, "loopback");
  const internal = await checkDestination("db.internal", 80, NO_PRIVATE, resolve);
  assert.equal(internal.ok, false);
  assert.equal(internal.violation.category, "private");
  assert.equal(calls, 0);
});
