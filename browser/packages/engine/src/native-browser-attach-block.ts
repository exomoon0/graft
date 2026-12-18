import { BrowserActionError } from "./native-browser-common.js";
import { AUTOFILL_KEY } from "./native-browser-autofill.js";

// Another extension's popup on top of a tab, or another debugger already holding it, makes
// chrome.debugger.attach fail on renew. That tab is still the agent's: it is marked and the next
// step tries again, instead of dropping it from the agent's set.

const BLOCKED =
  /Cannot access a chrome-extension:\/\/ URL of different extension|Another debugger is already attached/i;

export const BLOCKED_NOTE = "blocked by another extension";

const blocked = new Map<number, string>();

/** True for an attach failure caused by another extension, which clears up on its own. */
export function blockedByExtension(error: unknown): boolean {
  return BLOCKED.test(String(error instanceof Error ? error.message : error));
}

export type AttachBlockKind = "extension-frame" | "debugger";

/**
 * Which of the two blocks stopped the attach. A password manager (Proton Pass, 1Password,
 * Bitwarden, ...) injecting a chrome-extension:// frame is an extension-frame block: Chrome
 * refuses the tab while that frame is in it, which reads nothing like a debugger being
 * attached, and the fix (close the manager's menu, or opt in to passwordManagerAutofill so
 * Graft leaves it in place) is different from closing DevTools. Cause text already labelled
 * "Another debugger is already attached: ..." by an inner retry keeps its cause here, so a
 * frame block wrapped in that label is still named as one.
 */
export function attachBlockKind(error: unknown): AttachBlockKind | undefined {
  const text = String(error instanceof Error ? error.message : error);
  if (/chrome-extension:\/\//i.test(text)) return "extension-frame";
  if (/another debugger is already attached/i.test(text)) return "debugger";
  return undefined;
}

/**
 * Whether this failure is the extension-frame attach block, looking at the detail too: a
 * BrowserActionError carries only its code as the message, with the cause in `detail`.
 */
export function attachBlockedByFrame(error: unknown): boolean {
  const detail = (error as { detail?: unknown } | null)?.detail;
  const text = `${error instanceof Error ? error.message : String(error)} ${
    typeof detail === "string" ? detail : ""
  }`;
  if (
    /popup_confirmed|extension_frame_suspected|stray_extension_frame|chrome-extension:\/\//i.test(
      text,
    )
  )
    return true;
  return attachBlockKind(text) === "extension-frame";
}

/**
 * What to do about an attach block, in the words the step failure carries. The wording follows
 * what an inspection actually saw: never claim a password-manager menu opened when only an
 * invisible chrome-extension:// frame blocked attach. With password-manager autofill already on,
 * the hint must not tell the user to turn on what is on.
 */
export function attachBlockHint(
  kind: AttachBlockKind,
  autofillOn = false,
  outcome?: "popup_confirmed" | "extension_frame_suspected" | string,
): string {
  if (kind !== "extension-frame")
    return "another debugger (for example DevTools) is already attached to this tab; close it and the next step retries";
  if (outcome === "popup_confirmed")
    return "a visible extension popup was confirmed on this sign-in page and Chrome will not let Graft attach while it is open; sign in with your password manager, then return control";
  if (outcome === "extension_frame_suspected")
    return "an extension frame was suspected on this sign-in page, but no visible popup menu was confirmed; sign in with your password manager, then return control";
  const frame =
    "another extension put a chrome-extension:// frame on this tab, and Chrome will not let Graft attach to the tab while it is there";
  return autofillOn
    ? `${frame}; passwordManagerAutofill is already on, and Graft uses the local loopback debugger when the profile has one, otherwise sign in with your password manager, then return control`
    : `${frame}; close it or sign in with your password manager, then return control. To sign in with your own manager instead, turn on passwordManagerAutofill (graft settings set passwordManagerAutofill=true)`;
}

/** Whether the user opted in to password-manager autofill in this profile; unreadable is off. */
async function autofillOptedIn(): Promise<boolean> {
  try {
    const stored = (await chrome.storage.local.get(AUTOFILL_KEY)) as Record<string, unknown>;
    return stored[AUTOFILL_KEY] === true;
  } catch {
    return false;
  }
}

/** Why the debugger is off this tab right now, for the tab list. */
export function debuggerBlocked(tabId: number): string | undefined {
  return blocked.get(tabId);
}

export function forgetDebuggerBlock(tabId: number): void {
  blocked.delete(tabId);
}

/**
 * Runs an attach. A block by another extension marks the tab and fails this step with a
 * retryable DEBUGGER_DETACHED; the tab stays owned and the next step (or tabs.onUpdated) retries.
 */
export async function renewAttach(
  tabId: number,
  attach: () => Promise<unknown>,
  autofillOn: () => Promise<boolean> = autofillOptedIn,
): Promise<void> {
  try {
    await attach();
    blocked.delete(tabId);
  } catch (error) {
    if (!blockedByExtension(error)) throw error;
    blocked.set(tabId, BLOCKED_NOTE);
    const kind = attachBlockKind(error) ?? "debugger";
    const on = kind === "extension-frame" ? await autofillOn().catch(() => false) : false;
    throw new BrowserActionError(
      "DEBUGGER_DETACHED",
      `Tab ${tabId} is ${BLOCKED_NOTE} (${attachBlockHint(kind, on)}); it stays yours and the next step retries.`,
    );
  }
}
