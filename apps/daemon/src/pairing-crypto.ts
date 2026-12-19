// Cryptographic primitives for zero-config P2P pairing: X25519 ephemeral key agreement,
// HKDF-SHA256 session keys bound to the full handshake transcript, HMAC mutual proofs, and
// AES-256-GCM encrypted ordered frames. Every secret stays in memory or in 0600 files; errors
// never echo a ticket, credential or key.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  PAIRING_MAX_TICKET_CHARS,
  PAIRING_PROTOCOL_VERSION,
  PAIRING_TICKET_PREFIX,
  PairingTicketSchema,
  type PairingTicket,
} from "@graft/protocol";

export interface PairingIdentity {
  /** Base64url raw 32-byte X25519 public key. */
  nodeId: string;
  /** Base64url raw 32-byte X25519 private key (0600 on disk). */
  privateKey: string;
}

const IDENTITY_FILE = "pairing-identity.json";
const KEY_BYTES = 32;

// Raw 32-byte X25519 keys wrapped in the fixed RFC 8410 PKCS#8 / SPKI prefixes Node expects.
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

function privateKeyObject(raw: Buffer) {
  return createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, raw]),
    format: "der",
    type: "pkcs8",
  });
}

function publicKeyObject(raw: Buffer) {
  return createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, raw]),
    format: "der",
    type: "spki",
  });
}

function rawPublicOf(privateKey: KeyObject): Buffer {
  const der = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
  return der.subarray(der.length - KEY_BYTES);
}

function rawPrivateOf(privateKey: KeyObject): Buffer {
  const der = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  return der.subarray(der.length - KEY_BYTES);
}

function rawKeyPair(privateKeyRaw?: Buffer): { privateKey: Buffer; publicKey: Buffer } {
  if (privateKeyRaw) {
    const key = privateKeyObject(privateKeyRaw);
    return { privateKey: Buffer.from(privateKeyRaw), publicKey: rawPublicOf(key) };
  }
  const pair = generateKeyPairSync("x25519");
  return { privateKey: rawPrivateOf(pair.privateKey), publicKey: rawPublicOf(pair.privateKey) };
}

export function generateIdentity(): PairingIdentity {
  const pair = rawKeyPair();
  return {
    nodeId: pair.publicKey.toString("base64url"),
    privateKey: pair.privateKey.toString("base64url"),
  };
}

export function publicKeyOf(privateKeyB64: string): string {
  const raw = decodeKey(privateKeyB64, "identity private key");
  return rawPublicOf(privateKeyObject(raw)).toString("base64url");
}

function decodeKey(value: string, label: string): Buffer {
  let raw: Buffer;
  try {
    raw = Buffer.from(value, "base64url");
  } catch {
    throw new Error(`PAIRING_CRYPTO_INVALID: ${label} is not base64url`);
  }
  if (raw.length !== KEY_BYTES)
    throw new Error(`PAIRING_CRYPTO_INVALID: ${label} must be ${KEY_BYTES} bytes`);
  return raw;
}

function assertPrivateFile(info: {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  mode: number;
}): void {
  if (info.isSymbolicLink() || !info.isFile())
    throw new Error("PAIRING_IDENTITY_INVALID: identity file must be a regular file");
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    throw new Error("PAIRING_IDENTITY_INVALID: identity file must be mode 600");
}

export async function loadOrCreatePairingIdentity(directory: string): Promise<PairingIdentity> {
  const path = join(directory, IDENTITY_FILE);
  try {
    const info = await lstat(path);
    assertPrivateFile(info);
    const parsed = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    const nodeId = typeof parsed.nodeId === "string" ? parsed.nodeId : "";
    const privateKey = typeof parsed.privateKey === "string" ? parsed.privateKey : "";
    if (!nodeId || !privateKey || publicKeyOf(privateKey) !== nodeId)
      throw new Error("PAIRING_IDENTITY_INVALID: stored identity does not match its key");
    return { nodeId, privateKey };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const identity = generateIdentity();
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, JSON.stringify(identity, null, 2) + "\n", { mode: 0o600 });
  if (process.platform !== "win32") await chmod(temp, 0o600);
  await rename(temp, path);
  if (process.platform !== "win32") await chmod(path, 0o600);
  return identity;
}

