// Ephemeral AES-256-GCM envelope for scoped site carryover over the authenticated daemon link.
// X25519 ECDH per operation, HKDF-SHA256 key derivation, fresh 12-byte IV per seal, AAD binding
// host/profile/site/account/requestId/operation and the non-secret counts. No plaintext ever
// reaches disk, logs or an agent surface; only this ciphertext crosses between daemons.
import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from "node:crypto";
import {
  CARRYOVER_MAX_ENVELOPE_BYTES,
  CarryoverBindingSchema,
  CarryoverEnvelopeSchema,
  type CarryoverBinding,
  type CarryoverEnvelope,
  type CarryoverSummary,
} from "@graft/protocol";
import { CarryoverError } from "./carryover-errors.js";
import {
  SESSION_BUNDLE_VERSION,
  metaForBundle,
  validateSessionBundle,
  type SessionBlobMeta,
  type SessionBundle,
} from "./session-bundle.js";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const PUBLIC_KEY_BYTES = 32;
const KDF_INFO_PREFIX = "graft/site-carryover/v1";
const KEY_ALGORITHM = "aes-256-gcm";

export interface EphemeralKeyPair {
  /** Base64url raw 32-byte X25519 public key. */
  publicKey: string;
  /** Stays in daemon memory only; never serialized or logged. */
  privateKey: KeyObject;
}

export interface SealedCarryover {
  envelope: CarryoverEnvelope;
  summary: CarryoverSummary;
}

function jwkPublicKey(raw: string): KeyObject {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== PUBLIC_KEY_BYTES)
    throw new CarryoverError("CARRYOVER_INVALID_ENVELOPE", "ephemeral public key must be 32 bytes");
  try {
    return createPublicKey({
      key: { kty: "OKP", crv: "X25519", x: bytes.toString("base64url") },
      format: "jwk",
    });
  } catch {
    throw new CarryoverError("CARRYOVER_INVALID_ENVELOPE", "ephemeral public key is invalid");
  }
}

function rawPublicKey(key: KeyObject): string {
  const jwk = key.export({ format: "jwk" }) as { x?: unknown };
  if (typeof jwk.x !== "string" || !jwk.x)
    throw new CarryoverError("CARRYOVER_INVALID_ENVELOPE", "could not export ephemeral public key");
  return jwk.x;
}

/** Validates a raw base64url X25519 public key without keeping any key material. */
export function assertEphemeralPublicKey(raw: string | undefined): void {
  if (!raw)
    throw new CarryoverError("CARRYOVER_INVALID_ENVELOPE", "ephemeral public key is required");
  jwkPublicKey(raw);
}

/** Fresh ephemeral X25519 keypair for one prepare/export operation. */
export function createEphemeralKeyPair(): EphemeralKeyPair {
  const pair = generateKeyPairSync("x25519");
  return { publicKey: rawPublicKey(pair.publicKey), privateKey: pair.privateKey };
}

export function carryoverAad(binding: CarryoverBinding, meta?: SessionBlobMeta): Buffer {
  const parsed = CarryoverBindingSchema.parse(binding);
  const fields: Array<string | number> = [
    "graft/site-carryover/v1",
    parsed.version,
    parsed.operation,
    parsed.host,
    parsed.profile,
    parsed.site,
    parsed.account,
    parsed.requestId,
  ];
  if (meta)
    fields.push(
      meta.originCount,
      meta.cookieCount,
      meta.localStorageEntries,
      meta.sessionStorageEntries,
    );
  return Buffer.from(JSON.stringify(fields), "utf8");
}

function deriveKey(privateKey: KeyObject, peerPublicKey: string, aad: Buffer): Buffer {
  let shared: Buffer;
  try {
    shared = diffieHellman({ privateKey, publicKey: jwkPublicKey(peerPublicKey) });
  } catch {
    throw new CarryoverError("CARRYOVER_DECRYPT_FAILED", "could not agree on the ephemeral key");
  }
  try {
    const derived = hkdfSync(
      "sha256",
      shared,
      Buffer.alloc(0),
      Buffer.concat([Buffer.from(KDF_INFO_PREFIX, "utf8"), aad]),
      KEY_BYTES,
    );
    return Buffer.from(derived);
  } catch {
    throw new CarryoverError("CARRYOVER_DECRYPT_FAILED", "could not derive the envelope key");
  } finally {
    shared.fill(0);
  }
}

function summaryFromMeta(meta: SessionBlobMeta): CarryoverSummary {
  return {
    origins: meta.originCount,
    cookies: meta.cookieCount,
    localStorageEntries: meta.localStorageEntries,
    sessionStorageEntries: meta.sessionStorageEntries,
  };
}

