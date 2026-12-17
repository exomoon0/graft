export type XrayPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface XrayFieldSelector {
  /** Dot path with optional `[n]` and `[*]` segments, or a `$.` JSONPath prefix. */
  path: string;
  /** Display label; defaults to the selector path. */
  label: string;
}

export interface XrayRule {
  id: string;
  /** Full-URL patterns; `*` matches any run of characters. */
  match: string[];
  fields: XrayFieldSelector[];
  /** Dot path to the row array. Auto-detects common envelopes when omitted. */
  rows?: string;
  /** Dot path to the entity key inside each row. */
  entity?: string;
  /** Rule-specific enrichment file, overriding the top-level file. */
  enrichment?: string;
  enabled: boolean;
}

export interface XrayOverlaySettings {
  title: string;
  position: XrayPosition;
  maxRows: number;
  enabled: boolean;
}

export interface XrayConfig {
  version: 1;
  rules: XrayRule[];
  /** Enrichment JSON file path, resolved against the config file directory. */
  enrichment?: string;
  overlay: XrayOverlaySettings;
}

export interface LoadedXrayConfig {
  config: XrayConfig;
  path: string;
}

export interface XrayRecord {
  ruleId: string;
  url: string;
  requestId: string;
  status: number | null;
  receivedAt: string;
  entityId: string | null;
  fields: Record<string, unknown>;
  tags: string[];
  enrichment: Record<string, unknown>;
}

export interface XrayInspection {
  requestId: string;
  url: string;
  mimeType: string;
  ruleIds: string[];
  records: XrayRecord[];
  at: string;
}

export interface XrayStatus {
  attached: boolean;
  matched: number;
  inspected: number;
  records: number;
  skipped: number;
  lastError: string | null;
}

export interface XrayOverlayRow {
  ruleId: string;
  entityId: string | null;
  url: string;
  fields: Array<{ label: string; value: string }>;
  tags: string[];
  status: number | null;
  receivedAt: string;
}

export interface XrayOverlayModel {
  title: string;
  position: XrayPosition;
  rows: XrayOverlayRow[];
  total: number;
  generatedAt: string;
}

export interface XrayCdpEvent {
  method: string;
  params: Record<string, unknown>;
}

/** Minimal CDP surface; a CDP connection object satisfies it. */
export interface XrayCdpSource {
  on(method: string, handler: (event: XrayCdpEvent) => void): () => void;
  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

export type XrayEnrichmentValue = string | string[] | Record<string, unknown>;

export type XrayEnrichmentSource =
  | Record<string, XrayEnrichmentValue>
  | ((entityId: string, rule: XrayRule) => XrayEnrichmentValue | null | undefined);

export interface XrayInspectorOptions {
  cdp: XrayCdpSource;
  config: XrayConfig;
  enrichment?: XrayEnrichmentSource;
  onRecord?: (record: XrayRecord) => void | Promise<void>;
  onInspection?: (inspection: XrayInspection) => void | Promise<void>;
  onError?: (error: Error) => void;
  now?: () => number;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxSeen?: number;
}

export interface XrayEvaluateTarget {
  evaluate<T = unknown>(expression: string): Promise<T>;
}

export interface PathRead {
  found: boolean;
  value: unknown;
}

export interface NormalisedEnrichment {
  tags: string[];
  extras: Record<string, unknown>;
}

export type XrayExportFormat = "json" | "ndjson" | "csv";

export class XrayConfigError extends Error {
  override readonly name = "XrayConfigError";
}

export class XraySelectorError extends Error {
  override readonly name = "XraySelectorError";
}