export function isValidPublicKey(value: string): boolean {
  if (typeof value !== "string" || value.length > 128) return false;
  try {
    return Buffer.from(value, "base64url").length === KEY_BYTES;
  } catch {
    return false;
  }
}

export function generateEphemeral(): { privateKey: Buffer; publicKey: string } {
  const pair = rawKeyPair();
  return { privateKey: pair.privateKey, publicKey: pair.publicKey.toString("base64url") };
}

export function sharedSecret(privateKey: Buffer, peerPublicKey: string): Buffer {
  const peer = decodeKey(peerPublicKey, "ephemeral public key");
  try {
    return diffieHellman({
      privateKey: privateKeyObject(privateKey),
      publicKey: publicKeyObject(peer),
    });
  } catch {
    throw new Error("PAIRING_CRYPTO_INVALID: peer public key was rejected");
  }
}

export function handshakeTranscript(input: {
  kind: "pair" | "resume";
  ticketId?: string;
  deviceId?: string;
  serverNodeId: string;
  clientNodeId: string;
  serverEphemeralPub: string;
  clientEphemeralPub: string;
  clientNonce: string;
  serverNonce: string;
}): string {
  return [
    `graft-pair-handshake-v${PAIRING_PROTOCOL_VERSION}`,
    input.kind,
    input.ticketId ?? "",
    input.deviceId ?? "",
    input.serverNodeId,
    input.clientNodeId,
    input.serverEphemeralPub,
    input.clientEphemeralPub,
    input.clientNonce,
    input.serverNonce,
  ].join("|");
}

export function deriveHandshakeKey(shared: Buffer, secret: string, transcript: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      shared,
      Buffer.from(secret, "utf8"),
      Buffer.from(transcript, "utf8"),
      KEY_BYTES,
    ),
  );
}

function hmacProof(key: Buffer, role: "server" | "client", transcript: string): string {
  return createHmac("sha256", key).update(`${role}\0${transcript}`).digest("base64url");
}

export function makeProof(key: Buffer, role: "server" | "client", transcript: string): string {
  return hmacProof(key, role, transcript);
}

export function verifyProof(
  key: Buffer,
  role: "server" | "client",
  transcript: string,
  proof: string,
): boolean {
  const expected = Buffer.from(hmacProof(key, role, transcript), "utf8");
  const actual = Buffer.from(String(proof ?? ""), "utf8");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Encodes a ticket as one private `graft-pair:` code. Never log or echo the returned string. */
export function encodePairingTicket(ticket: PairingTicket): string {
  const parsed = PairingTicketSchema.parse(ticket);
  const body = Buffer.from(JSON.stringify(parsed), "utf8").toString("base64url");
  const encoded = `${PAIRING_TICKET_PREFIX}${body}`;
  if (encoded.length > PAIRING_MAX_TICKET_CHARS)
    throw new Error("PAIRING_TICKET_INVALID: ticket is too long");
  return encoded;
}

export function decodePairingTicket(raw: string): PairingTicket {
  const value = String(raw ?? "").trim();
  if (!value.startsWith(PAIRING_TICKET_PREFIX))
    throw new Error(
      `PAIRING_TICKET_INVALID: expected a complete ${PAIRING_TICKET_PREFIX}... code from graft remote pair`,
    );
  if (value.length > PAIRING_MAX_TICKET_CHARS)
    throw new Error("PAIRING_TICKET_INVALID: ticket is too long");
  const body = value.slice(PAIRING_TICKET_PREFIX.length);
  if (!body || !/^[A-Za-z0-9_-]+$/.test(body))
    throw new Error("PAIRING_TICKET_INVALID: ticket is incomplete or damaged; create a new one");
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new Error("PAIRING_TICKET_INVALID: ticket is incomplete or damaged; create a new one");
  }
  const parsed = PairingTicketSchema.safeParse(decoded);
  if (!parsed.success)
    throw new Error("PAIRING_TICKET_INVALID: ticket is incomplete or damaged; create a new one");
  return parsed.data;
}

