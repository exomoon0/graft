// Encrypted Chrome session bundles: AES-256-GCM with a scrypt-derived key, fresh salt and IV
// per encryption, authenticated decryption that fails closed, and 0600 files written atomically.
// Plaintext cookies/storage never touch disk, logs, or summaries; inspection reads counts only.

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { atomicWriteTextSync, sha256Hex } from "./private-file.js";
import {
  SESSION_BUNDLE_VERSION,
  SESSION_CIPHER,
  SESSION_KDF,
  SessionSyncError,
  isPlainObject,
  metaForBundle,
  validateSessionBundle,
  type SessionBundle,
  type SessionBlobMeta,
} from "./session-bundle.js";

export {
  SESSION_BUNDLE_VERSION,
  SESSION_CIPHER,
  SESSION_KDF,
  SessionSyncError,
  cookieAppliesToOrigins,
  normalizeSessionOrigin,
  summarizeSessionBundle,
  validateSessionBundle,
  type OriginSession,
  type SessionBlobMeta,
  type SessionBundle,
  type SessionCookie,
  type SessionSyncErrorCode,
} from "./session-bundle.js";
export {
  exportSessionViaCdp,
  importSessionViaCdp,
  preflightSessionImport,
  type CdpSend,
  type ExportSessionOptions,
  type ExportSessionResult,
  type ImportSessionOptions,
  type ImportSessionSummary,
  type SessionImportPreflight,
} from "./session-sync-cdp.js";

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
  keyLen: number;
}

export interface EncryptedSessionBlob {
  version: typeof SESSION_BUNDLE_VERSION;
  cipher: typeof SESSION_CIPHER;
  kdf: typeof SESSION_KDF;
  kdfParams: ScryptParams;
  /** Base64, 16 random bytes. */
  salt: string;
  /** Base64, 12 random bytes. */
  iv: string;
  /** Base64, 16-byte GCM tag. */
  authTag: string;
  /** Base64 ciphertext. Never plaintext. */
  ciphertext: string;
  createdAt: number;
  /** Non-secret counts, safe to read without the key. */
  meta: SessionBlobMeta;
}

export interface SessionHeaderInfo {
  path: string;
  bytes: number;
  version: number;
  cipher: string;
  kdf: string;
  kdfParams: ScryptParams;
  createdAt: number;
  originCount: number;
  cookieCount: number;
  localStorageEntries: number;
  sessionStorageEntries: number;
  /** Short digest of the ciphertext, for matching two copies. */
  fingerprint: string;
}

export interface WrittenSessionFile {
  path: string;
  bytes: number;
  fingerprint: string;
  meta: SessionBlobMeta;
}

export interface EncryptOptions {
  scrypt?: Partial<ScryptParams>;
  now?: () => number;
}

const DEFAULT_SCRYPT: ScryptParams = { N: 16_384, r: 8, p: 1, keyLen: 32 };
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SCRYPT_MAXMEM = 256 * 1024 * 1024;
/** Bounds for KDF parameters read from an untrusted blob. */
const SCRYPT_MIN_N = 1_024;
const SCRYPT_MAX_N = 1_048_576;
const SCRYPT_MAX_R = 32;
const SCRYPT_MAX_P = 16;

/** Reject untrusted scrypt parameters before any key derivation runs. */
function assertSafeScrypt(params: ScryptParams): void {
  const memory = 128 * params.N * params.r + 128 * params.r * params.p + 1024;
  if (
    params.N < SCRYPT_MIN_N ||
    params.N > SCRYPT_MAX_N ||
    params.r < 1 ||
    params.r > SCRYPT_MAX_R ||
    params.p < 1 ||
    params.p > SCRYPT_MAX_P ||
    memory > SCRYPT_MAXMEM
  ) {
    throw new SessionSyncError(
      "DECRYPT_FAILED",
      "Session blob scrypt parameters are outside the safe range",
    );
  }
}
const AAD_LABEL = "graft/session-bundle";

function scryptParams(overrides?: Partial<ScryptParams>): ScryptParams {
  const params: ScryptParams = { ...DEFAULT_SCRYPT, ...overrides };
  if (
    !Number.isInteger(params.N) ||
    !Number.isInteger(params.r) ||
    !Number.isInteger(params.p) ||
    !Number.isInteger(params.keyLen)
  ) {
    throw new SessionSyncError("INVALID_BLOB", "scrypt parameters must be integers");
  }
  if (params.N < 2 || (params.N & (params.N - 1)) !== 0) {
    throw new SessionSyncError("INVALID_BLOB", "scrypt N must be a power of two");
  }
  if (params.r < 1 || params.p < 1 || params.keyLen < 16 || params.keyLen > 64) {
    throw new SessionSyncError("INVALID_BLOB", "scrypt parameters are out of range");
  }
  return params;
}

