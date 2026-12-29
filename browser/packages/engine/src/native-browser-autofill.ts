// Password-manager autofill, only when the user turns it on. A password manager's dropdown
// (Proton Pass, 1Password, Bitwarden and the like) is another extension's frame anchored under
// the username or password field; the engine normally removes such frames because they make
// Chrome refuse debugger calls. With `allowPasswordManagerAutofill: true` it leaves them in
// place and can click the first suggestion the same way a person would: a real click at the
// menu's own position. Nothing reads a credential: the engine only learns that the field filled,
// and the existing password lock keeps the value away from agent code.
//
// The classification is pure, so "is this menu anchored to the field, and which one" is
// testable without a browser. Opt-in is one boolean, off by default; there is no per-site list.

export const AUTOFILL_KEY = "graft-allow-password-manager-autofill";

// Hosts that ship a browser password-manager menu as a page frame. Chrome's own autofill is not
// a frame: it is browser UI the sign-in path already uses.
const MANAGER_HOSTS: { provider: string; match: RegExp }[] = [
  { provider: "proton-pass", match: /protonpass|proton-pass/i },
  { provider: "1password", match: /1password|onepassword/i },
  { provider: "bitwarden", match: /bitwarden/i },
  { provider: "dashlane", match: /dashlane/i },
  { provider: "keeper", match: /keepersecurity|keeper\./i },
  { provider: "lastpass", match: /lastpass/i },
  { provider: "roboform", match: /roboform/i },
];

export interface AutofillBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface AutofillCandidate extends AutofillBox {
  url: string;
}

export interface AutofillPick {
  provider: string;
  x: number;
  y: number;
  /** How far the menu's top edge sits below the field's top edge, in CSS pixels. */
  offset: number;
}

/** The password manager a frame belongs to, or undefined for anything else. */
export function passwordManagerOf(url: string): string | undefined {
  return MANAGER_HOSTS.find((host) => host.match.test(url))?.provider;
}

export function isPasswordManagerFrame(url: string): boolean {
  return Boolean(passwordManagerOf(url));
}

/** Any extension URL (used for a manager whose extension id is not on the known-host list). */
export function isExtensionFrame(url: string): boolean {
  return /^chrome-extension:\/\//i.test(url);
}

/** The frame-url marks the page side uses to leave a manager's menu in place. */
export const PASSWORD_MANAGER_MARKS: readonly string[] = MANAGER_HOSTS.map(
  (host) => host.match.source,
);

/**
 * The menu a person would click: a password manager's frame, visible, and anchored to the field
 * (its top starts within a short distance below the field and its width overlaps the field).
 * Several can exist (a pinned one, a stale one); the nearest anchored frame wins.
 */
export function pickAutofillMenu(
  candidates: readonly AutofillCandidate[],
  field: AutofillBox,
  options: { maxOffset?: number } = {},
): AutofillPick | undefined {
  const maxOffset = options.maxOffset ?? 320;
  const fieldRight = field.left + field.width;
  const picks = candidates.flatMap((candidate) => {
    // A real manager is recognised by host; any other anchored chrome-extension:// frame is
    // still another extension's suggestion menu (the generic fixture extension, or a manager
    // whose id is not on the known list), so it is clickable under the same geometry checks.
    const provider =
      passwordManagerOf(candidate.url) ??
      (isExtensionFrame(candidate.url) ? "extension" : undefined);
    if (!provider || candidate.width < 40 || candidate.height < 24) return [];
    const offset = candidate.top - field.top;
    if (offset < -12 || offset > maxOffset) return [];
    const overlaps =
      candidate.left < fieldRight + 40 && candidate.left + candidate.width > field.left - 40;
    if (!overlaps) return [];
    return [
      {
        provider,
        x: candidate.left + candidate.width / 2,
        y: candidate.top + candidate.height / 2,
        offset,
      },
    ];
  });
  return picks.sort((a, b) => a.offset - b.offset)[0];
}

