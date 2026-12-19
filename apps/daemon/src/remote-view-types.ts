// Shared remote-view types: tab/viewer shapes, hub dependencies, public state messages,
// errors, and the internal session record. Kept separate from the hub implementation so the
// hub, navigation helpers, and route stay under the repository's source size limits.
import type { BrowserTargetKey } from "@graft/protocol";
import type { HandoffCdpChannel, ResolvedHandoffTab } from "./tab-handoff.js";
import type { HandoffPauseGate } from "./tab-handoff-state.js";
import type { HandoffViewport } from "./tab-handoff-input.js";
import type { RemoteViewConfig, RemoteViewScope } from "./remote-view-config.js";
import type { RemoteViewScreencast } from "./remote-view-screencast.js";
import type { RemoteViewLeaseStore } from "./remote-view-lease.js";

export interface RemoteViewTab {
  tabId: number;
  title: string;
  url: string;
  active: boolean;
  browser?: string;
  profile?: string;
  /** Optional observed facts for type-specific handback postconditions. */
  account?: string;
  accounts?: readonly string[];
  confirmation?: string | boolean;
  text?: string;
}

export interface RemoteViewExpectations {
  requestId?: string;
  expectedUrl?: string;
  expectedOrigin?: string;
  kind?: string;
  expectedAccount?: string;
  confirmation?: string;
  actionLabel?: string;
}

export interface RemoteViewViewerSocket {
  send(text: string): boolean;
  close(code: number, reason: string): void;
  bufferedAmount(): number;
  isOpen(): boolean;
}

export interface AuthHandbackEvent {
  requestId: string;
  browser: string;
  hostname?: string;
}

export interface RemoteViewHubDeps {
  cdp: HandoffCdpChannel;
  /** Owning host name; a request bound to another host fails closed. */
  hostName?: string;
  resolveTarget(tabId: number, browser?: string): Promise<ResolvedHandoffTab>;
  listTabs(browser?: string): RemoteViewTab[];
  gate: HandoffPauseGate;
  config: RemoteViewConfig;
  leaseStore?: RemoteViewLeaseStore;
  /** Optional agent drain hook called after the gate pauses and before human input is accepted. */
  drain?: (targetKey: string, timeoutMs: number) => Promise<void>;
  /** Optional observed page/account facts for handback postconditions (tests or browser probe). */
  observe?: (
    session: Session,
    lease: import("./remote-view-lease.js").RemoteViewLease,
  ) => Promise<import("./remote-view-lease.js").LeaseObservedState | undefined>;
  onAuthHandback?: (event: AuthHandbackEvent) => void;
  now?: () => number;
  log?: (line: string) => void;
}

export interface RemoteViewCreated {
  sessionId: string;
  token: string;
  expiresAt: number;
  idleTimeoutMs: number;
  tabId: number;
  tabs: RemoteViewTab[];
  mode: "agent" | "user";
  epoch: string;
  targetGen: number;
  viewportGen: number;
  leaseHeld: boolean;
}

export interface RemoteViewStateMessage {
  type: "state";
  state: "waiting" | "live" | "browser-disconnected" | "locked";
  reason?: string;
  mode: "agent" | "user";
  paused: boolean;
  tabId: number;
  title: string;
  url: string;
  tabs: RemoteViewTab[];
  expiresAt: number;
  idleTimeoutMs: number;
  epoch: string;
  targetGen: number;
  viewportGen: number;
  draining: boolean;
}

export interface RemoteViewSessionSummary {
  sessionId: string;
  tabId: number;
  mode: "agent" | "user";
  paused: boolean;
  viewerConnected: boolean;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
}

export class RemoteViewError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface Session {
  id: string;
  subject: string;
  scopes: ReadonlySet<RemoteViewScope>;
  allowedTabs?: readonly number[];
  allowedProfiles?: readonly string[];
  tokenJti: string;
  browserClientId: string;
  target: BrowserTargetKey;
  chatId: string;
  title: string;
  url: string;
  expectedUrl?: string;
  expectedOrigin?: string;
  kind?: string;
  expectedAccount?: string;
  confirmation?: string;
  actionLabel?: string;
  requestId?: string;
  mode: "agent" | "user";
  pausedBySession: boolean;
  viewer: RemoteViewViewerSocket | null;
  viewport: HandoffViewport;
  cssViewport?: { width: number; height: number };
  screencast: RemoteViewScreencast;
  casting: boolean;
  switching: boolean;
  draining: boolean;
  locked: boolean;
  targetGen: number;
  viewportGen: number;
  frameSeq: number;
  lastSeq: number;
  pump: ReturnType<typeof setInterval> | undefined;
  createdAt: number;
  lastActivityAt: number;
  expiresAt: number;
}

export type StateOverride = "browser-disconnected" | "locked";
