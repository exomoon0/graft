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
  AutofillReopenGuard,
  CHROME_AUTOFILL_SUPPRESSION_SCRIPT,
  autofillPickPlan,
  matchAutofillChoice,
  maySuppressChromeAutofill,
  pickAutofillMenu,
  type AutofillBox,
  type AutofillPick,
} from "./native-browser-autofill.js";

const reopenGuard = new AutofillReopenGuard();
import { engineConfig } from "./engine-config.js";
import { attachBlockHint, attachBlockedByFrame } from "./native-browser-attach-block.js";
import {
  autofillChoicesInTab,
  clickAutofillChoiceInTab,
  detectAutofillOverlayInTab,
} from "./native-browser-extension-overlay-runtime.js";
import {
  diagnoseExtensionFrames,
  extensionFrameBlockOutcome,
  recordExtensionFrameOutcome,
  type ExtensionFrameOutcome,
} from "./native-browser-extension-frame-diagnosis.js";
import { requestPasswordManagerHandoff } from "./native-browser-extension-frame-handoff.js";
import { loopbackActive } from "./native-browser-loopback.js";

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
    const value = (await evalIsolated(
      debuggee,
      { expression: CHROME_AUTOFILL_SUPPRESSION_SCRIPT, returnByValue: true },
      { label: "autofillSuppress", ms: 5_000 },
    ).catch(() => undefined)) as { result?: { value?: unknown } } | undefined;
    const count = value?.result?.value;
    return typeof count === "number" && count > 0;
  });
}

/** The menu a person would click on this screen, or undefined when none is anchored. */
export async function autofillMenuInTab(tabId: number): Promise<AutofillPick | undefined> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const value = (await evalIsolated<{ field?: AutofillBox; candidates?: unknown }>(
      debuggee,
      { expression: AUTOFILL_SCAN, returnByValue: true },
      { label: "autofillMenu", ms: 5_000 },
    ).catch(() => undefined)) as
      { result?: { value?: { field?: AutofillBox; candidates?: unknown } } } | undefined;
    const scan = value?.result?.value;
    if (!scan?.field) return undefined;
    const own = chrome.runtime?.getURL?.("") ?? "";
    const candidates = Array.isArray(scan.candidates)
      ? (
          scan.candidates as {
            left: number;
            top: number;
            width: number;
            height: number;
            url: string;
          }[]
        ).filter((candidate) => !own || !candidate.url.startsWith(own))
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
export interface AutofillPickOutcome {
  clicked: boolean;
  provider?: string;
  reason?: string;
  detail?: string;
  /** Whether the click was actually delivered or never sent (never a promise). */
  click: "click_delivered" | "click_not_sent";
  outcome?: ExtensionFrameOutcome;
  /** The suggestion the user or account named, when one was chosen from the menu. */
  choice?: string;
  /** Every visible suggestion label, so the caller can ask the person to pick one. */
  choices?: string[];
  /** How the click was made: the protocol overlay node, or the menu's own position. */
  source?: "overlay" | "menu";
}

export interface PickAutofillOptions {
  account?: string;
  /** Asked only when the menu lists several accounts and none matches `account`. */
  select?: (choices: string[], provider?: string) => Promise<string | undefined>;
}

/**
 * Picks a suggestion in the user's password-manager menu. One suggestion is clicked directly; a
 * menu with several accounts never clicks the first one blindly: an exact account match is used,
 * otherwise the person is asked (via `select`), and without an answer the pick stops and reports
 * the choices. The resulting field identity is verified by the caller before anything submits.
 *
 * With attach working, the protocol overlay path goes first: it clicks the suggestion node
 * itself after proving the point hits the overlay, instead of the menu frame's centre. When
 * Chrome refuses attach because that manager's frame is in the tab, a managed profile's loopback
 * CDP fallback can still deliver the click; a stock Chrome without one reports the blocked reason
 * and shows the single hand-off card instead of claiming a click.
 */
