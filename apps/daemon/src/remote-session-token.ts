// Short-lived signed session tokens and opaque request ids for remote-view links. A push
// notification carries only an opaque request id in a path (never a bearer token in a query
// string). The preview page shows redacted details; a same-origin POST exchanges the request id
// for a short-lived signed viewer session token, which is returned in JSON, never in a URL.
// The token helper is standalone so a viewer route can verify tokens without the notifier.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const REMOTE_SESSION_SCOPE = "remote-view";
export const REMOTE_SESSION_DEFAULT_TTL_SECONDS = 600;
export const REMOTE_SESSION_MIN_TTL_SECONDS = 30;
export const REMOTE_SESSION_MAX_TTL_SECONDS = 3600;
export const REMOTE_SESSION_MIN_SECRET = 16;
export const REMOTE_SESSION_KEY_FILE = "remote-session.key";
const MAX_SUBJECT = 200;
const CLOCK_SKEW_SECONDS = 60;
const TOKEN_PART = /^[A-Za-z0-9_-]+$/;
export const REMOTE_REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;

export class RemoteSessionTokenError extends Error {}

export interface RemoteSessionPayload {
  v: 1;
  sub: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface SignRemoteSessionOptions {
  secret: string;
  subject: string;
  ttlSeconds?: number;
  scope?: string;
  now?: Date;
}

export interface VerifyRemoteSessionOptions {
  secret: string;
  scope?: string;
  now?: Date;
}

export interface SignedRemoteSession {
  token: string;
  payload: RemoteSessionPayload;
  expiresAt: string;
}

/** An unguessable, opaque id used in one-tap links; it is not a bearer token by itself. */
export function createRemoteViewRequestId(): string {
  return randomBytes(18).toString("base64url");
}

function secretBytes(secret: string): Buffer {
  const value = secret.trim();
  if (value.length < REMOTE_SESSION_MIN_SECRET)
    throw new RemoteSessionTokenError(
      `remote session secret must be at least ${REMOTE_SESSION_MIN_SECRET} characters.`,
    );
  return Buffer.from(value, "utf8");
}

function clampTtl(value: number | undefined): number {
  if (value === undefined) return REMOTE_SESSION_DEFAULT_TTL_SECONDS;
  if (!Number.isFinite(value)) throw new RemoteSessionTokenError("remote session ttl is invalid.");
  return Math.min(
    REMOTE_SESSION_MAX_TTL_SECONDS,
    Math.max(REMOTE_SESSION_MIN_TTL_SECONDS, Math.floor(value)),
  );
}

function signature(payloadPart: string, key: Buffer): Buffer {
  return createHmac("sha256", key).update(`v1.${payloadPart}`).digest();
}

/** Signs a short-lived token for one subject and scope; the TTL is clamped to 30..3600 s. */
export function signRemoteSessionToken(options: SignRemoteSessionOptions): SignedRemoteSession {
  const key = secretBytes(options.secret);
  const subject = options.subject.trim().slice(0, MAX_SUBJECT);
  if (!subject) throw new RemoteSessionTokenError("remote session subject is required.");
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  const ttl = clampTtl(options.ttlSeconds);
  const payload: RemoteSessionPayload = {
    v: 1,
    sub: subject,
    scope: options.scope ?? REMOTE_SESSION_SCOPE,
    iat: nowSeconds,
    exp: nowSeconds + ttl,
    jti: randomBytes(12).toString("base64url"),
  };
  const payloadPart = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const token = `v1.${payloadPart}.${signature(payloadPart, key).toString("base64url")}`;
  return { token, payload, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

function tokenParts(token: string): { payloadPart: string; signaturePart: string } {
  const [prefix, payloadPart, signaturePart, extra] = token.split(".");
  if (extra !== undefined || prefix !== "v1" || !payloadPart || !signaturePart)
    throw new RemoteSessionTokenError("remote session token is malformed.");
  if (!TOKEN_PART.test(payloadPart) || !TOKEN_PART.test(signaturePart))
    throw new RemoteSessionTokenError("remote session token is malformed.");
  return { payloadPart, signaturePart };
}

function checkSignature(payloadPart: string, signaturePart: string, key: Buffer): void {
  const expected = signature(payloadPart, key);
  const actual = Buffer.from(signaturePart, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    throw new RemoteSessionTokenError("remote session token signature is invalid.");
}

function checkClaims(
  payload: RemoteSessionPayload,
  options: VerifyRemoteSessionOptions,
  nowSeconds: number,
): void {
  if (payload.scope !== (options.scope ?? REMOTE_SESSION_SCOPE))
    throw new RemoteSessionTokenError("remote session token scope is invalid.");
  if (nowSeconds >= payload.exp)
    throw new RemoteSessionTokenError("remote session token has expired.");
  if (payload.iat > nowSeconds + CLOCK_SKEW_SECONDS)
    throw new RemoteSessionTokenError("remote session token was issued in the future.");
}

/** Verifies signature, scope and expiry; throws RemoteSessionTokenError without echoing the token. */
export function verifyRemoteSessionToken(
  token: string,
  options: VerifyRemoteSessionOptions,
): RemoteSessionPayload {
  const key = secretBytes(options.secret);
  const { payloadPart, signaturePart } = tokenParts(token);
  checkSignature(payloadPart, signaturePart, key);
  const payload = parsePayload(payloadPart);
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  checkClaims(payload, options, nowSeconds);
  return payload;
}

/** Signs a viewer-only session token; core tokens are never accepted by viewer routes. */
export function signViewerSessionToken(
  secret: string,
  requestId: string,
  options: { ttlSeconds?: number; now?: Date } = {},
): SignedRemoteSession {
  return signRemoteSessionToken({
    secret,
    subject: requestId,
    ttlSeconds: options.ttlSeconds ?? REMOTE_SESSION_DEFAULT_TTL_SECONDS,
    scope: REMOTE_SESSION_SCOPE,
    ...(options.now ? { now: options.now } : {}),
  });
}

/** Verifies a viewer-only session token; a token for any other scope is refused. */
export function verifyViewerSessionToken(
  token: string,
  secret: string,
  now = new Date(),
): RemoteSessionPayload {
  return verifyRemoteSessionToken(token, { secret, scope: REMOTE_SESSION_SCOPE, now });
}

const PAYLOAD_KEYS = new Set(["v", "sub", "scope", "iat", "exp", "jti"]);

function payloadObject(payloadPart: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payloadPart, "base64url").toString("utf8")) as unknown;
  } catch {
    throw new RemoteSessionTokenError("remote session token payload is unreadable.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new RemoteSessionTokenError("remote session token payload is invalid.");
  return parsed as Record<string, unknown>;
}

function hasPayloadShape(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  if (keys.length !== PAYLOAD_KEYS.size) return false;
  return keys.every((key) => PAYLOAD_KEYS.has(key));
}

function boundedString(value: unknown, max: number): boolean {
  if (typeof value !== "string") return false;
  return value.length > 0 && value.length <= max;
}

function timestamp(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function parsePayload(payloadPart: string): RemoteSessionPayload {
  const value = payloadObject(payloadPart);
  if (!hasPayloadShape(value))
    throw new RemoteSessionTokenError("remote session token payload has an unexpected shape.");
  if (value.v !== 1) throw new RemoteSessionTokenError("remote session token payload is invalid.");
  if (!boundedString(value.sub, MAX_SUBJECT))
    throw new RemoteSessionTokenError("remote session token payload is invalid.");
  if (!boundedString(value.scope, 200))
    throw new RemoteSessionTokenError("remote session token payload is invalid.");
  if (!timestamp(value.iat) || !timestamp(value.exp))
    throw new RemoteSessionTokenError("remote session token payload is invalid.");
  if (!boundedString(value.jti, 200))
    throw new RemoteSessionTokenError("remote session token payload is invalid.");
  return value as unknown as RemoteSessionPayload;
}

/** Normalizes the public base URL of the remote-view page; no credentials, query or fragment. */
export function normalizeRemoteViewBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new RemoteSessionTokenError("remoteViewBaseUrl must be an http(s) URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new RemoteSessionTokenError("remoteViewBaseUrl must be an http(s) URL.");
  if (url.username || url.password)
    throw new RemoteSessionTokenError("remoteViewBaseUrl must not carry a user name or password.");
  if (url.search || url.hash)
    throw new RemoteSessionTokenError("remoteViewBaseUrl must not carry a query or fragment.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** Builds the one-tap `/remote-view/requests/<opaque-id>` link; no query-string bearer token. */
export function remoteViewLink(baseUrl: string, requestId: string): string {
  const base = normalizeRemoteViewBaseUrl(baseUrl);
  if (!REMOTE_REQUEST_ID.test(requestId))
    throw new RemoteSessionTokenError("remote view request id is invalid.");
  return `${base}/remote-view/requests/${encodeURIComponent(requestId)}`;
}

/** Loads the host secret from env or the private key file, creating the file on first use. */
export async function loadRemoteSessionSecret(
  dataDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const fromEnv = env.GRAFT_REMOTE_SESSION_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < REMOTE_SESSION_MIN_SECRET)
      throw new RemoteSessionTokenError(
        `GRAFT_REMOTE_SESSION_SECRET must be at least ${REMOTE_SESSION_MIN_SECRET} characters.`,
      );
    return fromEnv;
  }
  const path = join(dataDirectory, REMOTE_SESSION_KEY_FILE);
  const existing = await readSecretFile(path);
  if (existing) return existing;
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  const generated = randomBytes(32).toString("base64url");
  try {
    await writeFile(path, generated + "\n", { mode: 0o600, flag: "wx" });
    return generated;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const raced = await readSecretFile(path);
    if (raced) return raced;
    throw new RemoteSessionTokenError("remote session key file could not be read.");
  }
}

async function readSecretFile(path: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value = text.trim();
  if (value.length < REMOTE_SESSION_MIN_SECRET)
    throw new RemoteSessionTokenError("remote session key file is too short.");
  return value;
}