/**
 * With a password field covered by a manager's menu, whether Graft may click the suggestion
 * instead of waiting for the user. Off unless the user opted in.
 */
export function mayClickAutofill(
  settings: { allowed: boolean },
  menu: AutofillPick | undefined,
): boolean {
  return settings.allowed === true && Boolean(menu);
}

/** One visible suggestion in a password manager's menu, named for the user to pick. */
export interface AutofillChoice {
  label: string;
  index: number;
}

/** Case/space-insensitive form used to match account names against suggestion labels. */
export function normalizeAutofillText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Which suggestion a requested account names. A single suggestion needs no account; several
 * never fall back to the first one: an exact (or unique containing) account match picks that
 * row, otherwise undefined asks the person to choose.
 */
export function matchAutofillChoice(
  choices: readonly string[],
  account?: string,
): number | undefined {
  if (choices.length === 1) return 0;
  const wanted = account ? normalizeAutofillText(account) : "";
  if (!wanted) return undefined;
  const labels = choices.map(normalizeAutofillText);
  const exact = labels.findIndex((label) => label === wanted);
  if (exact >= 0) return exact;
  const partial = labels
    .map((label, index) => ({ label, index }))
    .filter((entry) => entry.label.includes(wanted))
    .map((entry) => entry.index);
  return partial.length === 1 ? partial[0] : undefined;
}

/** Whether a filled username is the account the user asked for. */
export function identityMatchesAccount(
  account: string | undefined,
  filled: string | undefined,
): boolean {
  const wanted = account ? normalizeAutofillText(account) : "";
  if (!wanted) return true;
  const got = filled ? normalizeAutofillText(filled) : "";
  return !got || got === wanted;
}

/** Why a pick did not happen although the user opted in: an extension frame blocks attach. */
export const AUTOFILL_BLOCKED_REASON = "EXTENSION_FRAME_BLOCKS_ATTACH";

export type AutofillPickPlan = "overlay" | "loopback" | "blocked";

/**
 * How an opted-in pick may proceed. With attach working, the overlay path goes first (it clicks
 * the suggestion node itself, hit-tested). When Chrome refuses attach because the manager's own
 * frame is in the tab, a managed profile's loopback CDP fallback can still deliver the click; a
 * stock Chrome without one is the truthful blocked fallback, never a promise to click through.
 */
export function autofillPickPlan(
  settings: { allowed: boolean },
  menu: AutofillPick | undefined,
  attachBlocked: boolean,
  loopbackAvailable = false,
): AutofillPickPlan | undefined {
  if (!settings.allowed) return undefined;
  if (attachBlocked) return loopbackAvailable && menu ? "loopback" : "blocked";
  return menu ? "overlay" : undefined;
}

/** Marks a login field whose autocomplete Graft rewrote (see the suppression script below). */
export const AUTOFILL_SUPPRESSED_ATTR = "data-signin-autofill";

/**
 * Whether Chrome's own saved-login dropdown may be suppressed on a sign-in form. Only when the
 * user opted in to password-manager autofill: then their manager's menu, not Chrome's dropdown,
 * is what should appear when a login field takes focus.
 */
export function maySuppressChromeAutofill(settings: { allowed: boolean }): boolean {
  return settings.allowed === true;
}

// Pure-browser suppression (no OS-level keystrokes): mark every visible login field with
// autocomplete="one-time-code" before it is focused, so Chrome shows no native saved
// email/password dropdown over the user's password manager (Proton Pass, 1Password,
// Bitwarden). The original value is kept in AUTOFILL_SUPPRESSED_ATTR and the sign-in scan
// treats a marked text field as the username field, never as a one-time-code field. The mark
// lasts until the page next loads; there is deliberately no restore step and no OS-HID
// fallback. Returns how many fields were marked.
export const CHROME_AUTOFILL_SUPPRESSION_SCRIPT = `(() => {
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && !el.disabled;
  };
  const login = (el) =>
    el.type === "password" ||
    el.type === "email" ||
    (["text", "tel", ""].includes(el.type) &&
      Number(el.maxLength) !== 1 &&
      (/username|email/.test(el.autocomplete || "") ||
        /user|email|login/i.test((el.name || "") + " " + (el.id || ""))));
  const fields = [...document.querySelectorAll("input")].filter(shown).filter(login);
  for (const el of fields) {
    if (!el.hasAttribute("${AUTOFILL_SUPPRESSED_ATTR}"))
      el.setAttribute("${AUTOFILL_SUPPRESSED_ATTR}", el.getAttribute("autocomplete") || "");
    el.setAttribute("autocomplete", "one-time-code");
  }
  return fields.length;
})()`;

