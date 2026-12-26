// Notification-first hand-offs: the presentation choice and the pure reason classifier shared by
// the background hand-off path, the extension popup and the desktop notification. Kept free of
// Chrome APIs so the rules stay unit-testable and every surface gives the same plain reason.

export const HANDOFF_MODES = ["notify", "focus", "quiet"] as const;
export type HandoffMode = (typeof HANDOFF_MODES)[number];
export const DEFAULT_HANDOFF_MODE: HandoffMode = "notify";
export const HANDOFF_MODE_KEY = "graftHandoffMode";
export const HANDOFF_NOTIFICATIONS_KEY = "graftHandoffNotifications";
export const DEFAULT_HANDOFF_NOTIFICATIONS = true;

export function isHandoffMode(value: unknown): value is HandoffMode {
  return value === "notify" || value === "focus" || value === "quiet";
}

export function handoffModeFromStored(value: unknown): HandoffMode {
  return isHandoffMode(value) ? value : DEFAULT_HANDOFF_MODE;
}

export function handoffNotificationsFromStored(value: unknown): boolean {
  return value !== false && value !== "off";
}

/** What a pause is actually waiting for. `handoff` is an ordinary agent ask. */
export type HandoffCategory =
  | "connection_recovery"
  | "optional_login"
  | "genuine_sign_in"
  | "consent"
  | "protected_action"
  | "handoff";

export interface HandoffPageSignals {
  /** A visible password field (not merely an email or username box). */
  passwordField?: boolean;
  /** A visible email/username field, even when no password field exists. */
  emailField?: boolean;
  /** The page is actually a sign-in wall (login URL/title/form), not a newsletter box. */
  loginWall?: boolean;
  /** The page offers a guest/skip/continue-without-account path. */
  guestOption?: boolean;
  /** A consent / cookie / privacy prompt. */
  consent?: boolean;
  /** A visible human-verification widget. */
  captcha?: boolean;
  /** A passkey/device approval prompt. */
  passkey?: boolean;
  /** A payment/transfer review action. */
  paymentConfirmation?: boolean;
  /** An explicit sign-in flow already verified the page is a genuine sign-in wall. */
  verifiedSignIn?: boolean;
}

export interface HandoffSignals {
  kind?: string | null | undefined;
  actionLabel?: string | null | undefined;
  order?: unknown;
  confirmation?: string | null | undefined;
  message?: string | null | undefined;
  debuggerDetached?: boolean;
  connectionIssue?: boolean;
  page?: HandoffPageSignals | undefined;
}

/**
 * Classify what a hand-off is really about. A debugger detach or another extension frame alone is
 * connection recovery, never sign-in: it becomes a sign-in request only after an explicit sign-in
 * flow verified a real password wall (or the agent asked for `kind: "auth"`).
 */
export function classifyHandoffCategory(signals: HandoffSignals): HandoffCategory {
  const page = signals.page;
  if (
    signals.kind === "cliff-edge" ||
    signals.actionLabel ||
    signals.order !== undefined ||
    signals.confirmation ||
    page?.passkey ||
    page?.paymentConfirmation
  )
    return "protected_action";
  if (signals.kind === "captcha" || page?.captcha) return "protected_action";
  if ((signals.connectionIssue || signals.debuggerDetached) && !page?.verifiedSignIn)
    return "connection_recovery";
  if (page?.consent) return "consent";
  if (page?.passwordField && page.loginWall !== false) return "genuine_sign_in";
  if (page?.verifiedSignIn) return "genuine_sign_in";
  if (page && (page.emailField || page.guestOption) && !page.passwordField) return "optional_login";
  if (signals.kind === "auth") return "genuine_sign_in";
  return "handoff";
}

/** Login-looking pages: an email-only box is optional login, a password wall is genuine sign-in. */
export function classifyLoginBarrier(input: {
  passwordField: boolean;
  emailField: boolean;
  loginWall: boolean;
  guestOption?: boolean;
}): "genuine_sign_in" | "optional_login" | "none" {
  if (input.passwordField && input.loginWall) return "genuine_sign_in";
  if (input.emailField || input.guestOption) return "optional_login";
  return "none";
}

/** The origin shown in the popup and notifications: http(s) only, no path, query or userinfo. */
export function safeOrigin(url: string | null | undefined): string {
  try {
    const parsed = new URL(String(url ?? ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin;
  } catch {
    return "";
  }
}

/** The bare site name, without www, for compact text. */
export function safeSite(url: string | null | undefined): string {
  try {
    const parsed = new URL(String(url ?? ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Plain words for the waiting list, popup and notification — never a code or raw URL. */
export function handoffReasonLabel(
  category: HandoffCategory,
  input: { kind?: string | null | undefined; actionLabel?: string | null | undefined } = {},
): string {
  switch (category) {
    case "connection_recovery":
      return "Connection needs recovery";
    case "optional_login":
      return "Optional sign-in";
    case "genuine_sign_in":
      return "Sign-in needed";
    case "consent":
      return "Consent choice needed";
    case "protected_action":
      if (input.kind === "captcha") return "Human check needed";
      if (input.actionLabel) return `Approval needed: ${input.actionLabel.slice(0, 40)}`;
      return "Approval needed";
    default:
      return "Agent needs you";
  }
}

export function cleanOneLine(value: unknown, max = 300): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}
