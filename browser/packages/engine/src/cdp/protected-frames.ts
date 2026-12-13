// Protected-frame CDP redaction (Tier 1 #6): restricted child frames (password
// managers, OAuth/auth embeds, payment vaults, extension/browser-internal frames) must
// not leak their contents into the agent-visible CDP event stream. This module classifies
// frames and filters events by mode:
//
//   forward  - events pass unchanged (the pre-redaction behaviour; opt-in only)
//   suppress - events from a protected frame are dropped, silently
//   retract  - dropped, and a frame navigating into a protected URL emits one synthetic
//              Page.frameDetached so subscribers can remove what they already saw
//   restore  - retract, plus the frame navigating back out re-announces itself with its
//              real Page.frameNavigated so subscribers can re-adopt it
//
// The main frame is never protected by host heuristics (a top-level sign-in or checkout
// page is the page the user asked to drive); scheme-based protection (extension and
// browser-internal URLs) applies to any frame. Events carrying no frame identity pass:
// classification needs a frameId/url, and unattributed events keep their existing limits.

export type ProtectedFrameMode = "forward" | "suppress" | "retract" | "restore";
export type ProtectedFrameKind =
  | "extension"
  | "browser-internal"
  | "password-manager"
  | "oauth"
  | "payment";

export interface FrameClassification {
  protected: boolean;
  kind?: ProtectedFrameKind;
  reason?: string;
}

const VALID_MODES: readonly ProtectedFrameMode[] = ["forward", "suppress", "retract", "restore"];

export function isProtectedFrameMode(value: unknown): value is ProtectedFrameMode {
  return typeof value === "string" && (VALID_MODES as readonly string[]).includes(value);
}

const PASSWORD_MANAGER_HOSTS = [
  "1password.com",
  "bitwarden.com",
  "dashlane.com",
  "lastpass.com",
  "keeper.io",
  "keepersecurity.com",
  "proton.me",
  "pass.proton.me",
  "nordpass.com",
  "enpass.io",
];
const PAYMENT_HOSTS = [
  "stripe.com",
  "checkout.stripe.com",
  "js.stripe.com",
  "paypal.com",
  "braintreepayments.com",
  "adyen.com",
  "checkout.adyen.com",
  "klarna.com",
  "checkout.klarna.com",
  "squareup.com",
  "checkout.squareweb.com",
];
const OAUTH_HOSTS = [
  "accounts.google.com",
  "login.microsoftonline.com",
  "appleid.apple.com",
  "auth.openid.org",
];
const OAUTH_SUBDOMAIN_PREFIXES = ["auth.", "login.", "sso.", "idp.", "identity.", "accounts."];
const PAYMENT_SUBDOMAIN_HINTS = ["payment", "checkout", "secure-pay"];

function hostIs(host: string, list: readonly string[]): boolean {
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

function labelHas(host: string, hints: readonly string[]): boolean {
  return host.split(".").some((label) => hints.some((hint) => label.includes(hint)));
}

/** Classifies one frame URL. `isChild` is false for the tab's main frame. */
export function classifyFrame(input: {
  url?: string | null;
  isChild?: boolean;
  name?: string | null;
}): FrameClassification {
  const url = String(input.url ?? "").trim();
  if (!url || url === "about:blank") return { protected: false };
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { protected: false };
  }
  const scheme = parsed.protocol.toLowerCase();
  if (scheme === "chrome-extension:" || scheme === "moz-extension:")
    return { protected: true, kind: "extension", reason: "extension frame" };
  if (
    scheme === "chrome:" ||
    scheme === "chrome-devtools:" ||
    scheme === "devtools:" ||
    scheme === "edge:" ||
    scheme === "about:" ||
    scheme === "view-source:"
  )
    return { protected: true, kind: "browser-internal", reason: "browser-internal frame" };
  if (scheme !== "http:" && scheme !== "https:") return { protected: false };
  // Host heuristics protect child frames only: a top-level page is the user's page.
  if (!input.isChild) return { protected: false };
  const host = parsed.hostname.toLowerCase();
  if (hostIs(host, PASSWORD_MANAGER_HOSTS))
    return { protected: true, kind: "password-manager", reason: "password-manager host" };
  if (hostIs(host, PAYMENT_HOSTS) || labelHas(host, PAYMENT_SUBDOMAIN_HINTS))
    return { protected: true, kind: "payment", reason: "payment host" };
  const path = parsed.pathname.toLowerCase();
  if (
    hostIs(host, OAUTH_HOSTS) ||
    OAUTH_SUBDOMAIN_PREFIXES.some((prefix) => host.startsWith(prefix)) ||
    /\/(oauth2?|authorize|ssologin|saml)(\/|$)/.test(path)
  )
    return { protected: true, kind: "oauth", reason: "oauth/auth host" };
  const name = String(input.name ?? "").toLowerCase();
  if (name && /(1password|bitwarden|dashlane|lastpass|password-manager)/.test(name))
    return { protected: true, kind: "password-manager", reason: "password-manager frame name" };
  return { protected: false };
}

