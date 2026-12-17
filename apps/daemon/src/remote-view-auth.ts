// Remote-view authentication primitives: timing-safe scoped bearer tokens, short-lived signed
// session tokens (HMAC-SHA256), and redaction for any diagnostic line. Tokens are compared as
// bytes and never included in errors, responses other than the session exchange, or logs.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { RemoteViewBearerToken, RemoteViewScope } from "./remote-view-config.js";

export interface RemoteViewPrincipal {
  readonly kind: "bearer" | "session";
  readonly scopes: ReadonlySet<RemoteViewScope>;
  readonly tabs?: readonly number[];
  readonly profiles?: readonly string[];
  readonly subject: string;
  readonly tokenId: string;
  readonly sessionId?: string;
  readonly expiresAt?: number;
}

export interface RemoteViewSessionPayload {
  readonly sid: string;
  readonly sub: string;
  readonly scopes: readonly RemoteViewScope[];
  readonly tabs?: readonly number[];
  readonly profiles?: readonly string[];
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
}

const MAX_TOKEN_LENGTH = 4096;
const MAX_SESSION_LIFETIME_MS = 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 60_000;

function safeEqual(given: string, expected: string): boolean {
  const left = Buffer.from(given, "utf8");
  const right = Buffer.from(expected, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 12);
}

export function parseBearerHeader(header: string | string[] | undefined): string {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return "";
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match?.[1] ?? "";
}

export function hasRemoteViewScope(
  principal: Pick<RemoteViewPrincipal, "scopes">,
  scope: RemoteViewScope,
): boolean {
  return principal.scopes.has(scope);
}

interface BearerEntry {
  readonly token: string;
  readonly scopes: ReadonlySet<RemoteViewScope>;
  readonly tabs?: readonly number[];
  readonly profiles?: readonly string[];
  readonly label: string;
  revoked: boolean;
}

export class RemoteViewBearerAuth {
  private readonly entries: BearerEntry[];

  constructor(tokens: readonly RemoteViewBearerToken[]) {
    if (!tokens.length) throw new Error("REMOTE_VIEW_CONFIG_INVALID: no bearer token configured");
    this.entries = tokens.map((entry) => {
      if (!entry.token || entry.token.length > MAX_TOKEN_LENGTH)
        throw new Error("REMOTE_VIEW_CONFIG_INVALID: bearer token is empty or too long");
      if (!entry.scopes.length)
        throw new Error("REMOTE_VIEW_CONFIG_INVALID: bearer token needs a scope");
      return {
        token: entry.token,
        scopes: new Set(entry.scopes),
        ...(entry.tabs ? { tabs: [...entry.tabs] } : {}),
        ...(entry.profiles ? { profiles: [...entry.profiles] } : {}),
        label: entry.label ?? tokenFingerprint(entry.token),
        revoked: false,
      };
    });
  }

  authenticate(token: string | undefined): RemoteViewPrincipal | undefined {
    if (!token || token.length > MAX_TOKEN_LENGTH) return undefined;
    let matched: BearerEntry | undefined;
    // Compare every entry so timing does not reveal which token (if any) matched.
    for (const entry of this.entries) {
      if (safeEqual(token, entry.token) && !entry.revoked) matched = entry;
    }
    if (!matched) return undefined;
    return {
      kind: "bearer",
      scopes: new Set(matched.scopes),
      ...(matched.tabs ? { tabs: matched.tabs } : {}),
      ...(matched.profiles ? { profiles: matched.profiles } : {}),
      subject: matched.label,
      tokenId: tokenFingerprint(matched.token),
    };
  }

  revoke(token: string): boolean {
    let revoked = false;
    for (const entry of this.entries) {
      if (safeEqual(token, entry.token)) {
        entry.revoked = true;
        revoked = true;
      }
    }
    return revoked;
  }

  get secretValues(): string[] {
    return this.entries.map((entry) => entry.token);
  }
}

const b64url = (input: Buffer | string): string => Buffer.from(input).toString("base64url");

export interface RemoteViewTicket {
  readonly ticket: string;
  readonly sessionId: string;
  /** Signed session token handed to the cookie only after the exchange POST succeeds. */
  readonly token: string;
  readonly expiresAt: number;
}

/**
 * Short-lived single-use exchange tickets. A ticket is spent by deleting it in the same
 * synchronous step that checks it, so a replay or a second phone always loses.
 */
export class RemoteViewTicketStore {
  private readonly tickets = new Map<string, RemoteViewTicket>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  issue(sessionId: string, token: string, ttlMs: number): RemoteViewTicket {
    const ticket: RemoteViewTicket = {
      ticket: randomBytes(32).toString("base64url"),
      sessionId,
      token,
      expiresAt: this.now() + Math.max(1, ttlMs),
    };
    this.tickets.set(ticket.ticket, ticket);
    return ticket;
  }

  /** Non-spending validity check; the preview GET must never consume a ticket. */
  peek(ticket: string): RemoteViewTicket | undefined {
    if (!ticket || ticket.length > MAX_TOKEN_LENGTH) return undefined;
    const record = this.tickets.get(ticket);
    if (!record) return undefined;
    if (this.now() >= record.expiresAt) {
      this.tickets.delete(ticket);
      return undefined;
    }
    return record;
  }

  consume(ticket: string): RemoteViewTicket | undefined {
    if (!ticket || ticket.length > MAX_TOKEN_LENGTH) return undefined;
    const record = this.tickets.get(ticket);
    if (!record) return undefined;
    this.tickets.delete(ticket);
    return this.now() >= record.expiresAt ? undefined : record;
  }

