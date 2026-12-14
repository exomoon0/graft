// The runtime half of password-manager autofill: reads where a manager's menu sits, clicks it as
// a person would, and never inspects what the menu says. Only reachable when the user turned
// `allowPasswordManagerAutofill` on; with it off nothing here runs and the existing eviction of
// another extension's frames stays exactly as it was.

import { send } from "./cdp/send.js";
import { evalIsolated } from "./cdp/isolated-world.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import {
  AUTOFILL_BLOCKED_REASON,
  AUTOFILL_SCAN,
  CHROME_AUTOFILL_SUPPRESSION_SCRIPT,
  autofillPickPlan,
  maySuppressChromeAutofill,
  pickAutofillMenu,
  type AutofillBox,
  type AutofillPick,
} from "./native-browser-autofill.js";
import { engineConfig } from "./engine-config.js";
import { attachBlockHint, attachBlockedByFrame } from "./native-browser-attach-block.js";
import {
  clickExtensionOverlayInTab,
  detectAutofillOverlayInTab,
} from "./native-browser-extension-overlay-runtime.js";

/** Whether the user opted in to password-manager autofill in this browser profile. */
export async function passwordManagerAutofillOn(): Promise<boolean> {
  return engineConfig
    .allowPasswordManagerAutofill()
    .then((value) => value === true)
    .catch(() => false);
}

/**
 * Before a login field is focused, rewrites its autocomplete to "one-time-code" (pure browser,
 * no OS keystrokes) so Chrome's native saved-login dropdown does not cover the user's own
 * password-manager menu. Only runs when password-manager autofill is on; returns whether any
 * login field was marked. The mark lasts until the page next loads.
 */
export async function suppressChromeNativeAutofill(tabId: number): Promise<boolean> {
  if (!maySuppressChromeAutofill({ allowed: await passwordManagerAutofillOn() })) return false;
  return withBrowserDebugger(tabId, async (debuggee) => {
    const value = (await evalIsolated(debuggee, {
      expression: CHROME_AUTOFILL_SUPPRESSION_SCRIPT,
      returnByValue: true,
    }).catch(() => undefined)) as { result?: { value?: unknown } } | undefined;
    const count = value?.result?.value;
    return typeof count === "number" && count > 0;
  });
}

/** The menu a person would click on this screen, or undefined when none is anchored. */
export async function autofillMenuInTab(tabId: number): Promise<AutofillPick | undefined> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const value = (await evalIsolated<{ field?: AutofillBox; candidates?: unknown }>(debuggee, {
      expression: AUTOFILL_SCAN,
      returnByValue: true,
    }).catch(() => undefined)) as
      { result?: { value?: { field?: AutofillBox; candidates?: unknown } } } | undefined;
    const scan = value?.result?.value;
    if (!scan?.field) return undefined;
    const candidates = Array.isArray(scan.candidates)
      ? (scan.candidates as {
          left: number;
          top: number;
          width: number;
          height: number;
          url: string;
        }[])
      : [];
    return pickAutofillMenu(candidates, scan.field);
  });
}

async function clickAt(tabId: number, point: { x: number; y: number }): Promise<void> {
  await withBrowserDebugger(tabId, async (debuggee) => {
    await send(
      debuggee,
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", ...point },
      { label: "autofill" },
    );
    for (const type of ["mousePressed", "mouseReleased"] as const)
      await send(
        debuggee,
        "Input.dispatchMouseEvent",
        { type, ...point, button: "left", clickCount: 1 },
        { label: "autofill" },
      );
  });
}

/**
 * Clicks the first suggestion in the user's password-manager menu when it is anchored to the
 * sign-in field. Returns what was clicked; a credential value is never read, only whether the
 * field filled afterwards (the caller checks that with its own field scan).
 *
 * With attach working, the protocol overlay path goes first: it clicks the suggestion node
 * itself after proving the point hits the overlay, instead of the menu frame's centre. It is
 * used only when protocol detection names the same manager the page scan anchored. When
 * Chrome refuses attach because that manager's frame is in the tab, neither path can run
 * (both travel over the attached session) and the pick reports the blocked reason instead of
 * claiming a click.
 */
export async function pickAutofillSuggestion(
  tabId: number,
): Promise<{ clicked: boolean; provider?: string; reason?: string; detail?: string }> {
  const allowed = await passwordManagerAutofillOn();
  if (!allowed) return { clicked: false };
  let attachBlocked = false;
  const menu = await autofillMenuInTab(tabId).catch((error: unknown) => {
    attachBlocked = attachBlockedByFrame(error);
    return undefined;
  });
  const plan = autofillPickPlan({ allowed }, menu, attachBlocked);
  if (plan === "blocked")
    return {
      clicked: false,
      reason: AUTOFILL_BLOCKED_REASON,
      detail: attachBlockHint("extension-frame", true),
    };
  if (!plan || !menu) return { clicked: false };
  const detection = await detectAutofillOverlayInTab(tabId).catch(() => undefined);
  if (detection?.present && detection.provider === menu.provider) {
    const overlay = await clickExtensionOverlayInTab(tabId, { index: 0 }).catch(() => undefined);
    if (overlay?.clicked)
      return { clicked: true, provider: overlay.overlay?.provider ?? menu.provider };
  }
  await clickAt(tabId, { x: menu.x, y: menu.y });
  return { clicked: true, provider: menu.provider };
}
