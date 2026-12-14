// Lockout avoidance for vault-CLI sign-ins: a login the site refused on a tab
// is never filled again there. Non-vault providers keep the old behaviour.
import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome ??= {};
const { isVaultProvider, noteVaultLoginRefused, vaultLoginRefused } =
  await import("../dist/native-browser-signin-vault-guard.js");

test("only vault logins are recognised as vault logins", () => {
  assert.equal(isVaultProvider("vault:op"), true);
  assert.equal(isVaultProvider("vault:bw"), true);
  assert.equal(isVaultProvider("vault:pass-cli"), true);
  assert.equal(isVaultProvider("chrome"), false);
  assert.equal(isVaultProvider(undefined), false);
});

test("a refused vault login is not filled twice on the same tab", () => {
  noteVaultLoginRefused(41, "vault:op", "example.com", "alice@example.com");
  assert.equal(vaultLoginRefused(41, "vault:op", "example.com", "alice@example.com"), true);
  assert.equal(vaultLoginRefused(41, "vault:op", "example.com", "Alice@Example.com"), true);
  // A different login, site or tab is a different decision.
  assert.equal(vaultLoginRefused(41, "vault:op", "example.com", "bob@example.com"), false);
  assert.equal(vaultLoginRefused(41, "vault:bw", "example.com", "alice@example.com"), false);
  assert.equal(vaultLoginRefused(42, "vault:op", "example.com", "alice@example.com"), false);
  assert.equal(vaultLoginRefused(41, "vault:op", "other.example.com", "alice@example.com"), false);
});

test("non-vault logins are never guarded, and the refusal expires", () => {
  noteVaultLoginRefused(43, "chrome", "example.com", "alice@example.com");
  noteVaultLoginRefused(43, undefined, "example.com", "alice@example.com");
  assert.equal(vaultLoginRefused(43, "chrome", "example.com", "alice@example.com"), false);
  noteVaultLoginRefused(44, "vault:bw", "example.com", "alice@example.com");
  const later = Date.now() + 16 * 60_000;
  assert.equal(vaultLoginRefused(44, "vault:bw", "example.com", "alice@example.com", later), false);
});
