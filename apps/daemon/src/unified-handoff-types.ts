// Shared shapes for the unified auth hand-off: one single-use link whose card offers an
// active-session carryover approval or a manual live sign-in. Internal session data stays in
// the daemon; these are the redacted card/receipt views only.
export type UnifiedHandoffStatus =
  "awaiting" | "working" | "verified" | "fallback" | "manual" | "error" | "cancelled";

export type UnifiedHandoffChoice = "use-active" | "manual";

export interface UnifiedHandoffSourceState {
  available: boolean;
  activeAccount?: string;
  mismatch?: boolean;
  message?: string;
  detail?: string;
}

export interface UnifiedHandoffCardState {
  id: string;
  requestId: string;
  site: string;
  account: string;
  status: UnifiedHandoffStatus;
  sourceAvailable: boolean;
  sourceActiveAccount?: string;
  mismatch: boolean;
  mismatchMessage?: string;
  message: string;
  detail?: string;
  fallbackReason?: string;
  manualUrl?: string;
  requestPath?: string;
  error?: string;
}

export interface UnifiedHandoffStartInput {
  requestId: string;
  kind: "auth";
  site: string;
  account: string;
  expiresAt: number;
  tabId?: number;
  browser?: string;
  sourceProfile?: string;
  bind?: string;
  publicUrl?: string;
  reconnectGraceSeconds?: number;
}

export interface UnifiedHandoffPrepared {
  site: string;
  account: string;
  destProfile: string;
  destProfileName?: string;
  destTabId: number;
  destUrl: string;
  message: string;
  source: UnifiedHandoffSourceState;
}

export interface UnifiedHandoffActionOutcome {
  ok: boolean;
  state: UnifiedHandoffCardState;
  redirect?: string;
  error?: string;
}

/** Daemon-side delegate the hand-off relay calls for unified auth sessions. */
export interface UnifiedHandoffBridge {
  start(input: UnifiedHandoffStartInput): Promise<UnifiedHandoffPrepared>;
  state(requestId: string): Promise<UnifiedHandoffCardState>;
  choose(requestId: string, action: UnifiedHandoffChoice): Promise<UnifiedHandoffActionOutcome>;
  stop(requestId: string): Promise<void> | void;
}
