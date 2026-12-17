import { compileUrlPattern, isRecord } from "./xray-config.js";
import { extractXrayRecords } from "./xray-overlay.js";
import type {
  XrayCdpEvent,
  XrayCdpSource,
  XrayConfig,
  XrayEnrichmentSource,
  XrayInspection,
  XrayInspectorOptions,
  XrayOverlaySettings,
  XrayRecord,
  XrayRule,
  XrayStatus,
} from "./xray-types.js";

interface Waiter {
  resolve: (record: XrayRecord) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface CompiledRule {
  rule: XrayRule;
  patterns: RegExp[];
}

/**
 * Attach read-only to `Network.responseReceived`, fetch bodies that Chrome has
 * already received, and emit configured field records. No request is replayed.
 */
export class XrayInspector {
  private readonly cdp: XrayCdpSource;
  private readonly config: XrayConfig;
  private readonly compiled: CompiledRule[];
  private readonly enrichment: XrayEnrichmentSource | undefined;
  private readonly options: XrayInspectorOptions;
  private readonly clock: () => number;
  private readonly maxBodyBytes: number;
  private readonly maxSeen: number;
  private readonly detachers: Array<() => void> = [];
  private readonly seen = new Set<string>();
  private readonly waiters: Waiter[] = [];
  private unclaimed: XrayRecord[] = [];
  private attached = false;
  private counters: XrayStatus = {
    attached: false,
    matched: 0,
    inspected: 0,
    records: 0,
    skipped: 0,
    lastError: null,
  };

  constructor(options: XrayInspectorOptions) {
    this.options = options;
    this.cdp = options.cdp;
    this.config = options.config;
    this.enrichment = options.enrichment;
    this.clock = options.now ?? (() => Date.now());
    this.maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
    this.maxSeen = options.maxSeen ?? 2_000;
    this.compiled = options.config.rules
      .filter((rule) => rule.enabled)
      .map((rule) => ({ rule, patterns: rule.match.map((pattern) => compileUrlPattern(pattern)) }));
  }

  get isAttached(): boolean {
    return this.attached;
  }

  status(): XrayStatus {
    return { ...this.counters, attached: this.attached };
  }

  async attach(): Promise<void> {
    if (this.attached) return;
    await this.cdp.send("Network.enable", {});
    this.detachers.push(
      this.cdp.on("Network.responseReceived", (event) => {
        void this.handleResponse(event).catch((error: unknown) => {
          this.fail(error);
        });
      }),
    );
    this.attached = true;
    this.counters.attached = true;
  }

  private fail(error: unknown): void {
    const wrapped = error instanceof Error ? error : new Error(String(error));
    this.counters.lastError = wrapped.message;
    try {
      this.options.onError?.(wrapped);
    } catch {
      // A reporting callback must never break inspection.
    }
  }

  private async readBody(requestId: string): Promise<string | null> {
    try {
      const result = await this.cdp.send<{ body?: string; base64Encoded?: boolean }>(
        "Network.getResponseBody",
        { requestId },
        this.options.timeoutMs ?? 8_000,
      );
      const raw = typeof result.body === "string" ? result.body : "";
      return result.base64Encoded === true ? Buffer.from(raw, "base64").toString("utf8") : raw;
    } catch (error) {
      this.counters.skipped += 1;
      this.fail(error);
      return null;
    }
  }

  private async emitRecords(
    requestId: string,
    url: string,
    mimeType: string,
    matched: CompiledRule[],
    body: unknown,
    status: number | null,
    receivedAt: string,
  ): Promise<void> {
    const records: XrayRecord[] = [];
    for (const entry of matched) {
      records.push(
        ...extractXrayRecords(
          {
            body,
            url,
            requestId,
            status,
            receivedAt,
            ...(this.enrichment ? { enrichment: this.enrichment } : {}),
          },
          entry.rule,
        ),
      );
    }
    this.counters.inspected += 1;
    if (records.length === 0) return;
    this.counters.records += records.length;
    const inspection: XrayInspection = {
      requestId,
      url,
      mimeType,
      ruleIds: matched.map((entry) => entry.rule.id),
      records,
      at: receivedAt,
    };
    if (this.options.onInspection) {
      try {
        await this.options.onInspection(inspection);
      } catch (error) {
        this.fail(error);
      }
    }
    for (const record of records) {
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      } else {
        this.unclaimed.push(record);
        if (this.unclaimed.length > 50) this.unclaimed.shift();
      }
      if (this.options.onRecord) {
        try {
          await this.options.onRecord(record);
        } catch (error) {
          this.fail(error);
        }
      }
    }
  }

