// Shared types, constants, errors, and pure helpers for Teach by Doing capture sessions.

import { createHash } from "node:crypto";
import { WRITE_TOKEN, readSegment } from "./request-words.js";
import { softErrorReason } from "./runtime/outcome.js";
import type { PassiveReadApiSuggestion } from "./passive-suggest.js";
import type {
  PageLandmark,
  SecretPlaceholderRegistry,
  SensitivePauseReason,
  TeachFieldMeta,
} from "./teach-capture-redact.js";

export type { PageLandmark, SensitivePauseReason, TeachFieldMeta };

export const TEACH_CAPTURE_MAX_DURATION_MS = 5 * 60 * 1000;
export const TEACH_CAPTURE_DEFAULT_BINDING_WINDOW_MS = 3_000;

export type TeachCaptureStatus =
  "active" | "paused" | "stopped" | "expired" | "revoked" | "deleted";

export type TeachPauseReason = SensitivePauseReason | "unexpected_origin" | "manual";

export type TeachGestureKind = "click" | "fill" | "select" | "check" | "submit" | "navigate";

export interface TeachGestureInput {
  id?: string;
  kind: TeachGestureKind;
  timestamp?: number;
  tabId?: number;
  url?: string;
  landmark?: Partial<Omit<PageLandmark, "signature">>;
  field?: TeachFieldMeta;
  value?: string;
  secret?: boolean;
}

export interface TeachGestureRecord {
  id: string;
  kind: TeachGestureKind;
  timestamp: number;
  url?: string;
  landmark?: PageLandmark;
  fieldName?: string;
  value?: string;
  valuePlaceholder?: string;
  redacted: boolean;
}

export interface TeachExchangeInput {
  requestId: string;
  method: string;
  url: string;
  status: number;
  timestamp?: number;
  tabId?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  requestBody?: string;
  json?: unknown;
  durationMs?: number;
}

export interface TeachExtraInfoInput {
  requestId: string;
  tabId?: number;
  phase: "request" | "response";
  headers: Record<string, string>;
}

export interface TeachExchangeRecord {
  requestId: string;
  method: string;
  url: string;
  status: number;
  timestamp: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  contentType: string;
  requestBody?: string;
  json?: unknown;
  durationMs?: number;
  hasCookies: boolean;
  hasSecretHeaders: boolean;
  redacted: boolean;
  isWrite: boolean;
  outcome: "ok" | "soft_error" | "http_error" | "write_unverified";
  responseDigest?: string;
  responseKeys: string[];
  responseKind: "array" | "object" | "primitive" | "none";
}

export interface CandidateParameter {
  name: string;
  location: "query" | "path" | "body";
  pathTemplate: string;
  valueLength: number;
  gestureId: string;
  inputDigest: string;
  verified: boolean;
}

export interface GestureRequestBinding {
  id: string;
  provenance: "auto";
  gestureId: string;
  gestureKind: TeachGestureKind;
  landmark?: PageLandmark;
  timestamp: number;
  requestId: string;
  method: string;
  origin: string;
  path: string;
  status: number;
  outcome: TeachExchangeRecord["outcome"];
  isWrite: boolean;
  replayAllowed: boolean;
  requiresExplicitApproval: boolean;
  candidateParameters: CandidateParameter[];
  verified: boolean;
  reusable: boolean;
  verificationReason?: string;
}

export interface TeachReadVerificationProbe {
  inputValue: string;
  status: number;
  responseHeaders?: Record<string, string>;
  json?: unknown;
}

export interface TeachReadVerificationResult {
  reusable: boolean;
  verified: boolean;
  reason:
    | "verified_changed_input"
    | "candidate_not_found"
    | "write_replay_refused"
    | "input_unchanged"
    | "secret_input_excluded"
    | "response_error"
    | "non_json_response"
    | "output_unchanged"
    | "shape_mismatch";
}

export interface ReplayDecision {
  allowed: boolean;
  code?: "write_replay_refused";
  reason?: string;
}

export class WriteReplayRefusedError extends Error {
  readonly code = "write_replay_refused";
  constructor(message = "Demonstrated writes are never replayed implicitly.") {
    super(message);
    this.name = "WriteReplayRefusedError";
  }
}

export interface TeachCaptureOptions {
  tabId: number;
  origin: string;
  durationMs?: number;
  bindingWindowMs?: number;
  /** Opt-in flag to run the anonymous passive read suggester on export. */
  passiveSuggest?: boolean;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  onCleanup?: (reason: "stopped" | "expired" | "revoked" | "deleted" | "disconnect") => void;
}

