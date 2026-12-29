// Hand-off handle shape and URL/address helpers, split out to keep the relay module compact.
import { validateHandoffBind, type HandoffBind } from "./tab-handoff-bind.js";
import type { HandoffFocusSpec, HandoffInputScope, HandoffResolvedFocus } from "./handoff-focus.js";

export interface HandoffHandle {
  id: string;
  tabId: number;
  title: string;
  url: string;
  expiresAt: number;
  ttlSeconds: number;
  bind: string;
  target: import("@graft/protocol").BrowserTargetKey;
  publicUrl?: string;
  reconnectGraceMs?: number;
  tunnel?: string;
  tunnelError?: string;
  focused?: boolean;
  inputScope?: HandoffInputScope;
  autoCloseMs?: number;
  revokePath?: string;
  verificationRequired: true;
  approved: false;
}

export interface HandoffSessionView {
  id: string;
  tabId: number;
  title: string;
  target: import("@graft/protocol").BrowserTargetKey;
  startedAt: number;
  ticket: { token: string; expiresAt: number };
  bind: string;
  publicUrl?: string;
  reconnectGraceMs: number;
  tunnel?: { publicUrl: string };
  tunnelError?: string;
  focus?: HandoffFocusSpec;
  resolvedFocus?: HandoffResolvedFocus;
}

export function serverBase(server: { port: number }, displayBind: string): string {
  const host = displayBind === "::1" ? "[::1]" : displayBind;
  return `http://${host}:${server.port}`;
}

function focusHandleFields(session: HandoffSessionView): Partial<HandoffHandle> {
  const inputScope = session.resolvedFocus?.inputScope ?? session.focus?.inputScope;
  return {
    ...(session.focus ? { focused: true } : {}),
    ...(inputScope ? { inputScope } : {}),
    ...(session.focus?.autoCloseMs !== undefined ? { autoCloseMs: session.focus.autoCloseMs } : {}),
  };
}

export function handleOf(session: HandoffSessionView, loopbackUrl: string): HandoffHandle {
  const base = session.tunnel?.publicUrl ?? session.publicUrl;
  return {
    id: session.id,
    tabId: session.tabId,
    title: session.title,
    url: base ? `${base}/handoff/${session.ticket.token}` : loopbackUrl,
    expiresAt: session.ticket.expiresAt,
    ttlSeconds: Math.max(0, Math.round((session.ticket.expiresAt - session.startedAt) / 1000)),
    bind: session.bind,
    target: session.target,
    ...(session.publicUrl ? { publicUrl: session.publicUrl } : {}),
    reconnectGraceMs: session.reconnectGraceMs,
    ...(session.tunnel ? { tunnel: session.tunnel.publicUrl } : {}),
    ...(session.tunnelError ? { tunnelError: session.tunnelError } : {}),
    ...focusHandleFields(session),
    revokePath: `/handoff/${session.ticket.token}/revoke`,
    verificationRequired: true,
    approved: false,
  };
}

export function requestedBind(address: string | undefined): HandoffBind {
  return validateHandoffBind(address);
}
