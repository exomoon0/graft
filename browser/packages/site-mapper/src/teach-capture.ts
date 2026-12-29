// Teach by Doing capture controller: visible, cancellable, single-tab & single-origin
// recording session (max 5 minutes) with automatic expiry on timer or agent disconnect,
// sensitive-surface pausing (passwords, MFA, payment, unexpected origins), `secret:<n>`
// placeholder masking, `Network.*ExtraInfo` secret header hygiene, `capture_forget`,
// gesture-to-request binding, changed-input verification, and implicit write-replay refusal.

import { randomBytes } from "node:crypto";
import {
  suggestPassiveReadApis,
  type PassiveExchange,
  type PassiveReadApiSuggestion,
} from "./passive-suggest.js";
import {
  SecretPlaceholderRegistry,
  buildLandmark,
  classifySensitiveSurface,
  isSecretParamName,
  looksLikeSecretValue,
  parseHttpOrigin,
  type PageLandmark,
} from "./teach-capture-redact.js";
import {
  TEACH_CAPTURE_DEFAULT_BINDING_WINDOW_MS,
  TEACH_CAPTURE_MAX_DURATION_MS,
  WriteReplayRefusedError,
  assertReadReplayAllowed,
  buildScrubbedExchange,
  canReplayDemonstrated,
  checkProbeResponse,
  checkShapeMatch,
  responseShape,
  sha256Short,
  type CandidateParameter,
  type GestureRequestBinding,
  type RecordEventOutcome,
  type ReplayDecision,
  type SensitivePauseReason,
  type TeachCaptureExport,
  type TeachCaptureExportOptions,
  type TeachCaptureForgetReceipt,
  type TeachCaptureForgetTarget,
  type TeachCaptureOptions,
  type TeachCaptureSnapshot,
  type TeachCaptureStatus,
  type TeachExchangeInput,
  type TeachExchangeRecord,
  type TeachExtraInfoInput,
  type TeachFieldMeta,
  type TeachGestureInput,
  type TeachGestureKind,
  type TeachGestureRecord,
  type TeachPauseReason,
  type TeachReadVerificationProbe,
  type TeachReadVerificationResult,
  type BindingInputMeta,
} from "./teach-capture-types.js";

export {
  TEACH_CAPTURE_DEFAULT_BINDING_WINDOW_MS,
  TEACH_CAPTURE_MAX_DURATION_MS,
  WriteReplayRefusedError,
  assertReadReplayAllowed,
  canReplayDemonstrated,
  type CandidateParameter,
  type GestureRequestBinding,
  type PageLandmark,
  type RecordEventOutcome,
  type ReplayDecision,
  type SensitivePauseReason,
  type TeachCaptureExport,
  type TeachCaptureExportOptions,
  type TeachCaptureForgetReceipt,
  type TeachCaptureForgetTarget,
  type TeachCaptureOptions,
  type TeachCaptureSnapshot,
  type TeachCaptureStatus,
  type TeachExchangeInput,
  type TeachExchangeRecord,
  type TeachExtraInfoInput,
  type TeachFieldMeta,
  type TeachGestureInput,
  type TeachGestureKind,
  type TeachGestureRecord,
  type TeachPauseReason,
  type TeachReadVerificationProbe,
  type TeachReadVerificationResult,
};

function defaultSetTimer(fn: () => void, ms: number): unknown {
  const handle = setTimeout(fn, ms);
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref: () => void }).unref();
  }
  return handle;
}

function removeMatching<T>(list: T[], predicate: (item: T) => boolean): number {
  let removed = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i];
    if (item !== undefined && predicate(item)) {
      list.splice(i, 1);
      removed++;
    }
  }
  return removed;
}

export class TeachCaptureSession {
  readonly id: string;
  readonly tabId: number;
  readonly origin: string;
  readonly startedAt: number;
  readonly expiresAt: number;
  readonly maxDurationMs: number;
  private readonly bindingWindowMs: number;
  private readonly passiveSuggest: boolean;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly onCleanup?: TeachCaptureOptions["onCleanup"];

  private timerHandle: unknown;
  private cleanedUp = false;
  private state: TeachCaptureStatus = "active";
  private pauseReason?: TeachPauseReason;
  private ignoredOtherTabs = 0;
  private droppedWhilePaused = 0;
  private redactedCount = 0;
  private hasCookies = false;
  private hasSecretHeaders = false;