export interface TeachCaptureSnapshot {
  id: string;
  visible: true;
  tabId: number;
  origin: string;
  status: TeachCaptureStatus;
  active: boolean;
  paused: boolean;
  pauseReason?: TeachPauseReason;
  startedAt: number;
  expiresAt: number;
  remainingMs: number;
  gestureCount: number;
  exchangeCount: number;
  bindingCount: number;
  secretCount: number;
  ignoredOtherTabs: number;
  droppedWhilePaused: number;
  hasCookies: boolean;
  hasSecretHeaders: boolean;
}

export interface TeachCaptureForgetTarget {
  scope: "session" | "secret" | "exchange" | "gesture";
  id?: string;
}

export interface TeachCaptureForgetReceipt {
  forgotten: true;
  scope: TeachCaptureForgetTarget["scope"];
  removedCount: number;
}

export interface TeachCaptureExportOptions {
  reviewed?: boolean;
  includeAnonymousSuggestions?: boolean;
}

export interface TeachCaptureExport {
  ok: boolean;
  reason?: "revoked" | "deleted" | "secret_leak_blocked";
  reviewed: boolean;
  exportReady: boolean;
  provenance: "auto";
  sessionId: string;
  tabId: number;
  origin: string;
  startedAt: number;
  durationMs: number;
  gestures: TeachGestureRecord[];
  bindings: GestureRequestBinding[];
  readCandidates: GestureRequestBinding[];
  demonstratedWrites: GestureRequestBinding[];
  secretPlaceholders: string[];
  redactedCount: number;
  anonymousSuggestions: PassiveReadApiSuggestion[];
  anonymousDroppedReason?: string;
}

export type RecordEventOutcome =
  | { accepted: true; id: string }
  | { accepted: false; reason: string; paused?: boolean; pauseReason?: TeachPauseReason };

export function sha256Short(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function headerValue(headers: Record<string, string>, target: string): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return "";
}

export function isJsonContentType(contentType: string): boolean {
  return /(?:\/|\+)json(?:\s*;|$)/i.test(contentType);
}

export function responseShape(json: unknown): {
  kind: TeachExchangeRecord["responseKind"];
  keys: string[];
  digest?: string;
} {
  if (json === undefined) return { kind: "none", keys: [] };
  const serialized = JSON.stringify(json);
  const digest = serialized === undefined ? undefined : sha256Short(serialized);
  if (Array.isArray(json)) {
    const first = json[0];
    const keys =
      first && typeof first === "object" && !Array.isArray(first)
        ? Object.keys(first as Record<string, unknown>).slice(0, 20)
        : [];
    return { kind: "array", keys, digest };
  }
  if (json && typeof json === "object") {
    return {
      kind: "object",
      keys: Object.keys(json as Record<string, unknown>).slice(0, 20),
      digest,
    };
  }
  return { kind: "primitive", keys: [], digest };
}