function aadFor(params: ScryptParams): Buffer {
  return Buffer.from(
    `${AAD_LABEL}:${SESSION_BUNDLE_VERSION}:${SESSION_CIPHER}:${params.N}:${params.r}:${params.p}:${params.keyLen}`,
    "utf8",
  );
}

function deriveKey(material: string | Buffer, salt: Buffer, params: ScryptParams): Buffer {
  const secret = typeof material === "string" ? Buffer.from(material, "utf8") : material;
  if (secret.length === 0) {
    throw new SessionSyncError("INVALID_BLOB", "Session key material must not be empty");
  }
  try {
    return scryptSync(secret, salt, params.keyLen, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: SCRYPT_MAXMEM,
    });
  } catch {
    throw new SessionSyncError("DECRYPT_FAILED", "Could not derive the session key");
  }
}

/**
 * Encrypt a session bundle with AES-256-GCM. The key is derived with scrypt
 * from a passphrase (or raw key bytes) and a fresh 16-byte random salt.
 */
export function encryptSessionBundle(
  bundleInput: SessionBundle,
  keyOrPassphrase: string | Buffer,
  options: EncryptOptions = {},
): EncryptedSessionBlob {
  const bundle = validateSessionBundle(bundleInput);
  const params = scryptParams(options.scrypt);
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const key = deriveKey(keyOrPassphrase, salt, params);
  try {
    const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: TAG_BYTES });
    cipher.setAAD(aadFor(params));
    const plaintext = Buffer.from(JSON.stringify(bundle), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      version: SESSION_BUNDLE_VERSION,
      cipher: SESSION_CIPHER,
      kdf: SESSION_KDF,
      kdfParams: params,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      createdAt: options.now ? options.now() : Date.now(),
      meta: metaForBundle(bundle),
    };
  } finally {
    key.fill(0);
  }
}

/** Serialise an encrypted blob for disk or transport. */
export function encodeSessionBlob(blob: EncryptedSessionBlob): string {
  return `${JSON.stringify(blob, null, 2)}\n`;
}

function blobMeta(raw: unknown): SessionBlobMeta {
  const meta = isPlainObject(raw) ? raw : ({} as Record<string, unknown>);
  return {
    originCount: Number(meta.originCount ?? 0),
    cookieCount: Number(meta.cookieCount ?? 0),
    localStorageEntries: Number(meta.localStorageEntries ?? 0),
    sessionStorageEntries: Number(meta.sessionStorageEntries ?? 0),
  };
}

function blobField(input: Record<string, unknown>, field: string): string {
  const value = input[field];
  if (typeof value !== "string") {
    throw new SessionSyncError("INVALID_BLOB", `Encrypted session blob is missing ${field}`);
  }
  return value;
}

function assertBlobLengths(salt: Buffer, iv: Buffer, authTag: Buffer): void {
  if (salt.length !== SALT_BYTES) {
    throw new SessionSyncError("INVALID_BLOB", "Encrypted session salt must be 16 bytes");
  }
  if (iv.length !== IV_BYTES) {
    throw new SessionSyncError("INVALID_BLOB", "Encrypted session IV must be 12 bytes");
  }
  if (authTag.length !== TAG_BYTES) {
    throw new SessionSyncError("INVALID_BLOB", "Encrypted session auth tag must be 16 bytes");
  }
}

function asBlob(input: EncryptedSessionBlob | string | Buffer | Uint8Array): EncryptedSessionBlob {
  if (typeof input === "string" || input instanceof Uint8Array) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(typeof input === "string" ? input : Buffer.from(input).toString("utf8"));
    } catch {
      throw new SessionSyncError("INVALID_BLOB", "Encrypted session blob is not valid JSON");
    }
    return asBlob(parsed as EncryptedSessionBlob);
  }
  if (!isPlainObject(input)) {
    throw new SessionSyncError("INVALID_BLOB", "Encrypted session blob must be an object");
  }
  if (input.version !== SESSION_BUNDLE_VERSION) {
    throw new SessionSyncError(
      "UNSUPPORTED_VERSION",
      `Unsupported encrypted bundle version: ${String(input.version)}`,
    );
  }
  if (input.cipher !== SESSION_CIPHER || input.kdf !== SESSION_KDF) {
    throw new SessionSyncError("INVALID_BLOB", "Unsupported cipher or KDF in session blob");
  }
  if (!isPlainObject(input.kdfParams)) {
    throw new SessionSyncError("INVALID_BLOB", "Encrypted session blob has no KDF parameters");
  }
  const salt = blobField(input, "salt");
  const iv = blobField(input, "iv");
  const authTag = blobField(input, "authTag");
  const ciphertext = blobField(input, "ciphertext");
  const params = scryptParams(input.kdfParams as Partial<ScryptParams>);
  assertSafeScrypt(params);
  assertBlobLengths(
    Buffer.from(salt, "base64"),
    Buffer.from(iv, "base64"),
    Buffer.from(authTag, "base64"),
  );
  return {
    version: SESSION_BUNDLE_VERSION,
    cipher: SESSION_CIPHER,
    kdf: SESSION_KDF,
    kdfParams: params,
    salt,
    iv,
    authTag,
    ciphertext,
    createdAt: typeof input.createdAt === "number" ? input.createdAt : 0,
    meta: blobMeta(input.meta),
  };
}

