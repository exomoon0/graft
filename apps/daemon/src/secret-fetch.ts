// Host-bound secret fetch: a secret registered for exact hosts, one injection slot, a use
// budget and optional expiry is attached only over HTTPS to bound hosts, is resolved at send
// time, never appears in audit records or (when sanitizing) responses, and every redirect is
// refused unless it stays on a bound HTTPS URL for the same host. The audit ring is bounded
// in memory and optionally persisted without secret values.

import { chmodSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { ensurePrivateDirSync } from "./private-file.js";
import {
  applyQuerySlot,
  buildSlotHeaders,
  effectivePort,
  isRedirectStatus,
  parseHostBinding,
  redactForms,
  secretEncodings,
  urlMatchesBinding,
  validateHttpUrl,
  validateSlot,
  type HostBinding,
  type SecretSlot,
} from "./secret-fetch-host.js";

export {
  effectivePort,
  hostMatchesAnyBinding,
  hostMatchesBinding,
  isLoopbackHostname,
  MIN_SUBSTRING_REDACT_LENGTH,
  parseHostBinding,
  redactSecret,
  secretEncodings,
  urlMatchesBinding,
  type HostBinding,
  type SecretSlot,
} from "./secret-fetch-host.js";

export type SecretAuditDecision =
  "allowed" | "denied" | "redirect_blocked" | "lease_exhausted" | "expired";

export interface SecretRegistration {
  id: string;
  value: string;
  /**
   * Exact host, `.suffix` (apex + subdomains), or `*.suffix` (subdomains),
   * optionally with `:port`. Without a port only the scheme's default port is
   * accepted (any port on loopback HTTP test hosts).
   */
  hosts: readonly string[];
  slot: SecretSlot;
  /** Maximum sends. Defaults to 1. Use Number.POSITIVE_INFINITY for unlimited. */
  maxUses?: number;
  /** Lease lifetime in milliseconds. Omit for no expiry. */
  ttlMs?: number;
  /** Allow plain HTTP only when the target host is loopback (tests). */
  allowLocalhostHttp?: boolean;
  /** Scrub the secret from returned headers and text. Defaults to manager option. */
  sanitizeResponses?: boolean;
  description?: string;
}

export interface SecretLease {
  id: string;
  hosts: readonly string[];
  slot: SecretSlot;
  maxUses: number;
  remainingUses: number;
  createdAt: number;
  expiresAt: number | null;
  revoked: boolean;
  uses: number;
  lastUsedAt: number | null;
  description: string | null;
}

export interface SecretFetchInit {
  method?: string;
  headers?: RequestInit["headers"];
  body?: RequestInit["body"] | null;
  timeoutMs?: number;
}

export interface SecretFetchResponse {
  url: string;
  status: number;
  statusText: string;
  ok: boolean;
  redirected: boolean;
  headers: Record<string, string>;
  body: Buffer;
  sanitized: boolean;
  text(): string;
  json<T = unknown>(): T;
}

export interface SecretAuditEntry {
  secretId: string;
  host: string;
  decision: SecretAuditDecision;
  timestamp: number;
  remainingUses: number;
  reason: string | null;
  status: number | null;
}

export interface SecretFetchManagerOptions {
  fetchImpl?: typeof fetch;
  clock?: () => number;
  /** In-memory audit ring size. Defaults to 500. */
  auditLimit?: number;
  /** Optional SQLite audit path. `:memory:` is supported for tests. */
  auditDb?: string;
  maxUsesDefault?: number;
  sanitizeResponses?: boolean;
  allowLocalhostHttp?: boolean;
  maxRedirects?: number;
  timeoutMs?: number;
}

interface LeaseState {
  id: string;
  value: string;
  hosts: readonly string[];
  bindings: readonly HostBinding[];
  slot: SecretSlot;
  maxUses: number;
  remainingUses: number;
  createdAt: number;
  expiresAt: number | null;
  revoked: boolean;
  uses: number;
  lastUsedAt: number | null;
  allowLocalhostHttp: boolean;
  sanitizeResponses: boolean | null;
  description: string | null;
  encodings: readonly string[];
}

function copyLease(state: LeaseState): SecretLease {
  return {
    id: state.id,
    hosts: [...state.hosts],
    slot: { ...state.slot },
    maxUses: state.maxUses,
    remainingUses: state.remainingUses,
    createdAt: state.createdAt,
    expiresAt: state.expiresAt,
    revoked: state.revoked,
    uses: state.uses,
    lastUsedAt: state.lastUsedAt,
    description: state.description,
  };
}

export class SecretFetchError extends Error {
  readonly secretId: string;
  readonly host: string;
  readonly decision: SecretAuditDecision;
  readonly remainingUses: number;

  constructor(
    message: string,
    details: {
      secretId: string;
      host: string;
      decision: SecretAuditDecision;
      remainingUses: number;
    },
  ) {
    super(message);
    this.name = "SecretFetchError";
    this.secretId = details.secretId;
    this.host = details.host;
    this.decision = details.decision;
    this.remainingUses = details.remainingUses;
  }
}

export class SecretHostError extends SecretFetchError {
  constructor(message: string, details: ConstructorParameters<typeof SecretFetchError>[1]) {
    super(message, details);
    this.name = "SecretHostError";
  }
}

export class SecretLeaseError extends SecretFetchError {
  constructor(message: string, details: ConstructorParameters<typeof SecretFetchError>[1]) {
    super(message, details);
    this.name = "SecretLeaseError";
  }
}

export class SecretRedirectError extends SecretFetchError {
  constructor(message: string, details: ConstructorParameters<typeof SecretFetchError>[1]) {
    super(message, details);
    this.name = "SecretRedirectError";
  }
}

function rewriteAsGet(status: number, method: string): boolean {
  if (status === 303) return true;
  return status <= 302 && method !== "GET" && method !== "HEAD";
}

function openAuditDb(auditDbOption: string): Database.Database {
  const auditDb = auditDbOption.startsWith("~/")
    ? join(homedir(), auditDbOption.slice(2))
    : auditDbOption;
  if (auditDb !== ":memory:") ensurePrivateDirSync(dirname(auditDb));
  const db = new Database(auditDb);
  if (auditDb !== ":memory:" && existsSync(auditDb)) {
    try {
      chmodSync(auditDb, 0o600);
    } catch {
      // Best effort on platforms without POSIX modes.
    }
  }
  db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS secret_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      secret_id TEXT NOT NULL,
      host TEXT NOT NULL,
      decision TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      remaining_uses INTEGER NOT NULL,
      reason TEXT,
      status INTEGER
    );
    CREATE INDEX IF NOT EXISTS secret_audit_time ON secret_audit (timestamp);
  `);
  return db;
}

function leaseExpiresAt(ttlMs: number | undefined, now: number): number | null {
  if (ttlMs === undefined) return null;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error("ttlMs must be a positive number");
  return now + ttlMs;
}

/** Host-bound secret fetch with leases, redirect refusal, and redacted audit. */
export class SecretFetchManager {
  private readonly fetchImpl: typeof fetch;
  private readonly clock: () => number;
  private readonly auditLimit: number;
  private readonly storedMaxUses: number | null;
  private readonly sanitizeResponses: boolean;
  private readonly allowLocalhostHttp: boolean;
  private readonly maxRedirects: number;
  private readonly timeoutMs: number;
  private readonly leaseMap = new Map<string, LeaseState>();
  private readonly audit: SecretAuditEntry[] = [];
  private db: Database.Database | null = null;
  private closed = false;

  constructor(options: SecretFetchManagerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.clock = options.clock ?? (() => Date.now());
    this.auditLimit = Math.max(1, options.auditLimit ?? 500);
    this.storedMaxUses =
      options.maxUsesDefault === undefined ? null : validateMaxUses(options.maxUsesDefault);
    this.sanitizeResponses = options.sanitizeResponses ?? false;
    this.allowLocalhostHttp = options.allowLocalhostHttp ?? false;
    this.maxRedirects = Math.max(0, options.maxRedirects ?? 5);
    this.timeoutMs = Math.max(1, options.timeoutMs ?? 30_000);
    this.db = options.auditDb ? openAuditDb(options.auditDb) : null;
  }

  register(registration: SecretRegistration): SecretLease {
    this.assertOpen();
    const id = registration.id.trim();
    if (!id) throw new Error("Secret id must not be empty");
    if (this.leaseMap.has(id)) throw new Error(`Secret "${id}" is already registered`);
    if (!registration.value) throw new Error("Secret value must not be empty");
    if (registration.hosts.length === 0) throw new Error("At least one host binding is required");
    const bindings = registration.hosts.map((pattern) => parseHostBinding(pattern));
    validateSlot(registration.slot);
    const maxUses = validateMaxUses(registration.maxUses ?? this.storedMaxUses ?? 1);
    const expiresAt = leaseExpiresAt(registration.ttlMs, this.clock());
    const state: LeaseState = {
      id,
      value: registration.value,
      hosts: [...registration.hosts],
      bindings,
      slot: { ...registration.slot },
      maxUses,
      remainingUses: maxUses,
      createdAt: this.clock(),
      expiresAt,
      revoked: false,
      uses: 0,
      lastUsedAt: null,
      allowLocalhostHttp: registration.allowLocalhostHttp ?? this.allowLocalhostHttp,
      sanitizeResponses: registration.sanitizeResponses ?? null,
      description: registration.description ?? null,
      encodings: secretEncodings(registration.value),
    };
    this.leaseMap.set(id, state);
    return copyLease(state);
  }

  lease(id: string): SecretLease | null {
    const state = this.leaseMap.get(id);
    return state ? copyLease(state) : null;
  }

  leases(): SecretLease[] {
    return [...this.leaseMap.values()].map((state) => copyLease(state));
  }

  revoke(id: string): boolean {
    const state = this.leaseMap.get(id);
    if (!state) return false;
    state.revoked = true;
    return true;
  }

  revokeAll(): void {
    for (const state of this.leaseMap.values()) state.revoked = true;
  }

  remove(id: string): boolean {
    return this.leaseMap.delete(id);
  }

  /** Redact every registered secret form from a string. */
  redact(text: string): string {
    let output = text;
    for (const state of this.leaseMap.values()) {
      output = redactForms(output, state.encodings);
    }
    return output;
  }

  auditLog(): SecretAuditEntry[] {
    return this.audit.map((entry) => ({ ...entry }));
  }

  async secretFetch(
    id: string,
    input: string | URL,
    init: SecretFetchInit = {},
  ): Promise<SecretFetchResponse> {
    this.assertOpen();
    const url = this.parseTargetUrl(id, input);
    const state = this.requireLease(id, url);
    this.assertTargetBound(state, id, url);
    this.assertLeaseLive(state, id, url);
    const sanitize = state.sanitizeResponses ?? this.sanitizeResponses;
    const controller = new AbortController();
    const timeout = Math.max(1, init.timeoutMs ?? this.timeoutMs);
    const timer = setTimeout(() => controller.abort(), timeout);
    let currentUrl = url;
    let method = (init.method ?? "GET").toUpperCase();
    let body = init.body;
    let redirects = 0;
    try {
      for (;;) {
        this.assertUsesRemain(state, id, currentUrl, "redirect consumed the last use");
        const response = await this.sendOnce(
          state,
          id,
          currentUrl,
          init,
          method,
          body,
          controller.signal,
        );
        const location = response.headers.get("location");
        if (isRedirectStatus(response.status) && location) {
          currentUrl = this.redirectTarget(
            state,
            id,
            currentUrl,
            response.status,
            location,
            redirects,
          );
          redirects += 1;
          if (rewriteAsGet(response.status, method)) {
            method = "GET";
            body = undefined;
          }
          continue;
        }
        return this.finishResponse(state, id, currentUrl, response, sanitize, redirects > 0);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  private parseTargetUrl(id: string, input: string | URL): URL {
    try {
      return input instanceof URL ? new URL(input.href) : new URL(input);
    } catch {
      this.record(id, "", "denied", 0, "invalid request URL", null);
      throw new SecretHostError("Refused an invalid request URL", {
        secretId: id,
        host: "",
        decision: "denied",
        remainingUses: 0,
      });
    }
  }

  private requireLease(id: string, url: URL): LeaseState {
    const state = this.leaseMap.get(id);
    if (state && !state.revoked) return state;
    const reason = state ? "lease revoked" : "unknown secret";
    this.record(id, url.hostname, "denied", state?.remainingUses ?? 0, reason, null);
    throw new SecretHostError(
      state ? `Secret "${id}" has been revoked` : `Secret "${id}" is not registered`,
      {
        secretId: id,
        host: url.hostname,
        decision: "denied",
        remainingUses: state?.remainingUses ?? 0,
      },
    );
  }

  private assertTargetBound(state: LeaseState, id: string, url: URL): void {
    const schemeError = validateHttpUrl(url, state.allowLocalhostHttp);
    if (schemeError) {
      this.record(id, url.hostname, "denied", state.remainingUses, schemeError, null);
      throw new SecretHostError(schemeError, {
        secretId: id,
        host: url.hostname,
        decision: "denied",
        remainingUses: state.remainingUses,
      });
    }
    if (!state.bindings.some((binding) => urlMatchesBinding(url, binding))) {
      const message = `Secret "${id}" is bound to ${state.hosts.join(", ")}, not ${url.hostname}`;
      this.record(id, url.hostname, "denied", state.remainingUses, message, null);
      throw new SecretHostError(message, {
        secretId: id,
        host: url.hostname,
        decision: "denied",
        remainingUses: state.remainingUses,
      });
    }
    if (url.username || url.password) {
      const message = "Refused a URL with embedded credentials";
      this.record(id, url.hostname, "denied", state.remainingUses, message, null);
      throw new SecretHostError(message, {
        secretId: id,
        host: url.hostname,
        decision: "denied",
        remainingUses: state.remainingUses,
      });
    }
  }

  private assertLeaseLive(state: LeaseState, id: string, url: URL): void {
    if (state.expiresAt !== null && state.expiresAt <= this.clock()) {
      this.record(id, url.hostname, "expired", state.remainingUses, "lease expired", null);
      throw new SecretLeaseError(`Secret "${id}" lease has expired`, {
        secretId: id,
        host: url.hostname,
        decision: "expired",
        remainingUses: state.remainingUses,
      });
    }
    if (state.remainingUses <= 0) {
      this.record(id, url.hostname, "lease_exhausted", 0, "no uses remaining", null);
      throw new SecretLeaseError(`Secret "${id}" has no uses remaining`, {
        secretId: id,
        host: url.hostname,
        decision: "lease_exhausted",
        remainingUses: 0,
      });
    }
  }

  private assertUsesRemain(state: LeaseState, id: string, url: URL, reason: string): void {
    if (state.remainingUses > 0) return;
    this.record(id, url.hostname, "lease_exhausted", 0, reason, null);
    throw new SecretLeaseError(`Secret "${id}" has no uses remaining`, {
      secretId: id,
      host: url.hostname,
      decision: "lease_exhausted",
      remainingUses: 0,
    });
  }

  private async sendOnce(
    state: LeaseState,
    id: string,
    currentUrl: URL,
    init: SecretFetchInit,
    method: string,
    body: SecretFetchInit["body"],
    signal: AbortSignal,
  ): Promise<Response> {
    const sendUrl = applyQuerySlot(currentUrl, state.slot, state.value);
    const headers = new Headers(init.headers);
    buildSlotHeaders(state.slot, state.value, headers);
    state.remainingUses -= 1;
    state.uses += 1;
    state.lastUsedAt = this.clock();
    try {
      return await this.fetchImpl(sendUrl, {
        method,
        headers,
        body: body ?? null,
        redirect: "manual",
        signal,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const message = this.redact(`Secret fetch to ${currentUrl.hostname} failed: ${detail}`);
      this.record(id, currentUrl.hostname, "denied", state.remainingUses, "network error", null);
      throw new SecretFetchError(message, {
        secretId: id,
        host: currentUrl.hostname,
        decision: "denied",
        remainingUses: state.remainingUses,
      });
    }
  }

  private redirectBlocked(
    state: LeaseState,
    id: string,
    from: URL,
    message: string,
    status: number,
  ): SecretRedirectError {
    this.record(id, from.hostname, "redirect_blocked", state.remainingUses, message, status);
    return new SecretRedirectError(message, {
      secretId: id,
      host: from.hostname,
      decision: "redirect_blocked",
      remainingUses: state.remainingUses,
    });
  }

  private redirectTarget(
    state: LeaseState,
    id: string,
    currentUrl: URL,
    status: number,
    location: string,
    redirects: number,
  ): URL {
    let next: URL;
    try {
      next = new URL(location, currentUrl);
    } catch {
      throw this.redirectBlocked(state, id, currentUrl, "invalid redirect location", status);
    }
    if (next.hostname.toLowerCase() !== currentUrl.hostname.toLowerCase()) {
      throw this.redirectBlocked(
        state,
        id,
        currentUrl,
        `Refused a cross-host redirect from ${currentUrl.hostname} to ${next.hostname}`,
        status,
      );
    }
    if (currentUrl.protocol === "https:" && next.protocol !== "https:") {
      throw this.redirectBlocked(
        state,
        id,
        currentUrl,
        `Refused an HTTPS downgrade redirect from ${currentUrl.hostname}`,
        status,
      );
    }
    const samePort = effectivePort(next) === effectivePort(currentUrl);
    const portExplicit = state.bindings.some(
      (binding) => binding.port !== null && urlMatchesBinding(next, binding),
    );
    if (!samePort && !portExplicit) {
      throw this.redirectBlocked(
        state,
        id,
        currentUrl,
        `Refused a cross-port redirect from ${currentUrl.host} to ${next.host}`,
        status,
      );
    }
    const nextSchemeError = validateHttpUrl(next, state.allowLocalhostHttp);
    const bound = state.bindings.some((binding) => urlMatchesBinding(next, binding));
    if (nextSchemeError || !bound) {
      throw this.redirectBlocked(
        state,
        id,
        currentUrl,
        `Refused a redirect from ${currentUrl.hostname} to an unbound URL`,
        status,
      );
    }
    if (redirects >= this.maxRedirects) {
      throw this.redirectBlocked(
        state,
        id,
        currentUrl,
        `Refused more than ${this.maxRedirects} redirects`,
        status,
      );
    }
    return next;
  }

  private async finishResponse(
    state: LeaseState,
    id: string,
    currentUrl: URL,
    response: Response,
    sanitize: boolean,
    redirected: boolean,
  ): Promise<SecretFetchResponse> {
    const rawBody = Buffer.from(await response.arrayBuffer());
    const headersOut: Record<string, string> = {};
    for (const [name, value] of response.headers.entries()) {
      headersOut[name] = sanitize ? this.redact(value) : value;
    }
    const finalBody = sanitize
      ? Buffer.from(this.redact(rawBody.toString("utf8")), "utf8")
      : rawBody;
    this.record(id, currentUrl.hostname, "allowed", state.remainingUses, null, response.status);
    return {
      url: currentUrl.href,
      status: response.status,
      statusText: response.statusText,
      ok: response.ok,
      redirected,
      headers: headersOut,
      body: finalBody,
      sanitized: sanitize,
      text: () => finalBody.toString("utf8"),
      json: <T = unknown>() => JSON.parse(finalBody.toString("utf8")) as T,
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Already closed.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("SecretFetchManager is closed");
  }

  private record(
    secretId: string,
    host: string,
    decision: SecretAuditDecision,
    remainingUses: number,
    reason: string | null,
    status: number | null,
  ): void {
    const state = this.leaseMap.get(secretId);
    const entry: SecretAuditEntry = {
      secretId,
      host,
      decision,
      timestamp: this.clock(),
      remainingUses,
      reason: reason === null ? null : state ? this.redact(reason) : redactReason(reason),
      status,
    };
    this.audit.push(entry);
    while (this.audit.length > this.auditLimit) this.audit.shift();
    if (!this.db) return;
    this.db
      .prepare(
        `INSERT INTO secret_audit (secret_id, host, decision, timestamp, remaining_uses, reason, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.secretId,
        entry.host,
        entry.decision,
        entry.timestamp,
        entry.remainingUses,
        entry.reason,
        entry.status,
      );
    this.db
      .prepare(`DELETE FROM secret_audit WHERE id <= (SELECT MAX(id) - ? FROM secret_audit)`)
      .run(this.auditLimit);
  }
}

function redactReason(reason: string): string {
  return reason;
}

function validateMaxUses(value: number): number {
  if (value === Number.POSITIVE_INFINITY) return value;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value <= 0) {
    throw new Error("maxUses must be a positive integer or Infinity");
  }
  return value;
}