export function isWriteRequest(method: string, urlStr: string): boolean {
  const upper = method.toUpperCase();
  if (upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS") return true;
  try {
    const pathname = new URL(urlStr, "http://placeholder.invalid").pathname;
    const segments = pathname.split("/").filter(Boolean);
    for (const seg of segments) {
      if (WRITE_TOKEN.test(seg) && !readSegment(seg)) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/** Returns whether a demonstrated binding or method is safe to replay implicitly. */
export function canReplayDemonstrated(target: {
  isWrite?: boolean;
  method?: string;
  url?: string;
  path?: string;
}): ReplayDecision {
  const method = (target.method ?? "GET").toUpperCase();
  if (target.isWrite === true || isWriteRequest(method, target.url ?? target.path ?? "")) {
    return {
      allowed: false,
      code: "write_replay_refused",
      reason: "Demonstrated writes are never replayed implicitly.",
    };
  }
  return { allowed: true };
}

/** Throws WriteReplayRefusedError if a caller attempts to replay a demonstrated write. */
export function assertReadReplayAllowed(target: {
  isWrite?: boolean;
  method?: string;
  url?: string;
  path?: string;
}): void {
  const decision = canReplayDemonstrated(target);
  if (!decision.allowed) {
    throw new WriteReplayRefusedError(decision.reason);
  }
}

export interface BindingInputMeta {
  inputDigest: string;
  responseDigest?: string;
  responseKind: TeachExchangeRecord["responseKind"];
  responseKeys: string[];
}

export function classifyExchangeOutcome(
  isWrite: boolean,
  status: number,
  headers: Record<string, string>,
  json: unknown,
  url: string,
): TeachExchangeRecord["outcome"] {
  if (isWrite) return "write_unverified";
  if (status < 200 || status >= 300) return "http_error";
  if (json !== undefined && softErrorReason({ status, headers, json, url }) !== undefined) {
    return "soft_error";
  }
  return "ok";
}

function scrubExchangeBodies(
  secrets: SecretPlaceholderRegistry,
  input: TeachExchangeInput,
): { url: string; json: unknown; body?: string; redacted: boolean } {
  const urlResult = secrets.scrubUrl(input.url);
  const jsonResult =
    input.json !== undefined
      ? secrets.scrubJson(input.json)
      : { value: undefined, redacted: false };
  const body = input.requestBody ? secrets.scrubString(input.requestBody) : undefined;
  return {
    url: urlResult.url,
    json: jsonResult.value,
    body,
    redacted: urlResult.redacted || jsonResult.redacted || body !== input.requestBody,
  };
}

function cleanContentType(headers: Record<string, string>): string {
  return headerValue(headers, "content-type").split(";")[0]?.trim() ?? "";
}

function optionalExchangeExtras(
  payload: { json: unknown; body?: string },
  durationMs: number | undefined,
  digest: string | undefined,
): Pick<TeachExchangeRecord, "requestBody" | "json" | "durationMs" | "responseDigest"> {
  return {
    ...(payload.body !== undefined ? { requestBody: payload.body } : {}),
    ...(payload.json !== undefined ? { json: payload.json } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(digest ? { responseDigest: digest } : {}),
  };
}

export function buildScrubbedExchange(
  secrets: SecretPlaceholderRegistry,
  input: TeachExchangeInput,
  extra: { request?: Record<string, string>; response?: Record<string, string> } | undefined,
  nowMs: number,
): TeachExchangeRecord {
  const reqHeaders = secrets.scrubHeaders({ ...input.requestHeaders, ...extra?.request });
  const resHeaders = secrets.scrubHeaders({ ...input.responseHeaders, ...extra?.response });
  const payload = scrubExchangeBodies(secrets, input);
  const isWrite = isWriteRequest(input.method, input.url);
  const shape = responseShape(payload.json);
  return {
    requestId: input.requestId,
    method: input.method.toUpperCase(),
    url: payload.url,
    status: input.status,
    timestamp: input.timestamp ?? nowMs,
    requestHeaders: reqHeaders.headers,
    responseHeaders: resHeaders.headers,
    contentType: cleanContentType(resHeaders.headers),
    ...optionalExchangeExtras(payload, input.durationMs, shape.digest),
    hasCookies: reqHeaders.hasCookies || resHeaders.hasCookies,
    hasSecretHeaders: reqHeaders.hasSecrets || resHeaders.hasSecrets,
    redacted: reqHeaders.hasSecrets || resHeaders.hasSecrets || payload.redacted,
    isWrite,
    outcome: classifyExchangeOutcome(
      isWrite,
      input.status,
      resHeaders.headers,
      payload.json,
      payload.url,
    ),
    responseKeys: shape.keys,
    responseKind: shape.kind,
  };
}

export function checkProbeResponse(
  binding: GestureRequestBinding,
  probe: TeachReadVerificationProbe,
): TeachReadVerificationResult["reason"] | undefined {
  const headers = probe.responseHeaders ?? {};
  if (!isJsonContentType(headerValue(headers, "content-type"))) return "non_json_response";
  if (probe.status < 200 || probe.status >= 300 || probe.json === undefined) {
    return "response_error";
  }
  const url = `${binding.origin}${binding.path}`;
  return softErrorReason({ status: probe.status, headers, json: probe.json, url })
    ? "response_error"
    : undefined;
}

export function checkShapeMatch(
  meta: BindingInputMeta,
  nextShape: ReturnType<typeof responseShape>,
): TeachReadVerificationResult["reason"] | undefined {
  if (meta.responseDigest && nextShape.digest === meta.responseDigest) return "output_unchanged";
  if (meta.responseKind !== "none" && nextShape.kind !== meta.responseKind) return "shape_mismatch";
  if (
    meta.responseKeys.length > 0 &&
    nextShape.keys.length > 0 &&
    !nextShape.keys.some((k) => meta.responseKeys.includes(k))
  ) {
    return "shape_mismatch";
  }
  return undefined;
}