  revokeSession(sessionId: string): void {
    for (const [ticket, record] of this.tickets)
      if (record.sessionId === sessionId) this.tickets.delete(ticket);
  }

  sweep(): void {
    for (const [ticket, record] of this.tickets)
      if (this.now() >= record.expiresAt) this.tickets.delete(ticket);
  }

  get size(): number {
    return this.tickets.size;
  }
}

function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseScopes(value: unknown): RemoteViewScope[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 2) return undefined;
  const scopes: RemoteViewScope[] = [];
  for (const item of value) {
    if (item !== "view" && item !== "control") return undefined;
    if (!scopes.includes(item)) scopes.push(item);
  }
  return scopes;
}

function parseTabs(value: unknown): number[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256) return null;
  if (!value.every((item) => isSafeInt(item) && item <= 2_147_483_647)) return null;
  return [...new Set(value)];
}

function parseProfiles(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 64) return null;
  if (!value.every((item) => boundedString(item, 100))) return null;
  return [...new Set(value as string[])];
}

function parsePayloadIdentity(
  record: Record<string, unknown>,
): Omit<RemoteViewSessionPayload, "iat" | "exp"> | undefined {
  const sid = boundedString(record.sid, 200);
  if (!sid) return undefined;
  const sub = boundedString(record.sub, 200);
  if (!sub) return undefined;
  const jti = boundedString(record.jti, 200);
  if (!jti) return undefined;
  const scopes = parseScopes(record.scopes);
  if (!scopes) return undefined;
  const tabs = parseTabs(record.tabs);
  if (tabs === null) return undefined;
  const profiles = parseProfiles(record.profiles);
  if (profiles === null) return undefined;
  return {
    sid,
    sub,
    jti,
    scopes,
    ...(tabs ? { tabs } : {}),
    ...(profiles ? { profiles } : {}),
  };
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || !value || value.length > max) return undefined;
  return value;
}

function validTimeWindow(record: Record<string, unknown>, now: number): boolean {
  const iat = record.iat;
  const exp = record.exp;
  if (!isSafeInt(iat) || !isSafeInt(exp)) return false;
  if (exp <= now || iat > now + CLOCK_SKEW_MS) return false;
  return exp - iat <= MAX_SESSION_LIFETIME_MS;
}

function parseSignedToken(token: string): { body: string; signature: string } | undefined {
  if (!token || token.length > MAX_TOKEN_LENGTH) return undefined;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "rv1") return undefined;
  const body = parts[1];
  const signature = parts[2];
  if (!body || !signature) return undefined;
  return { body, signature };
}

function decodeTokenRecord(body: string): Record<string, unknown> | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as unknown;
  } catch {
    return undefined;
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) return undefined;
  return decoded as Record<string, unknown>;
}

export class RemoteViewSessionTokens {
  constructor(
    private readonly secret: Buffer,
    private readonly now: () => number = () => Date.now(),
  ) {
    if (!secret.length) throw new Error("REMOTE_VIEW_CONFIG_INVALID: signing key is empty");
  }

  issue(input: {
    sessionId: string;
    subject: string;
    scopes: readonly RemoteViewScope[];
    tabs?: readonly number[];
    profiles?: readonly string[];
    ttlMs: number;
  }): { token: string; payload: RemoteViewSessionPayload } {
    const iat = this.now();
    const exp = iat + Math.max(1, Math.min(input.ttlMs, MAX_SESSION_LIFETIME_MS));
    const payload: RemoteViewSessionPayload = {
      sid: input.sessionId,
      sub: input.subject,
      scopes: [...input.scopes],
      ...(input.tabs ? { tabs: [...input.tabs] } : {}),
      ...(input.profiles ? { profiles: [...input.profiles] } : {}),
      iat,
      exp,
      jti: createHash("sha256")
        .update(`${input.sessionId}:${iat}:${Math.random()}:${this.now()}`)
        .digest("base64url")
        .slice(0, 24),
    };
    const body = b64url(JSON.stringify(payload));
    const signed = `rv1.${body}`;
    const signature = createHmac("sha256", this.secret).update(signed).digest("base64url");
    return { token: `${signed}.${signature}`, payload };
  }

  verify(token: string, now = this.now()): RemoteViewSessionPayload | undefined {
    const parts = parseSignedToken(token);
    if (!parts) return undefined;
    const expected = createHmac("sha256", this.secret)
      .update(`rv1.${parts.body}`)
      .digest("base64url");
    if (!safeEqual(parts.signature, expected)) return undefined;
    const record = decodeTokenRecord(parts.body);
    if (!record) return undefined;
    const identity = parsePayloadIdentity(record);
    if (!identity || !validTimeWindow(record, now)) return undefined;
    return { ...identity, iat: record.iat as number, exp: record.exp as number };
  }
}

/**
 * Redacts bearer/session tokens and token-bearing query values from any diagnostic line. Extra
 * secret values are replaced literally (longest first) before the pattern passes.
 */
export function redactSecrets(text: string, extra: readonly string[] = []): string {
  let out = text;
  const secrets = [...new Set(extra.filter((item) => item.length >= 4))].sort(
    (left, right) => right.length - left.length,
  );
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[redacted]");
  out = out.replace(/rv1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "rv1.[redacted]");
  out = out.replace(/([?&](?:token|t)=)[^&\s#]+/gi, "$1[redacted]");
  out = out.replace(/(\bticket=)[^&\s#]+/gi, "$1[redacted]");
  return out;
}