  private readonly secrets = new SecretPlaceholderRegistry();
  private readonly gestures: TeachGestureRecord[] = [];
  private readonly exchanges: TeachExchangeRecord[] = [];
  private readonly extraInfoByRequest = new Map<
    string,
    { request?: Record<string, string>; response?: Record<string, string> }
  >();
  private readonly typedNonSecrets: {
    gestureId: string;
    value: string;
    digest: string;
    timestamp: number;
  }[] = [];
  private readonly bindings: GestureRequestBinding[] = [];
  private readonly bindingInputMeta = new Map<string, BindingInputMeta>();

  constructor(options: TeachCaptureOptions) {
    const origin = parseHttpOrigin(options.origin);
    if (!origin) {
      throw new Error("TEACH_CAPTURE_INVALID_ORIGIN: origin must be http:// or https://");
    }
    const requested = options.durationMs ?? TEACH_CAPTURE_MAX_DURATION_MS;
    if (!Number.isFinite(requested) || requested <= 0) {
      throw new Error("TEACH_CAPTURE_INVALID_DURATION: durationMs must be a positive number");
    }
    this.id = `teach-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    this.tabId = options.tabId;
    this.origin = origin;
    this.now = options.now ?? (() => Date.now());
    this.setTimer = options.setTimer ?? defaultSetTimer;
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
    this.onCleanup = options.onCleanup;
    this.passiveSuggest = options.passiveSuggest === true;
    this.bindingWindowMs = Math.max(
      100,
      options.bindingWindowMs ?? TEACH_CAPTURE_DEFAULT_BINDING_WINDOW_MS,
    );
    this.maxDurationMs = Math.min(requested, TEACH_CAPTURE_MAX_DURATION_MS);
    this.startedAt = this.now();
    this.expiresAt = this.startedAt + this.maxDurationMs;
    this.timerHandle = this.setTimer(() => this.expire(), this.maxDurationMs);
  }

  private cancelTimer(): void {
    if (this.timerHandle !== undefined) {
      this.clearTimer(this.timerHandle);
      this.timerHandle = undefined;
    }
  }

  private runCleanup(reason: "stopped" | "expired" | "revoked" | "deleted" | "disconnect"): void {
    if (this.cleanedUp) return;
    this.cleanedUp = true;
    this.cancelTimer();
    this.onCleanup?.(reason);
  }

  private checkExpiry(): boolean {
    if (this.state === "active" || this.state === "paused") {
      if (this.now() >= this.expiresAt) {
        this.expire();
        return true;
      }
      return false;
    }
    return this.state === "expired";
  }

  private guardEvent(tabId: number | undefined): RecordEventOutcome | undefined {
    if (this.checkExpiry()) return { accepted: false, reason: "expired" };
    if (this.state !== "active") {
      if (this.state === "paused") this.droppedWhilePaused++;
      return {
        accepted: false,
        reason: this.state,
        paused: this.state === "paused",
        pauseReason: this.pauseReason,
      };
    }
    if (tabId !== undefined && tabId !== this.tabId) {
      this.ignoredOtherTabs++;
      return { accepted: false, reason: "unrelated_tab" };
    }
    return undefined;
  }

  private wipeData(): number {
    const removed =
      this.gestures.length + this.exchanges.length + this.bindings.length + this.secrets.size;
    this.gestures.length = 0;
    this.exchanges.length = 0;
    this.bindings.length = 0;
    this.typedNonSecrets.length = 0;
    this.extraInfoByRequest.clear();
    this.bindingInputMeta.clear();
    this.secrets.clear();
    return removed;
  }

  /** Visible status snapshot suitable for rendering a capture indicator pill/banner. */
  status(): TeachCaptureSnapshot {
    this.checkExpiry();
    const isOpen = this.state === "active" || this.state === "paused";
    return {
      id: this.id,
      visible: true,
      tabId: this.tabId,
      origin: this.origin,
      status: this.state,
      active: this.state === "active",
      paused: this.state === "paused",
      ...(this.pauseReason ? { pauseReason: this.pauseReason } : {}),
      startedAt: this.startedAt,
      expiresAt: this.expiresAt,
      remainingMs: isOpen ? Math.max(0, this.expiresAt - this.now()) : 0,
      gestureCount: this.gestures.length,
      exchangeCount: this.exchanges.length,
      bindingCount: this.bindings.length,
      secretCount: this.secrets.size,
      ignoredOtherTabs: this.ignoredOtherTabs,
      droppedWhilePaused: this.droppedWhilePaused,
      hasCookies: this.hasCookies,
      hasSecretHeaders: this.hasSecretHeaders,
    };
  }

  pause(reason: TeachPauseReason = "manual"): void {
    if (this.checkExpiry()) return;
    if (this.state !== "active" && this.state !== "paused") return;
    this.state = "paused";
    this.pauseReason = reason;
  }

  resume(currentUrl?: string): { resumed: boolean; reason?: string } {
    if (this.checkExpiry()) return { resumed: false, reason: "expired" };
    if (this.state !== "paused") return { resumed: false, reason: this.state };
    if (currentUrl !== undefined && parseHttpOrigin(currentUrl) !== this.origin) {
      this.pauseReason = "unexpected_origin";
      return { resumed: false, reason: "unexpected_origin" };
    }
    this.state = "active";
    this.pauseReason = undefined;
    return { resumed: true };
  }

  stop(): TeachCaptureSnapshot {
    if (this.state === "active" || this.state === "paused") {
      this.state = "stopped";
      this.pauseReason = undefined;
      this.runCleanup("stopped");
    }
    return this.status();
  }

  expire(): TeachCaptureSnapshot {
    if (this.state === "active" || this.state === "paused") {
      this.state = "expired";
      this.pauseReason = undefined;
      this.secrets.clear();
      this.runCleanup("expired");
    }
    return this.status();
  }

  disconnect(): TeachCaptureSnapshot {
    if (this.state === "active" || this.state === "paused") {
      this.state = "expired";
      this.pauseReason = undefined;
      this.secrets.clear();
      this.runCleanup("disconnect");
    }
    return this.status();
  }

  revoke(): TeachCaptureSnapshot {
    if (this.state !== "deleted") {
      this.state = "revoked";
      this.pauseReason = undefined;
      this.wipeData();
      this.runCleanup("revoked");
    }
    return this.status();
  }

  delete(): TeachCaptureSnapshot {
    this.state = "deleted";
    this.pauseReason = undefined;
    this.wipeData();
    this.runCleanup("deleted");
    return this.status();
  }

  private forgetSecret(placeholder: string): number {
    let removed = this.secrets.forgetPlaceholder(placeholder) ? 1 : 0;
    removed += removeMatching(this.gestures, (g) => g.valuePlaceholder === placeholder);
    removed += removeMatching(this.exchanges, (ex) => JSON.stringify(ex).includes(placeholder));
    return removed;
  }

  private forgetExchange(requestId: string): number {
    let removed = removeMatching(this.exchanges, (ex) => ex.requestId === requestId);
    removed += removeMatching(this.bindings, (b) => {
      if (b.requestId !== requestId) return false;
      this.bindingInputMeta.delete(b.id);
      return true;
    });
    this.extraInfoByRequest.delete(requestId);
    return removed;
  }

  private forgetGesture(gestureId: string): number {
    let removed = removeMatching(this.gestures, (g) => g.id === gestureId);
    removed += removeMatching(this.bindings, (b) => {
      if (b.gestureId !== gestureId) return false;
      this.bindingInputMeta.delete(b.id);
      return true;
    });
    removeMatching(this.typedNonSecrets, (t) => t.gestureId === gestureId);
    return removed;
  }

  /** Post-hoc forget (`capture_forget`) for the whole session or a single item. */
  forget(target: TeachCaptureForgetTarget): TeachCaptureForgetReceipt {
    if (target.scope === "session") {
      const removedCount = this.wipeData();
      this.state = "deleted";
      this.pauseReason = undefined;
      this.runCleanup("deleted");
      return { forgotten: true, scope: "session", removedCount };
    }
    if (!target.id) return { forgotten: true, scope: target.scope, removedCount: 0 };
    if (target.scope === "secret") {
      return { forgotten: true, scope: "secret", removedCount: this.forgetSecret(target.id) };
    }
    if (target.scope === "exchange") {
      return { forgotten: true, scope: "exchange", removedCount: this.forgetExchange(target.id) };
    }
    return { forgotten: true, scope: "gesture", removedCount: this.forgetGesture(target.id) };
  }

  private storeGestureValue(
    id: string,
    input: TeachGestureInput,
    timestamp: number,
  ): { value?: string; valuePlaceholder?: string; redacted: boolean } {
    if (input.value === undefined) return { redacted: false };
    const isSecret =
      input.secret === true ||
      (input.field?.name ? isSecretParamName(input.field.name) : false) ||
      looksLikeSecretValue(input.value);
    if (isSecret) {
      const placeholder = this.secrets.register(input.value);
      this.redactedCount++;
      return { value: placeholder, valuePlaceholder: placeholder, redacted: true };
    }
    const trimmed = input.value.trim();
    if (
      (input.kind === "fill" || input.kind === "select") &&
      trimmed.length >= 3 &&
      trimmed.length <= 64
    ) {
      this.typedNonSecrets.push({
        gestureId: id,
        value: trimmed,
        digest: sha256Short(trimmed.toLowerCase()),
        timestamp,
      });
    }
    return { value: input.value, redacted: false };
  }

  private checkGesturePause(
    input: TeachGestureInput,
    landmark: PageLandmark | undefined,
  ): RecordEventOutcome | undefined {
    if (input.url !== undefined && parseHttpOrigin(input.url) !== this.origin) {
      this.pause("unexpected_origin");
      return {
        accepted: false,
        reason: "unexpected_origin",
        paused: true,
        pauseReason: "unexpected_origin",
      };
    }
    const sensitive = classifySensitiveSurface(input.field, landmark);
    if (!sensitive) return undefined;
    if (input.value) {
      this.secrets.register(input.value);
      this.redactedCount++;
    }
    this.pause(sensitive);
    return { accepted: false, reason: sensitive, paused: true, pauseReason: sensitive };
  }

  /** Records a user gesture on the scoped tab, pausing on sensitive surfaces or origin drift. */
  recordGesture(input: TeachGestureInput): RecordEventOutcome {
    const blocked = this.guardEvent(input.tabId);
    if (blocked) return blocked;
    const landmark = buildLandmark(input.landmark);
    const paused = this.checkGesturePause(input, landmark);
    if (paused) return paused;
    const id = input.id ?? `g-${this.gestures.length + 1}`;
    const timestamp = input.timestamp ?? this.now();
    const stored = this.storeGestureValue(id, input, timestamp);
    this.gestures.push({
      id,
      kind: input.kind,
      timestamp,
      ...(input.url ? { url: this.secrets.scrubUrl(input.url).url } : {}),
      ...(landmark ? { landmark } : {}),
      ...(input.field?.name ? { fieldName: input.field.name } : {}),
      ...(stored.value !== undefined ? { value: stored.value } : {}),
      ...(stored.valuePlaceholder ? { valuePlaceholder: stored.valuePlaceholder } : {}),
      redacted: stored.redacted,
    });
    return { accepted: true, id };
  }

  private mergeExtraIntoExchange(
    input: TeachExtraInfoInput,
    scrubbed: ReturnType<SecretPlaceholderRegistry["scrubHeaders"]>,
  ): void {
    const exchange = this.exchanges.find((ex) => ex.requestId === input.requestId);
    if (!exchange) return;
    if (input.phase === "request") {
      exchange.requestHeaders = { ...exchange.requestHeaders, ...scrubbed.headers };
    } else {
      exchange.responseHeaders = { ...exchange.responseHeaders, ...scrubbed.headers };
    }
    if (scrubbed.hasCookies) exchange.hasCookies = true;
    if (scrubbed.hasSecrets) {
      exchange.hasSecretHeaders = true;
      exchange.redacted = true;
    }
  }

  /** Records `Network.requestWillBeSentExtraInfo` / `Network.responseReceivedExtraInfo` headers. */
  recordExtraInfo(input: TeachExtraInfoInput): RecordEventOutcome {
    const blocked = this.guardEvent(input.tabId);
    if (blocked) return blocked;
    const scrubbed = this.secrets.scrubHeaders(input.headers);
    if (scrubbed.hasCookies) this.hasCookies = true;
    if (scrubbed.hasSecrets) {
      this.hasSecretHeaders = true;
      this.redactedCount++;
    }
    const existing = this.extraInfoByRequest.get(input.requestId) ?? {};
    existing[input.phase] = scrubbed.headers;
    this.extraInfoByRequest.set(input.requestId, existing);
    this.mergeExtraIntoExchange(input, scrubbed);
    return { accepted: true, id: input.requestId };
  }

  private buildExchangeRecord(input: TeachExchangeInput): TeachExchangeRecord {
    const record = buildScrubbedExchange(
      this.secrets,
      input,
      this.extraInfoByRequest.get(input.requestId),
      this.now(),
    );
    if (record.hasCookies) this.hasCookies = true;
    if (record.hasSecretHeaders) this.hasSecretHeaders = true;
    if (record.redacted) this.redactedCount++;
    return record;
  }

  /** Records an observed network exchange and binds it to the triggering gesture if in window. */
  recordExchange(input: TeachExchangeInput): RecordEventOutcome {
    const blocked = this.guardEvent(input.tabId);
    if (blocked) return blocked;
    if (parseHttpOrigin(input.url) !== this.origin) {
      return { accepted: false, reason: "off_origin_ignored" };
    }
    const record = this.buildExchangeRecord(input);
    this.exchanges.push(record);
    this.bindExchangeToGesture(record, input.url);
    return { accepted: true, id: record.requestId };
  }

  private findCandidateParameters(rawUrl: string, timestamp: number): CandidateParameter[] {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return [];
    }
    const candidates: CandidateParameter[] = [];
    const seen = new Set<string>();
    const recentTyped = this.typedNonSecrets.filter(
      (entry) =>
        timestamp - entry.timestamp >= 0 && timestamp - entry.timestamp <= this.bindingWindowMs * 4,
    );
    for (const [paramName, paramValue] of parsed.searchParams.entries()) {
      if (isSecretParamName(paramName) || looksLikeSecretValue(paramValue)) continue;
      const lower = paramValue.trim().toLowerCase();
      const matched = recentTyped.find((entry) => entry.value.toLowerCase() === lower);
      if (matched && !seen.has(`q:${paramName}`)) {
        seen.add(`q:${paramName}`);
        candidates.push({
          name: paramName,
          location: "query",
          pathTemplate: parsed.pathname,
          valueLength: matched.value.length,
          gestureId: matched.gestureId,
          inputDigest: matched.digest,
          verified: false,
        });
      }
    }
    const segments = parsed.pathname.split("/");
    for (let i = 0; i < segments.length; i++) {
      const seg = decodeURIComponent(segments[i] ?? "")
        .trim()
        .toLowerCase();
      const matched = recentTyped.find((entry) => entry.value.toLowerCase() === seg);
      if (matched && !seen.has(`p:${i}`)) {
        seen.add(`p:${i}`);
        const templated = segments.slice();
        templated[i] = "{id}";
        candidates.push({
          name: "id",
          location: "path",
          pathTemplate: templated.join("/"),
          valueLength: matched.value.length,
          gestureId: matched.gestureId,
          inputDigest: matched.digest,
          verified: false,
        });
      }
    }
    return candidates;
  }

  private bindExchangeToGesture(record: TeachExchangeRecord, rawUrl: string): void {
    const trigger = [...this.gestures]
      .reverse()
      .find(
        (g) =>
          record.timestamp - g.timestamp >= 0 &&
          record.timestamp - g.timestamp <= this.bindingWindowMs,
      );
    if (!trigger) return;
    let parsed: URL;
    try {
      parsed = new URL(record.url);
    } catch {
      return;
    }
    const candidateParameters = this.findCandidateParameters(rawUrl, record.timestamp);
    const id = `b-${this.bindings.length + 1}`;
    this.bindings.push({
      id,
      provenance: "auto",
      gestureId: trigger.id,
      gestureKind: trigger.kind,
      ...(trigger.landmark ? { landmark: trigger.landmark } : {}),
      timestamp: record.timestamp,
      requestId: record.requestId,
      method: record.method,
      origin: parsed.origin,
      path: candidateParameters[0]?.pathTemplate ?? parsed.pathname,
      status: record.status,
      outcome: record.outcome,
      isWrite: record.isWrite,
      replayAllowed: !record.isWrite,
      requiresExplicitApproval: record.isWrite,
      candidateParameters,
      verified: false,
      reusable: false,
    });
    const primaryParam = candidateParameters[0];
    if (primaryParam) {
      this.bindingInputMeta.set(id, {
        inputDigest: primaryParam.inputDigest,
        responseDigest: record.responseDigest,
        responseKind: record.responseKind,
        responseKeys: record.responseKeys,
      });
    }
  }

  private probeFailure(
    binding: GestureRequestBinding,
    probe: TeachReadVerificationProbe,
  ): TeachReadVerificationResult["reason"] | undefined {
    if (binding.isWrite) return "write_replay_refused";
    const trimmed = probe.inputValue.trim();
    if (looksLikeSecretValue(trimmed) || this.secrets.containsRawSecret(trimmed)) {
      return "secret_input_excluded";
    }
    const meta = this.bindingInputMeta.get(binding.id);
    if (!meta || sha256Short(trimmed.toLowerCase()) === meta.inputDigest) return "input_unchanged";
    const responseErr = checkProbeResponse(binding, probe);
    if (responseErr) return responseErr;
    return checkShapeMatch(meta, responseShape(probe.json));
  }

  /** Verifies a read binding using a changed input before marking it reusable. */
  verifyRead(bindingId: string, probe: TeachReadVerificationProbe): TeachReadVerificationResult {
    const binding = this.bindings.find((b) => b.id === bindingId);
    if (!binding) return { reusable: false, verified: false, reason: "candidate_not_found" };
    const failure = this.probeFailure(binding, probe);
    if (failure) {
      binding.verificationReason = failure;
      return { reusable: false, verified: false, reason: failure };
    }
    binding.verified = true;
    binding.reusable = true;
    binding.verificationReason = "verified_changed_input";
    for (const param of binding.candidateParameters) param.verified = true;
    return { reusable: true, verified: true, reason: "verified_changed_input" };
  }

  private collectSuggestions(shouldSuggest: boolean): {
    suggestions: PassiveReadApiSuggestion[];
    droppedReason?: string;
  } {
    if (!shouldSuggest) return { suggestions: [] };
    const passiveExchanges: PassiveExchange[] = this.exchanges.map((ex) => ({
      method: ex.method,
      url: ex.url,
      status: ex.status,
      requestHeaders: ex.requestHeaders,
      responseHeaders: ex.responseHeaders,
      requestBody: ex.requestBody,
      json: ex.json,
    }));
    const suggested = suggestPassiveReadApis(
      {
        origin: this.origin,
        typedParams: this.typedNonSecrets.map((entry) => entry.value),
        exchanges: passiveExchanges,
        hasCookies: this.hasCookies,
        authenticated: this.hasSecretHeaders,
      },
      { enabled: true },
    );
    return { suggestions: suggested.suggestions, droppedReason: suggested.droppedReason };
  }

  /** Produces a review preview or (when `reviewed: true`) a sanitized export artifact. */
  exportSanitized(options: TeachCaptureExportOptions = {}): TeachCaptureExport {
    this.checkExpiry();
    const base = {
      provenance: "auto" as const,
      sessionId: this.id,
      tabId: this.tabId,
      origin: this.origin,
      startedAt: this.startedAt,
      durationMs: Math.max(0, this.now() - this.startedAt),
      redactedCount: this.redactedCount,
    };
    if (this.state === "revoked" || this.state === "deleted") {
      return {
        ...base,
        ok: false,
        reason: this.state,
        reviewed: false,
        exportReady: false,
        gestures: [],
        bindings: [],
        readCandidates: [],
        demonstratedWrites: [],
        secretPlaceholders: [],
        anonymousSuggestions: [],
      };
    }
    const { suggestions, droppedReason } = this.collectSuggestions(
      options.includeAnonymousSuggestions ?? this.passiveSuggest,
    );
    const reviewed = options.reviewed === true;
    const result: TeachCaptureExport = {
      ...base,
      ok: true,
      reviewed,
      exportReady: reviewed,
      gestures: this.gestures.map((g) => ({ ...g })),
      bindings: this.bindings.map((b) => ({ ...b })),
      readCandidates: this.bindings.filter((b) => !b.isWrite).map((b) => ({ ...b })),
      demonstratedWrites: this.bindings.filter((b) => b.isWrite).map((b) => ({ ...b })),
      secretPlaceholders: this.secrets.placeholders(),
      anonymousSuggestions: suggestions,
      ...(droppedReason ? { anonymousDroppedReason: droppedReason } : {}),
    };
    if (this.secrets.containsRawSecret(JSON.stringify(result))) {
      return {
        ...result,
        ok: false,
        reason: "secret_leak_blocked",
        exportReady: false,
        gestures: [],
        bindings: [],
        readCandidates: [],
        demonstratedWrites: [],
        anonymousSuggestions: [],
      };
    }
    return result;
  }
}

export function startTeachCapture(options: TeachCaptureOptions): TeachCaptureSession {
  return new TeachCaptureSession(options);
}

export function captureForget(
  session: TeachCaptureSession,
  target: TeachCaptureForgetTarget,
): TeachCaptureForgetReceipt {
  return session.forget(target);
}
