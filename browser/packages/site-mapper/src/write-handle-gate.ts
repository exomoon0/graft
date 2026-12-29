// Once-per-handle session write gate (G16): issued -> sent (terminal) | cancelled | expired.
// Prevents double-sends, cross-session handle reuse, binding drift, and blind write retries.

import { randomBytes } from "node:crypto";

export type WriteHandleState = "issued" | "sent" | "cancelled" | "expired";

export type WriteHandleRefusalCode =
  | "HANDLE_UNKNOWN"
  | "HANDLE_SESSION_MISMATCH"
  | "HANDLE_BINDING_MISMATCH"
  | "HANDLE_PAYLOAD_MISMATCH"
  | "HANDLE_EXPIRED"
  | "HANDLE_CANCELLED"
  | "HANDLE_ALREADY_USED";

export interface WriteHandleIssueInput {
  sessionId: string;
  operation: string;
  context: string;
  targetId: string;
  payloadDigest?: string;
  ttlMs?: number;
}

export interface WriteHandleRecord {
  readonly handle: string;
  readonly sessionId: string;
  readonly operation: string;
  readonly context: string;
  readonly targetId: string;
  readonly payloadDigest?: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  state: WriteHandleState;
  usedAt?: number;
  outcome?: "applied" | "failed" | "unknown";
}

export interface WriteHandleConsumeInput {
  handle: string;
  sessionId: string;
  operation: string;
  context: string;
  targetId: string;
  payloadDigest?: string;
}

export type WriteHandleConsumeResult =
  | { allowed: true; handle: string; usedAt: number }
  | { allowed: false; code: WriteHandleRefusalCode; reason: string };

export class SessionWriteGate {
  private readonly handles = new Map<string, WriteHandleRecord>();
  private readonly nowFn: () => number;
  private readonly defaultTtlMs: number;

  constructor(options: { now?: () => number; defaultTtlMs?: number } = {}) {
    this.nowFn = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? 5 * 60 * 1000;
  }

  issue(input: WriteHandleIssueInput): WriteHandleRecord {
    if (!input.sessionId?.trim() || !input.operation?.trim() || !input.context?.trim()) {
      throw new Error("INVALID_INPUT: write handle requires sessionId, operation, and context");
    }
    if (!input.targetId?.trim()) {
      throw new Error("INVALID_INPUT: write handle requires a non-empty targetId");
    }
    const now = this.nowFn();
    const ttlMs = input.ttlMs ?? this.defaultTtlMs;
    const handle = `wh_${randomBytes(16).toString("base64url")}`;
    const record: WriteHandleRecord = {
      handle,
      sessionId: input.sessionId.trim(),
      operation: input.operation.trim(),
      context: input.context.trim(),
      targetId: input.targetId.trim(),
      payloadDigest: input.payloadDigest,
      issuedAt: now,
      expiresAt: now + Math.max(0, ttlMs),
      state: "issued",
    };
    this.handles.set(handle, record);
    return { ...record };
  }

  consume(input: WriteHandleConsumeInput): WriteHandleConsumeResult {
    const record = this.handles.get(input.handle);
    if (!record) {
      return {
        allowed: false,
        code: "HANDLE_UNKNOWN",
        reason: "write handle was not issued in this session gate",
      };
    }
    if (record.sessionId !== input.sessionId) {
      return {
        allowed: false,
        code: "HANDLE_SESSION_MISMATCH",
        reason: "write handle belongs to a different session",
      };
    }
    if (
      record.operation !== input.operation ||
      record.context !== input.context ||
      record.targetId !== input.targetId
    ) {
      return {
        allowed: false,
        code: "HANDLE_BINDING_MISMATCH",
        reason: "write handle does not match the requested operation, context, or target",
      };
    }
    if (record.payloadDigest !== undefined && record.payloadDigest !== input.payloadDigest) {
      return {
        allowed: false,
        code: "HANDLE_PAYLOAD_MISMATCH",
        reason: "write payload differs from the digest bound to this handle",
      };
    }
    if (record.state === "cancelled") {
      return {
        allowed: false,
        code: "HANDLE_CANCELLED",
        reason: "write handle was cancelled before use",
      };
    }
    if (record.state === "sent") {
      return {
        allowed: false,
        code: "HANDLE_ALREADY_USED",
        reason: "write handle has already been used; issue a new handle for another write",
      };
    }
    const now = this.nowFn();
    if (record.state === "expired" || now >= record.expiresAt) {
      record.state = "expired";
      return {
        allowed: false,
        code: "HANDLE_EXPIRED",
        reason: "write handle has expired",
      };
    }
    record.state = "sent";
    record.usedAt = now;
    return { allowed: true, handle: record.handle, usedAt: now };
  }

  async execute<T>(
    input: WriteHandleConsumeInput,
    write: () => Promise<T>,
  ): Promise<
    | { ok: true; handle: string; value: T }
    | { ok: false; code: WriteHandleRefusalCode; reason: string }
  > {
    const decision = this.consume(input);
    if (!decision.allowed) return { ok: false, code: decision.code, reason: decision.reason };
    const record = this.handles.get(decision.handle);
    try {
      const value = await write();
      if (record) record.outcome = "applied";
      return { ok: true, handle: decision.handle, value };
    } catch (error) {
      // Never reset state back to "issued": a failed or ambiguous write cannot reuse this handle.
      if (record) record.outcome = "unknown";
      throw error;
    }
  }

  cancel(handle: string, sessionId: string): boolean {
    const record = this.handles.get(handle);
    if (!record || record.sessionId !== sessionId || record.state !== "issued") return false;
    record.state = "cancelled";
    return true;
  }

  status(handle: string, sessionId: string): WriteHandleRecord | undefined {
    const record = this.handles.get(handle);
    if (!record || record.sessionId !== sessionId) return undefined;
    if (record.state === "issued" && this.nowFn() >= record.expiresAt) {
      record.state = "expired";
    }
    return { ...record };
  }
}
