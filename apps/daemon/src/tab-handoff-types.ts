// Shared hand-off relay shapes, split out so the relay and unified auth card stay compact.
import type { WebSocket } from "ws";
import type { BrowserTargetKey } from "@graft/protocol";
import type { HandoffPublicBase } from "./handoff-public-url.js";
import type { HandoffGateState, HandoffTicket } from "./tab-handoff-state.js";
import type { HandoffViewport } from "./tab-handoff-input.js";
import type {
  HandoffFocusSpec,
  HandoffInputScope,
  HandoffOutcome,
  HandoffResolvedFocus,
} from "./handoff-focus.js";

/** The DevTools channel the relay rides: the tab's own browser, over the browser socket. */
export interface HandoffCdpChannel {
  bind(target: BrowserTargetKey): void;
  release(target: BrowserTargetKey): void;
  command(
    target: BrowserTargetKey,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown>;
  fire(target: BrowserTargetKey, method: string, params: Record<string, unknown>): void;
  onEvent(
    handler: (
      clientInstanceId: string,
      tabId: number,
      method: string,
      params: Record<string, unknown>,
      sessionId?: unknown,
    ) => void,
  ): () => void;
  connected(target: BrowserTargetKey): boolean;
}

export interface ResolvedHandoffTab {
  target: BrowserTargetKey;
  chatId: string;
  title?: string;
  url?: string;
}

/** The waiting HumanRequest a relay session belongs to, when it is an auth fallback view. */
export interface HandoffRequestBinding {
  id: string;
  kind: "auth";
  expectedAccount?: string;
}

/** Spawns the ephemeral public tunnel for a loopback URL; resolves once its public URL is known. */
export type TunnelSpawner = (url: string) => Promise<{ publicUrl: string; stop(): void }>;

export interface TabHandoffDeps {
  cdp: HandoffCdpChannel;
  resolveTarget(tabId: number, browser?: string): Promise<ResolvedHandoffTab>;
  now?: () => number;
  spawnTunnel?: TunnelSpawner;
  dataDirectory?: string;
  publicUrl?: string;
  /** Reconnect grace after a viewer socket drops; 0 ends immediately. */
  reconnectGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Overrides the tailnet-derived default bind (tests). */
  defaultBind?: string;
  /** Optional lifecycle hook dispatcher override (tests). */
  hook?: import("./handoff-hook.js").HandoffHookDispatcher;
}

export interface HandoffSummary {
  id: string;
  tabId: number;
  title: string;
  url: string;
  state: HandoffGateState;
  viewerConnected: boolean;
  startedAt: number;
  expiresAt: number;
  /** Present for unified auth hand-off sessions. */
  kind?: "auth";
  site?: string;
  account?: string;
  focused?: boolean;
  inputScope?: HandoffInputScope;
  ownerId?: string;
  revision?: number;
  verificationRequired?: true;
  approved?: false;
}

export interface Session {
  id: string;
  ownerId?: string;
  target: BrowserTargetKey;
  chatId: string;
  title: string;
  sourceUrl?: string;
  /** Auth request this relay view belongs to; its lease verifies the request on handback. */
  request?: HandoffRequestBinding;
  handbackPending?: boolean;
  doneRequested?: boolean;
  cancelRequested?: boolean;
  revokeRequested?: boolean;
  /** Monotonic state revision for deterministic reconnect resync and stale event rejection. */
  revision: number;
  /** Highest client-supplied event sequence processed for this session (duplicate/late guard). */
  lastClientSeq: number;
  ticket: HandoffTicket;
  startedAt: number;
  bind: string;
  viewer: WebSocket | null;
  viewerCookie: string;
  reconnectGraceMs: number;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  graceUntil: number | undefined;
  publicUrl?: string;
  viewport: HandoffViewport;
  cssViewport?: { width: number; height: number };
  lastFrame?: Record<string, unknown>;
  casting: boolean;
  ended: boolean;
  tunnel?: { publicUrl: string; stop(): void };
  tunnelError?: string;
  focus?: HandoffFocusSpec;
  resolvedFocus?: HandoffResolvedFocus;
  outcome?: HandoffOutcome;
}

export interface RelayServer {
  http: ReturnType<typeof import("node:http").createServer>;
  sockets: import("ws").WebSocketServer;
  bind: string;
  port: number;
}

/** One unified auth hand-off link: one card, two choices, single-use action token. */
export interface UnifiedRelaySession {
  requestId: string;
  token: string;
  url: string;
  site: string;
  account: string;
  title: string;
  destTabId: number;
  destProfile: string;
  startedAt: number;
  expiresAt: number;
  bind: string;
  publicUrl?: string;
  viewerCookie: string;
  reconnectGraceMs: number;
  actionPending: boolean;
  actionTaken: boolean;
  ended: boolean;
}

export type PublicBase = HandoffPublicBase;