export function hashSecret(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function newId(bytes = 12): string {
  return randomBytes(bytes).toString("base64url");
}

const FRAME_SALT_BYTES = 4;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/** Ordered AES-256-GCM frame cipher for one direction; rejects replay, gaps and tampering. */
export class PairCipher {
  private readonly key: Buffer;
  private readonly salt: Buffer;
  private readonly sendDir: number;
  private readonly recvDir: number;
  private sendCounter = 0;
  private recvCounter = 0;

  constructor(sessionKey: Buffer, salt: Buffer, role: "server" | "client") {
    if (sessionKey.length !== KEY_BYTES) throw new Error("PAIRING_CRYPTO_INVALID: key length");
    if (salt.length !== FRAME_SALT_BYTES) throw new Error("PAIRING_CRYPTO_INVALID: salt length");
    this.key = Buffer.from(
      hkdfSync("sha256", sessionKey, salt, Buffer.from("graft-pair-frames-v1"), KEY_BYTES),
    );
    this.salt = Buffer.from(salt);
    this.sendDir = role === "server" ? 0 : 1;
    this.recvDir = role === "server" ? 1 : 0;
  }

  static derive(handshakeKey: Buffer, transcript: string, role: "server" | "client"): PairCipher {
    const salt = Buffer.from(
      hkdfSync(
        "sha256",
        handshakeKey,
        Buffer.from(transcript, "utf8"),
        Buffer.from("graft-pair-frame-salt-v1"),
        FRAME_SALT_BYTES,
      ),
    );
    return new PairCipher(handshakeKey, salt, role);
  }

  private nonce(dir: number, counter: number): Buffer {
    const iv = Buffer.alloc(NONCE_BYTES);
    this.salt.copy(iv, 0);
    iv.writeUInt8(dir, 4);
    iv.writeUIntBE(counter, 5, 6);
    return iv;
  }

  private aad(dir: number, counter: number): Buffer {
    return Buffer.from(`graft-pair-frame-v${PAIRING_PROTOCOL_VERSION}|${dir}|${counter}`, "utf8");
  }

  seal(message: unknown): string {
    const plaintext = Buffer.from(JSON.stringify(message), "utf8");
    if (plaintext.length > MAX_FRAME_BYTES)
      throw new Error("PAIRING_FRAME_TOO_LARGE: frame exceeds the limit");
    const counter = this.sendCounter;
    const iv = this.nonce(this.sendDir, counter);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(this.aad(this.sendDir, counter));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    this.sendCounter += 1;
    return JSON.stringify({ v: 1, d: Buffer.concat([ciphertext, tag]).toString("base64url") });
  }

  open(raw: string): unknown {
    if (typeof raw !== "string" || raw.length > MAX_FRAME_BYTES * 2)
      throw new Error("PAIRING_FRAME_INVALID: frame is malformed");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      throw new Error("PAIRING_FRAME_INVALID: frame is not JSON");
    }
    const record = parsed as { v?: unknown; d?: unknown } | null;
    if (!record || record.v !== 1 || typeof record.d !== "string")
      throw new Error("PAIRING_FRAME_INVALID: frame envelope is malformed");
    const data = Buffer.from(record.d, "base64url");
    if (data.length < TAG_BYTES) throw new Error("PAIRING_FRAME_INVALID: frame is truncated");
    const ciphertext = data.subarray(0, data.length - TAG_BYTES);
    const tag = data.subarray(data.length - TAG_BYTES);
    const counter = this.recvCounter;
    const iv = this.nonce(this.recvDir, counter);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAAD(this.aad(this.recvDir, counter));
    decipher.setAuthTag(tag);
    let plaintext: Buffer;
    try {
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw new Error("PAIRING_FRAME_INVALID: frame authentication failed");
    }
    this.recvCounter += 1;
    try {
      return JSON.parse(plaintext.toString("utf8")) as unknown;
    } catch {
      throw new Error("PAIRING_FRAME_INVALID: frame payload is not JSON");
    }
  }
}