// Reads only geometry: the frame's URL, position and size. No frame's content is touched, so no
// suggestion label or credential is ever read.
const AUTOFILL_SCAN = `(() => {
  const box = (el) => {
    const r = el.getBoundingClientRect();
    return {left: r.left, top: r.top, width: r.width, height: r.height};
  };
  const shown = (el) => {
    const r = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
  };
  const password = [...document.querySelectorAll("input[type=password]")].find(shown);
  const user = [...document.querySelectorAll("input[type=email], input[autocomplete=username], input[name*=email i], input[name*=user i]")].find(shown);
  const field = password || user;
  const candidates = [...document.querySelectorAll("iframe, frame, object, embed")]
    .map((el) => {
      const url = String(el.getAttribute("src") || el.getAttribute("data") || "");
      return url ? {...box(el), url} : undefined;
    })
    .filter(Boolean);
  return {field: field ? box(field) : undefined, candidates};
})()`;

export { AUTOFILL_SCAN };

export const DEFAULT_AUTOFILL_REOPEN_MAX = 2;
export const DEFAULT_AUTOFILL_REOPEN_WINDOW_MS = 10_000;

export interface ReopenAttemptResult {
  allowed: boolean;
  attempts: number;
  tripped: boolean;
}

/**
 * Bounds repeated password-manager/autofill focus-reopen attempts on a tab within a sliding
 * window so dismissing a dropdown never traps the runtime in an infinite reopen loop.
 */
export class AutofillReopenGuard {
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly history = new Map<number, number[]>();

  constructor(options: { maxAttempts?: number; windowMs?: number } = {}) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_AUTOFILL_REOPEN_MAX;
    this.windowMs = options.windowMs ?? DEFAULT_AUTOFILL_REOPEN_WINDOW_MS;
  }

  recordAttempt(tabId: number, now = Date.now()): ReopenAttemptResult {
    const cutoff = now - this.windowMs;
    const recent = (this.history.get(tabId) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxAttempts) {
      this.history.set(tabId, recent);
      return { allowed: false, attempts: recent.length, tripped: true };
    }
    recent.push(now);
    this.history.set(tabId, recent);
    return { allowed: true, attempts: recent.length, tripped: false };
  }

  reset(tabId?: number): void {
    if (tabId === undefined) this.history.clear();
    else this.history.delete(tabId);
  }
}

export interface EscapeContainmentState {
  hasOpenOverlay: boolean;
  hasOpenDialog: boolean;
  eventTargetInOverlay?: boolean;
}

export interface EscapeContainmentDecision {
  stopPropagation: boolean;
  dismissOverlayOnly: boolean;
  closeDialog: boolean;
}

/**
 * Escape containment policy: when an overlay (dropdown, popover, autofill menu, banner) is open
 * above a `<dialog>`, Escape dismisses only the overlay and must not close the underlying dialog.
 */
export function shouldContainEscapeKey(state: EscapeContainmentState): EscapeContainmentDecision {
  if (state.hasOpenOverlay && state.hasOpenDialog) {
    return { stopPropagation: true, dismissOverlayOnly: true, closeDialog: false };
  }
  if (state.hasOpenOverlay) {
    return { stopPropagation: false, dismissOverlayOnly: true, closeDialog: false };
  }
  return {
    stopPropagation: false,
    dismissOverlayOnly: false,
    closeDialog: state.hasOpenDialog,
  };
}