export interface CdpEventLike {
  method: string;
  params: Record<string, unknown>;
}

interface TrackedFrame {
  url: string;
  protected: boolean;
  kind?: ProtectedFrameKind;
}

function frameIdOf(params: Record<string, unknown>): string | undefined {
  if (typeof params.frameId === "string") return params.frameId;
  const frame = params.frame as { id?: unknown } | undefined;
  if (frame && typeof frame.id === "string") return frame.id;
  const context = params.context as { auxData?: { frameId?: unknown } } | undefined;
  if (context?.auxData && typeof context.auxData.frameId === "string") return context.auxData.frameId;
  return undefined;
}

function frameUrlOf(params: Record<string, unknown>): { url?: string; parentId?: string } {
  const frame = params.frame as { url?: unknown; parentId?: unknown } | undefined;
  return {
    ...(frame && typeof frame.url === "string" ? { url: frame.url } : {}),
    ...(frame && typeof frame.parentId === "string" ? { parentId: frame.parentId } : {}),
  };
}

/**
 * Stateful per-tab redactor. Feed every agent-visible CDP event through `handle` and
 * publish what it returns (possibly a synthetic detach/restore instead of the original).
 */
export class ProtectedFrameRedactor {
  private mode: ProtectedFrameMode;
  private readonly frames = new Map<string, TrackedFrame>();
  private mainFrameId: string | undefined;

  constructor(mode: ProtectedFrameMode = "suppress") {
    this.mode = mode;
  }

  get currentMode(): ProtectedFrameMode {
    return this.mode;
  }

  setMode(mode: ProtectedFrameMode): void {
    this.mode = mode;
  }

  /** Whether a tracked frame is currently classified protected, for tests/diagnostics. */
  isProtected(frameId: string): boolean {
    return this.frames.get(frameId)?.protected === true;
  }

  forget(): void {
    this.frames.clear();
    this.mainFrameId = undefined;
  }

  handle(event: CdpEventLike): CdpEventLike[] {
    const { method, params } = event;
    if (method === "Page.frameNavigated") return this.onNavigated(event);
    const frameId = frameIdOf(params);
    if (method === "Page.frameDetached") {
      const was = frameId ? this.frames.get(frameId) : undefined;
      if (frameId) this.frames.delete(frameId);
      // Retract/restore already sent a synthetic detach; the real one would double it.
      if (was?.protected && this.mode !== "forward") return [];
      return [event];
    }
    if (!frameId) return [event];
    const tracked = this.frames.get(frameId);
    if (!tracked?.protected) return [event];
    return this.mode === "forward" ? [event] : [];
  }

  private onNavigated(event: CdpEventLike): CdpEventLike[] {
    const { params } = event;
    const frame = params.frame as
      | { id?: unknown; url?: unknown; parentId?: unknown }
      | undefined;
    const frameId = typeof frame?.id === "string" ? frame.id : undefined;
    if (!frameId) return [event];
    const url = typeof frame?.url === "string" ? frame.url : "";
    const parentId = typeof frame?.parentId === "string" ? frame.parentId : undefined;
    if (!parentId && this.mainFrameId === undefined) this.mainFrameId = frameId;
    const isChild = parentId !== undefined || frameId !== this.mainFrameId;
    const verdict = classifyFrame({ url, isChild });
    const before = this.frames.get(frameId);
    this.frames.set(frameId, {
      url,
      protected: verdict.protected,
      ...(verdict.kind ? { kind: verdict.kind } : {}),
    });
    if (!verdict.protected) {
      // Restore mode: the exit navigation itself is the re-announcement.
      return [event];
    }
    if (this.mode === "forward") return [event];
    if (this.mode === "suppress") return [];
    // retract | restore: one synthetic detach on entering protected territory.
    if (before?.protected) return [];
    return [
      {
        method: "Page.frameDetached",
        params: { frameId, reason: "protected-frame", kind: verdict.kind ?? "protected" },
      },
    ];
  }
}

let defaultMode: ProtectedFrameMode = "suppress";
const tabRedactors = new Map<number, ProtectedFrameRedactor>();

export function protectedFrameMode(): ProtectedFrameMode {
  return defaultMode;
}

export function setProtectedFrameMode(mode: ProtectedFrameMode): void {
  defaultMode = mode;
  for (const redactor of tabRedactors.values()) redactor.setMode(mode);
}

export function redactorForTab(tabId: number): ProtectedFrameRedactor {
  let redactor = tabRedactors.get(tabId);
  if (!redactor) {
    redactor = new ProtectedFrameRedactor(defaultMode);
    tabRedactors.set(tabId, redactor);
  }
  return redactor;
}

export function forgetProtectedFrames(tabId: number): void {
  tabRedactors.delete(tabId);
}
