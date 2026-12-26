// What is actually on the tab when Chrome refuses chrome.debugger.attach because of another
// extension's chrome-extension:// frame. A signed-in dashboard can carry a manager's background
// iframe with no login form at all (a stray frame that is safe to evict); a login page can carry
// an invisible background frame or a real, visible password-manager popup. The wording the agent
// and the user see must follow that inspection instead of always claiming a menu opened.

export interface ForeignFrameBox {
  url: string;
  left: number;
  top: number;
  width: number;
  height: number;
  /** Visible in the viewport: non-zero box, painted, not hidden and intersecting the viewport. */
  visible: boolean;
}

export interface ExtensionFrameInspection {
  /** A visible password field is on the page (not merely an email box or signed-in dashboard). */
  loginForm: boolean;
  /** A visible email/username field exists without a password field: optional login, not auth. */
  optionalLogin?: boolean;
  /** Every foreign chrome-extension:// frame in the top document, shadow roots included. */
  frames: ForeignFrameBox[];
}

export type ExtensionFrameKind =
  "none" | "stray_extension_frame" | "extension_frame_suspected" | "popup_confirmed";

export type ExtensionFrameOutcome =
  | "click_not_sent"
  | "click_delivered"
  | "extension_frame_suspected"
  | "popup_confirmed"
  | "stray_extension_frame"
  | "stray_extension_frame_evicted";

/**
 * The honest reading of an inspection:
 * - no foreign frame at all: "none";
 * - no visible login/password form: "stray_extension_frame" (safe to evict and retry attach);
 * - a visible login form with a visible foreign popup: "popup_confirmed";
 * - a visible login form with only hidden/background foreign frames: "extension_frame_suspected".
 */
export function classifyExtensionFrames(
  inspection: ExtensionFrameInspection | undefined,
): ExtensionFrameKind {
  if (!inspection || inspection.frames.length === 0) return "none";
  if (!inspection.loginForm) return "stray_extension_frame";
  const visiblePopup = inspection.frames.some(
    (frame) => frame.visible && frame.width >= 40 && frame.height >= 24,
  );
  return visiblePopup ? "popup_confirmed" : "extension_frame_suspected";
}

/** The outcome recorded for a tab, for diagnostics and truthful step errors. */
const outcomes = new Map<number, ExtensionFrameOutcome>();

export function recordExtensionFrameOutcome(tabId: number, outcome: ExtensionFrameOutcome): void {
  outcomes.set(tabId, outcome);
}

export function extensionFrameOutcome(tabId: number): ExtensionFrameOutcome | undefined {
  return outcomes.get(tabId);
}

export function forgetExtensionFrameOutcome(tabId: number): void {
  outcomes.delete(tabId);
}

