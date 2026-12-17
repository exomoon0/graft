import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

// Small crypto helpers for MCP OAuth 2.0: opaque token minting, hashing and PKCE S256 verification.
// Only hashes are persisted; raw tokens, codes and client secrets exist only in responses/requests.

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Constant-time compare of two arbitrary strings via fixed-length hashes. */
export function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(sha256Hex(left), "hex");
  const b = Buffer.from(sha256Hex(right), "hex");
  return timingSafeEqual(a, b);
}

export function randomToken(prefix: string, bytes = 32): string {
  return prefix + randomBytes(bytes).toString("base64url");
}

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

export function isValidPkceChallenge(challenge: string): boolean {
  return PKCE_CHALLENGE.test(challenge);
}

export function isValidPkceVerifier(verifier: string): boolean {
  return PKCE_VERIFIER.test(verifier);
}

/** RFC 7636 S256: BASE64URL(SHA256(ASCII(code_verifier))) must equal code_challenge. */
export function verifyPkceS256(verifier: string, challenge: string): boolean {
  if (!isValidPkceVerifier(verifier) || !isValidPkceChallenge(challenge)) return false;
  const computed = createHash("sha256").update(verifier, "ascii").digest("base64url");
  return constantTimeEqual(computed, challenge);
}