export interface SessionBlobFormat {
  version: number;
  cipher: string;
  kdf: string;
  createdAt: number;
  meta: SessionBlobMeta;
}

/**
 * Validate an encrypted blob's format without decrypting it. A mismatched version, cipher or
 * KDF fails clearly before any import or credential handling; no secret values are returned.
 */
export function inspectSessionBlobFormat(
  blobInput: EncryptedSessionBlob | string | Buffer | Uint8Array,
): SessionBlobFormat {
  const blob = asBlob(blobInput);
  return {
    version: blob.version,
    cipher: blob.cipher,
    kdf: blob.kdf,
    createdAt: blob.createdAt,
    meta: blob.meta,
  };
}

/**
 * Decrypt and validate a session bundle. Fails closed: a wrong passphrase, a
 * flipped ciphertext byte, or a changed auth tag all raise `DECRYPT_FAILED`.
 */
export function decryptSessionBundle(
  blobInput: EncryptedSessionBlob | string | Buffer | Uint8Array,
  keyOrPassphrase: string | Buffer,
): SessionBundle {
  const blob = asBlob(blobInput);
  const salt = Buffer.from(blob.salt, "base64");
  const iv = Buffer.from(blob.iv, "base64");
  const authTag = Buffer.from(blob.authTag, "base64");
  const key = deriveKey(keyOrPassphrase, salt, blob.kdfParams);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aadFor(blob.kdfParams));
    decipher.setAuthTag(authTag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([
        decipher.update(Buffer.from(blob.ciphertext, "base64")),
        decipher.final(),
      ]);
    } catch {
      throw new SessionSyncError(
        "DECRYPT_FAILED",
        "Could not decrypt the session bundle: wrong key or tampered bytes",
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(plaintext.toString("utf8"));
    } catch {
      throw new SessionSyncError("DECRYPT_FAILED", "Decrypted session payload is not valid JSON");
    } finally {
      plaintext.fill(0);
    }
    return validateSessionBundle(parsed);
  } finally {
    key.fill(0);
  }
}

/**
 * Encrypt and write a bundle atomically with `0600` on the file and `0700` on
 * the directory. Plaintext never touches disk.
 */
export function writeEncryptedSession(
  path: string,
  bundle: SessionBundle,
  keyOrPassphrase: string | Buffer,
  options: EncryptOptions = {},
): WrittenSessionFile {
  const blob = encryptSessionBundle(bundle, keyOrPassphrase, options);
  const text = encodeSessionBlob(blob);
  const target = resolve(path);
  atomicWriteTextSync(target, text, 0o600);
  return {
    path: target,
    bytes: Buffer.byteLength(text, "utf8"),
    fingerprint: sha256Hex(Buffer.from(blob.ciphertext, "base64")).slice(0, 16),
    meta: blob.meta,
  };
}

/** Read and decrypt a session bundle from disk. */
export function readEncryptedSession(
  path: string,
  keyOrPassphrase: string | Buffer,
): SessionBundle {
  const target = resolve(path);
  const text = readFileSync(target, "utf8");
  return decryptSessionBundle(text, keyOrPassphrase);
}

/**
 * Read only the non-secret header of an encrypted session file: counts, KDF
 * parameters, and a short fingerprint. No decryption and no secret values.
 */
export function inspectSessionHeader(path: string): SessionHeaderInfo {
  const target = resolve(path);
  const text = readFileSync(target, "utf8");
  const blob = asBlob(text);
  const bytes = statSync(target).size;
  return {
    path: target,
    bytes,
    version: blob.version,
    cipher: blob.cipher,
    kdf: blob.kdf,
    kdfParams: blob.kdfParams,
    createdAt: blob.createdAt,
    originCount: blob.meta.originCount,
    cookieCount: blob.meta.cookieCount,
    localStorageEntries: blob.meta.localStorageEntries,
    sessionStorageEntries: blob.meta.sessionStorageEntries,
    fingerprint: sha256Hex(Buffer.from(blob.ciphertext, "base64")).slice(0, 16),
  };
}