/** Runs in the tab's isolated world (serialised by chrome.scripting.executeScript). */
export function inspectExtensionFramesInPage(ownId: string): ExtensionFrameInspection {
  const own = `chrome-extension://${ownId}/`;
  const shadowOf = (element: Element): ShadowRoot | null => {
    try {
      const dom = (globalThis as { chrome?: typeof chrome }).chrome?.dom;
      return (
        dom?.openOrClosedShadowRoot?.(element as HTMLElement) ??
        (element as HTMLElement).shadowRoot ??
        null
      );
    } catch {
      return (element as HTMLElement).shadowRoot ?? null;
    }
  };
  const roots: Array<Document | ShadowRoot> = [document];
  for (let index = 0; index < roots.length; index++) {
    for (const element of Array.from(roots[index]!.querySelectorAll("*"))) {
      const inner = shadowOf(element);
      if (inner) roots.push(inner);
    }
  }
  const shown = (element: Element): boolean => {
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    const view = element.ownerDocument?.defaultView ?? window;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      return false;
    return (
      box.bottom > 0 && box.right > 0 && box.top < view.innerHeight && box.left < view.innerWidth
    );
  };
  const inputs = roots.flatMap((root) => Array.from(root.querySelectorAll("input")));
  const visible = inputs.filter(shown);
  const password = visible.some((input) => (input as HTMLInputElement).type === "password");
  const username = visible.some((input) => {
    const field = input as HTMLInputElement;
    if (field.type === "password") return false;
    if (!["text", "email", "tel", ""].includes(field.type)) return false;
    if (Number(field.maxLength) === 1) return false;
    const words = `${field.name} ${field.id} ${field.getAttribute("aria-label") ?? ""}`;
    const autocomplete = (field.getAttribute("autocomplete") ?? "").toLowerCase();
    if (/search|query|filter/i.test(words)) return false;
    return (
      field.type === "email" ||
      /username|email|current-password/.test(autocomplete) ||
      /user|email|login|account|identifier/i.test(words)
    );
  });
  const frames: ForeignFrameBox[] = [];
  for (const root of roots) {
    for (const element of Array.from(root.querySelectorAll("iframe, frame, object, embed"))) {
      const url = element.getAttribute("src") ?? element.getAttribute("data") ?? "";
      if (!url.startsWith("chrome-extension://") || url.startsWith(own)) continue;
      const box = element.getBoundingClientRect();
      frames.push({
        url,
        left: box.left,
        top: box.top,
        width: box.width,
        height: box.height,
        visible: shown(element),
      });
    }
  }
  // Only a password field marks a genuine sign-in form; an email/username box alone (newsletter,
  // comment, optional login) must not escalate to an auth hand-off or evict differently.
  return { loginForm: password, ...(username && !password ? { optionalLogin: true } : {}), frames };
}

/** Inspects the tab's top document without needing a debugger attachment. */
export async function inspectExtensionFrames(
  tabId: number,
): Promise<ExtensionFrameInspection | undefined> {
  const ownId = chrome.runtime?.id ?? "";
  const results = await chrome.scripting
    ?.executeScript({
      target: { tabId, allFrames: false },
      func: inspectExtensionFramesInPage,
      args: [ownId],
    })
    .catch(() => []);
  const value = results?.[0]?.result as ExtensionFrameInspection | undefined;
  if (!value || typeof value !== "object") return undefined;
  return {
    loginForm: value.loginForm === true,
    ...(value.optionalLogin === true ? { optionalLogin: true } : {}),
    frames: Array.isArray(value.frames) ? value.frames : [],
  };
}

/** Inspection plus its classification, for one tab. */
export async function diagnoseExtensionFrames(
  tabId: number,
): Promise<{ kind: ExtensionFrameKind; inspection?: ExtensionFrameInspection }> {
  const inspection = await inspectExtensionFrames(tabId).catch(() => undefined);
  return {
    kind: classifyExtensionFrames(inspection),
    ...(inspection ? { inspection } : {}),
  };
}

/** The recorded outcome name for an attach block on a login page. */
export function extensionFrameBlockOutcome(
  kind: ExtensionFrameKind,
): "popup_confirmed" | "extension_frame_suspected" {
  return kind === "popup_confirmed" ? "popup_confirmed" : "extension_frame_suspected";
}

/** Honest wording for an attach block, naming only what the inspection actually showed. */
export function honestExtensionFrameDetail(outcome: ExtensionFrameOutcome): string {
  if (outcome === "popup_confirmed")
    return "a visible extension popup was confirmed on this sign-in page and Chrome will not let Graft attach while it is open; sign in with your password manager, then return control";
  if (outcome === "stray_extension_frame_evicted")
    return "a stray background extension frame was removed and attach was retried";
  if (outcome === "click_not_sent")
    return "the click was not sent because the extension frame blocked the debugger";
  if (outcome === "click_delivered")
    return "the click was delivered through the loopback debugger fallback";
  return "an extension frame was suspected on this sign-in page, but no visible popup menu was confirmed; sign in with your password manager, then return control";
}