  private matchedEvent(event: XrayCdpEvent): {
    requestId: string;
    url: string;
    mimeType: string;
    resourceType: string;
    response: Record<string, unknown>;
    matched: CompiledRule[];
  } | null {
    const requestId = typeof event.params.requestId === "string" ? event.params.requestId : "";
    if (requestId === "" || this.seen.has(requestId)) return null;
    const response = event.params.response;
    if (!isRecord(response)) return null;
    const url = typeof response.url === "string" ? response.url : "";
    if (url === "") return null;
    const mimeType = typeof response.mimeType === "string" ? response.mimeType : "";
    const resourceType = typeof event.params.type === "string" ? event.params.type : "";
    const matched = this.compiled.filter((entry) =>
      entry.patterns.some((pattern) => pattern.test(url)),
    );
    if (matched.length === 0) return null;
    this.counters.matched += 1;
    return { requestId, url, mimeType, resourceType, response, matched };
  }

  private isJsonResponse(mimeType: string, resourceType: string): boolean {
    return (
      mimeType.toLowerCase().includes("json") ||
      mimeType === "" ||
      resourceType === "XHR" ||
      resourceType === "Fetch"
    );
  }

  private parseJson(text: string): { ok: boolean; value: unknown } {
    if (Buffer.byteLength(text, "utf8") > this.maxBodyBytes) {
      this.counters.skipped += 1;
      this.counters.lastError = `Response body exceeds ${this.maxBodyBytes} bytes`;
      return { ok: false, value: null };
    }
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch {
      this.counters.skipped += 1;
      return { ok: false, value: null };
    }
  }

  private async handleResponse(event: XrayCdpEvent): Promise<void> {
    const found = this.matchedEvent(event);
    if (!found) return;
    if (!this.isJsonResponse(found.mimeType, found.resourceType)) {
      this.counters.skipped += 1;
      return;
    }
    this.remember(found.requestId);
    const text = await this.readBody(found.requestId);
    if (text === null) return;
    const parsed = this.parseJson(text);
    if (!parsed.ok) return;
    const receivedAt = new Date(this.clock()).toISOString();
    const status = typeof found.response.status === "number" ? found.response.status : null;
    await this.emitRecords(
      found.requestId,
      found.url,
      found.mimeType,
      found.matched,
      parsed.value,
      status,
      receivedAt,
    );
  }

  private remember(requestId: string): void {
    this.seen.add(requestId);
    if (this.seen.size <= this.maxSeen) return;
    const oldest = this.seen.keys().next().value;
    if (typeof oldest === "string") this.seen.delete(oldest);
  }

  /** Resolve with the next record, or one that arrived before this call. */
  waitForRecord(timeoutMs = 30_000): Promise<XrayRecord> {
    const existing = this.unclaimed.shift();
    if (existing) return Promise.resolve(existing);
    return new Promise<XrayRecord>((resolveWait, rejectWait) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) this.waiters.splice(index, 1);
        rejectWait(new Error(`No matching x-ray response within ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      this.waiters.push({ resolve: resolveWait, reject: rejectWait, timer });
    });
  }

  detach(): void {
    for (const detach of this.detachers.splice(0)) detach();
    this.attached = false;
    this.counters.attached = false;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("X-ray inspector detached"));
    }
  }

  /** The effective overlay settings, including the configured title. */
  overlaySettings(): XrayOverlaySettings {
    return { ...this.config.overlay };
  }
}