/**
 * Seals one scoped bundle for a prepared destination key. The sender's ephemeral key is fresh
 * per call and included in the envelope; the AAD binds every approval/scope field.
 */
export function sealCarryover(input: {
  bundle: SessionBundle;
  binding: CarryoverBinding;
  peerPublicKey: string;
  createdAt?: number;
}): SealedCarryover {
  const bundle = validateSessionBundle(input.bundle);
  const binding = CarryoverBindingSchema.parse(input.binding);
  const meta = metaForBundle(bundle);
  const aad = carryoverAad(binding, meta);
  const ephemeral = createEphemeralKeyPair();
  const iv = randomBytes(IV_BYTES);
  const key = deriveKey(ephemeral.privateKey, input.peerPublicKey, aad);
  const plaintext = Buffer.from(JSON.stringify(bundle), "utf8");
  try {
    const cipher = createCipheriv(KEY_ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const envelope: CarryoverEnvelope = CarryoverEnvelopeSchema.parse({
      version: 1,
      cipher: KEY_ALGORITHM,
      kdf: "x25519-hkdf-sha256",
      publicKey: ephemeral.publicKey,
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      createdAt: input.createdAt ?? Date.now(),
      meta: {
        origins: meta.originCount,
        cookies: meta.cookieCount,
        localStorageEntries: meta.localStorageEntries,
        sessionStorageEntries: meta.sessionStorageEntries,
      },
    });
    const bytes = Buffer.byteLength(JSON.stringify(envelope), "utf8");
    if (bytes > CARRYOVER_MAX_ENVELOPE_BYTES)
      throw new CarryoverError(
        "CARRYOVER_BOUNDS",
        `encrypted carryover envelope is ${bytes} bytes; the limit is ${CARRYOVER_MAX_ENVELOPE_BYTES}`,
      );
    return { envelope, summary: summaryFromMeta(meta) };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

/**
 * Opens one envelope with the destination's ephemeral private key. Wrong key, changed binding,
 * tampered ciphertext/tag/IV or mismatched counts all fail closed without echoing values.
 */
export function openCarryover(input: {
  envelope: unknown;
  binding: CarryoverBinding;
  privateKey: KeyObject;
}): { bundle: SessionBundle; meta: SessionBlobMeta } {
  const parsed = CarryoverEnvelopeSchema.safeParse(input.envelope);
  if (!parsed.success)
    throw new CarryoverError("CARRYOVER_INVALID_ENVELOPE", "carryover envelope is malformed");
  const envelope = parsed.data;
  const binding = CarryoverBindingSchema.parse(input.binding);
  const iv = Buffer.from(envelope.iv, "base64");
  const authTag = Buffer.from(envelope.authTag, "base64");
  const ciphertext = Buffer.from(envelope.ciphertext, "base64");
  if (iv.length !== IV_BYTES || authTag.length !== TAG_BYTES)
    throw new CarryoverError(
      "CARRYOVER_INVALID_ENVELOPE",
      "carryover envelope IV or tag is invalid",
    );
  if (ciphertext.length > CARRYOVER_MAX_ENVELOPE_BYTES)
    throw new CarryoverError("CARRYOVER_BOUNDS", "carryover envelope exceeds the size limit");
  const meta: SessionBlobMeta = {
    originCount: envelope.meta.origins,
    cookieCount: envelope.meta.cookies,
    localStorageEntries: envelope.meta.localStorageEntries,
    sessionStorageEntries: envelope.meta.sessionStorageEntries,
  };
  const aad = carryoverAad(binding, meta);
  const key = deriveKey(input.privateKey, envelope.publicKey, aad);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv(KEY_ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new CarryoverError(
        "CARRYOVER_DECRYPT_FAILED",
        "could not decrypt the carryover envelope: wrong key, binding or tampered bytes",
      );
    }
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new CarryoverError("CARRYOVER_DECRYPT_FAILED", "decrypted carryover is not valid JSON");
    } finally {
      plaintext.fill(0);
    }
    const bundle = validateSessionBundle(parsedPayload);
    const actual = metaForBundle(bundle);
    if (
      actual.originCount !== meta.originCount ||
      actual.cookieCount !== meta.cookieCount ||
      actual.localStorageEntries !== meta.localStorageEntries ||
      actual.sessionStorageEntries !== meta.sessionStorageEntries
    )
      throw new CarryoverError(
        "CARRYOVER_INVALID_ENVELOPE",
        "carryover envelope counts do not match",
      );
    return { bundle, meta: actual };
  } finally {
    key.fill(0);
  }
}

export const CARRYOVER_BUNDLE_VERSION = SESSION_BUNDLE_VERSION;