export async function pickAutofillSuggestion(
  tabId: number,
  options: PickAutofillOptions = {},
): Promise<AutofillPickOutcome> {
  const allowed = await passwordManagerAutofillOn();
  if (!allowed) return { clicked: false, click: "click_not_sent" };
  const attempt = reopenGuard.recordAttempt(tabId);
  if (!attempt.allowed) {
    return {
      clicked: false,
      click: "click_not_sent",
      reason: "AUTOFILL_REOPEN_LOOP_STOPPED",
      detail: `stopped password-manager autofill reopen loop after ${attempt.attempts} attempts on tab ${tabId}`,
    };
  }
  let attachBlocked = false;
  let menu: AutofillPick | undefined;
  try {
    menu = await autofillMenuInTab(tabId);
  } catch (error) {
    attachBlocked = attachBlockedByFrame(error);
    if (!attachBlocked)
      return {
        clicked: false,
        click: "click_not_sent",
        detail: String(error instanceof Error ? error.message : error),
      };
  }
  const diagnosis = await diagnoseExtensionFrames(tabId).catch(() => ({
    kind: "none" as const,
    inspection: undefined,
  }));
  if (attachBlocked) {
    const outcome = extensionFrameBlockOutcome(diagnosis.kind);
    recordExtensionFrameOutcome(tabId, outcome);
    // Only a confirmed visible password-manager popup on a genuine password form asks the user;
    // an invisible frame is connection recovery, not authentication.
    if (diagnosis.kind === "popup_confirmed" && diagnosis.inspection?.loginForm === true)
      await requestPasswordManagerHandoff(tabId);
    return {
      clicked: false,
      click: "click_not_sent",
      reason: AUTOFILL_BLOCKED_REASON,
      outcome,
      detail: attachBlockHint("extension-frame", true, outcome),
    };
  }
  const visibleFrames = (diagnosis.inspection?.frames ?? []).filter(
    (frame) => frame.visible && frame.width >= 40 && frame.height >= 24,
  );
  if (menu && visibleFrames.length > 1) {
    await requestPasswordManagerHandoff(tabId);
    const outcome = extensionFrameBlockOutcome(diagnosis.kind);
    recordExtensionFrameOutcome(tabId, outcome);
    return {
      clicked: false,
      click: "click_not_sent",
      reason: AUTOFILL_BLOCKED_REASON,
      outcome,
      detail:
        "multiple visible password-manager frames were found on this sign-in page; sign in with your password manager, then return control",
    };
  }
  if (!menu) {
    if (diagnosis.kind === "popup_confirmed" && diagnosis.inspection?.loginForm === true) {
      await requestPasswordManagerHandoff(tabId);
      const outcome = extensionFrameBlockOutcome(diagnosis.kind);
      recordExtensionFrameOutcome(tabId, outcome);
      return {
        clicked: false,
        click: "click_not_sent",
        reason: AUTOFILL_BLOCKED_REASON,
        outcome,
        detail: attachBlockHint("extension-frame", true, outcome),
      };
    }
    return { clicked: false, click: "click_not_sent" };
  }
  const plan = autofillPickPlan({ allowed }, menu, false, loopbackActive(tabId));
  if (!plan) return { clicked: false, click: "click_not_sent" };
  // A generic anchored extension menu (an id not on the known-host list) has no protocol
  // provider to enumerate; the page-scan geometry click below handles it.
  if (menu.provider !== "extension") {
    const detection = await detectAutofillOverlayInTab(tabId).catch(() => undefined);
    if (detection?.present && detection.provider === menu.provider) {
      const listed = await autofillChoicesInTab(tabId).catch(() => undefined);
      const choices = listed?.choices ?? [];
      if (!choices.length)
        return {
          clicked: false,
          click: "click_not_sent",
          provider: detection.provider ?? menu.provider,
          reason: "CHOOSE_ACCOUNT",
          choices: [],
          detail:
            "the password manager menu is open but its suggestions could not be read; choose the account manually",
        };
      let selected: string | undefined;
      const matched = matchAutofillChoice(choices, options.account);
      if (matched !== undefined) selected = choices[matched];
      else if (choices.length > 1 && options.select) {
        const answer = await options.select(choices, detection.provider ?? menu.provider);
        selected = answer && choices.includes(answer) ? answer : undefined;
      }
      if (!selected) {
        return {
          clicked: false,
          click: "click_not_sent",
          provider: detection.provider ?? menu.provider,
          reason: "CHOOSE_ACCOUNT",
          choices,
          detail:
            "the password manager lists more than one account: choose one of the accounts to fill",
        };
      }
      const overlay = await clickAutofillChoiceInTab(tabId, selected).catch(() => undefined);
      if (overlay?.clicked)
        return {
          clicked: true,
          click: "click_delivered",
          provider: overlay.overlay?.provider ?? detection.provider ?? menu.provider,
          choice: selected,
          source: "overlay",
        };
      return {
        clicked: false,
        click: "click_not_sent",
        provider: detection.provider ?? menu.provider,
        reason: "CHOICE_NOT_CLICKED",
        choices,
        detail: overlay?.detail ?? "the chosen suggestion could not be clicked",
      };
    }
  }
  // Without protocol enumeration, clicking the menu centre could select the wrong account on a
  // multi-account manager. When an account was requested, stop and ask instead of guessing.
  if (options.account)
    return {
      clicked: false,
      click: "click_not_sent",
      provider: menu.provider,
      reason: "CHOOSE_ACCOUNT",
      choices: [],
      detail:
        "the password manager menu could not be read to select the requested account; choose the account manually",
    };
  try {
    await clickAt(tabId, { x: menu.x, y: menu.y });
  } catch (error) {
    if (attachBlockedByFrame(error)) {
      const retry = await diagnoseExtensionFrames(tabId).catch(() => ({
        kind: "none" as const,
      }));
      const outcome = extensionFrameBlockOutcome(retry.kind);
      recordExtensionFrameOutcome(tabId, outcome);
      return {
        clicked: false,
        click: "click_not_sent",
        reason: AUTOFILL_BLOCKED_REASON,
        outcome,
        detail: attachBlockHint("extension-frame", true, outcome),
      };
    }
    return {
      clicked: false,
      click: "click_not_sent",
      detail: String(error instanceof Error ? error.message : error),
    };
  }
  return { clicked: true, click: "click_delivered", provider: menu.provider, source: "menu" };
}
