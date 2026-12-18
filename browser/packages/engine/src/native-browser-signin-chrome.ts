import { send } from "./cdp/send.js";
import { withLock } from "./native-browser-scheduler.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import { announceForeground } from "./native-browser-focus-notice.js";
import { fieldPoint, scanFields, type SignInFields } from "./native-browser-signin-page.js";
import {
  pickAutofillSuggestion,
  suppressChromeNativeAutofill,
} from "./native-browser-autofill-runtime.js";
import { identityMatchesAccount } from "./native-browser-autofill.js";

// Chrome's own saved passwords, for bu.signIn() when no external password manager has a login.
// Chrome never hands a saved password to an extension, but it fills one for a person: a real
// click in the sign-in field opens its suggestions, and ArrowDown then Enter picks the first.
// The engine only learns whether the field filled, never the value; the page is already marked
// as a password page, so that value is hidden from agent code afterwards. Chrome shows its
// suggestions only in the active tab of a focused window, as it would to a person, so the tab
// comes forward for the sign-in and the tab the user was on goes back in front afterwards.

const OPEN_WAIT_MS = 1200;
const PICK_WAIT_MS = 300;
const FILL_WAIT_MS = 700;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function clickAt(tabId: number, point: { x: number; y: number }): Promise<void> {
  await withBrowserDebugger(tabId, async (debuggee) => {
    await send(
      debuggee,
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", ...point },
      { label: "clickAt" },
    );
    for (const type of ["mousePressed", "mouseReleased"] as const)
      await send(
        debuggee,
        "Input.dispatchMouseEvent",
        { type, ...point, button: "left", clickCount: 1 },
        { label: "clickAt" },
      );
  });
}

const KEY_CODES = { ArrowDown: 40, Enter: 13, Escape: 27 } as const;

async function press(tabId: number, key: keyof typeof KEY_CODES): Promise<void> {
  const code = KEY_CODES[key];
  await withBrowserDebugger(tabId, async (debuggee) => {
    for (const type of ["rawKeyDown", "keyUp"] as const)
      await send(
        debuggee,
        "Input.dispatchKeyEvent",
        { type, key, code: key, windowsVirtualKeyCode: code },
        { label: "press" },
      );
  });
}

/** The field Chrome's suggestions open from: the username when it is empty, else the password. */
export function chromeField(fields: SignInFields): "user" | "password" | undefined {
  if (fields.user && !fields.userValue) return "user";
  if (fields.password) return "password";
  return fields.user ? "user" : undefined;
}

/**
 * Whether Chrome filled what this screen asks for. Its autofill highlight is not enough: on page
 * load Chrome only shows a suggestion, and the page holds the values once a real click commits it.
 */
export function chromeFilled(before: SignInFields, after: SignInFields | undefined): boolean {
  if (!after) return false;
  if (before.password) return Boolean(after.passwordFilled);
  return Boolean(after.userValue) && after.userValue !== before.userValue;
}

/** The screen went away: Enter on a field Chrome had already filled submits its form. */
export function screenLeft(before: SignInFields, after: SignInFields | undefined): boolean {
  if (!after) return true;
  if (after.url !== before.url) return true;
  return before.password ? !after.password : !after.user;
}

export type ChromeFill = {
  fields: SignInFields;
  submitted: boolean;
  source?: "password-manager" | "chrome";
  choice?: string;
};

/** A fill that stopped for the user instead of guessing or submitting the wrong account. */
export interface ChromeFillStop {
  reason: "CHOOSE_ACCOUNT" | "AUTOFILL_IDENTITY_MISMATCH";
  detail?: string;
  accounts?: string[];
  provider?: string;
  account?: string;
  filledAccount?: string;
}

export interface ChromeFillOptions {
  /** The account the user asked for; the filled identity must match it before submitting. */
  account?: string;
  /** Asked to choose when the password manager lists several accounts and none matches. */
  select?: (choices: string[], provider?: string) => Promise<string | undefined>;
}

export function isChromeFillStop(value: unknown): value is ChromeFillStop {
  return Boolean(value && typeof value === "object" && "reason" in value);
}

function identityStop(
  account: string | undefined,
  fields: SignInFields,
  provider?: string,
): ChromeFillStop | undefined {
  if (!account) return undefined;
  const filled = fields.userValue || "";
  if (identityMatchesAccount(account, filled)) return undefined;
  return {
    reason: "AUTOFILL_IDENTITY_MISMATCH",
    ...(provider ? { provider } : {}),
    account,
    filledAccount: filled,
    detail: `the password manager filled ${filled}, not the requested account ${account}; nothing was submitted`,
  };
}

/**
 * Picks Chrome's first saved login for this screen. Returns the fields after filling (and
 * whether that already submitted the form), or undefined when Chrome had nothing to offer here.
 */
export async function chromeFill(
  tabId: number,
  fields: SignInFields,
  options: ChromeFillOptions = {},
): Promise<ChromeFill | ChromeFillStop | undefined> {
  if (fields.password && fields.passwordFilled)
    return { fields, submitted: false, source: "password-manager" };
  // Before any login field is focused or clicked: when password-manager autofill is on, keep
  // Chrome's own saved-login dropdown off the field so it cannot cover the manager's menu.
  await suppressChromeNativeAutofill(tabId).catch(() => false);
  // Opt-in only: the user's own password manager's menu, anchored to this field, takes the click
  // a person would make. Nothing is read from it; the field scan only says whether it filled.
  const picked = await pickAutofillSuggestion(tabId, {
    ...(options.account ? { account: options.account } : {}),
    ...(options.select ? { select: options.select } : {}),
  }).catch(() => undefined);
  if (picked && !picked.clicked && picked.reason === "CHOOSE_ACCOUNT")
    return {
      reason: "CHOOSE_ACCOUNT",
      ...(picked.provider ? { provider: picked.provider } : {}),
      accounts: picked.choices ?? [],
      ...(picked.detail ? { detail: picked.detail } : {}),
    };
  if (picked && !picked.clicked && picked.reason === "CHOICE_NOT_CLICKED")
    return {
      reason: "CHOOSE_ACCOUNT",
      ...(picked.provider ? { provider: picked.provider } : {}),
      accounts: picked.choices ?? [],
      detail: picked.detail ?? "the chosen password-manager suggestion could not be clicked",
    };
  if (picked?.clicked) {
    await wait(FILL_WAIT_MS);
    const afterMenu = await scanFields(tabId);
    if (afterMenu && chromeFilled(fields, afterMenu)) {
      const stop = identityStop(options.account, afterMenu, picked.provider);
      if (stop) return stop;
      return {
        fields: afterMenu,
        submitted: false,
        source: "password-manager",
        ...(picked.choice ? { choice: picked.choice } : {}),
      };
    }
    if (screenLeft(fields, afterMenu))
      return {
        fields: afterMenu ?? fields,
        submitted: true,
        source: "password-manager",
        ...(picked.choice ? { choice: picked.choice } : {}),
      };
    await press(tabId, "Escape");
  }
  const field = chromeField(fields);
  const point = field ? await fieldPoint(tabId, field) : undefined;
  if (!point) return undefined;
  await clickAt(tabId, point);
  await wait(OPEN_WAIT_MS);
  // Chrome may fill a single saved login on the click alone.
  const clicked = await scanFields(tabId);
  if (clicked && chromeFilled(fields, clicked)) {
    const stop = identityStop(options.account, clicked, "chrome");
    if (stop) return stop;
    return { fields: clicked, submitted: false, source: "chrome" };
  }
  await press(tabId, "ArrowDown");
  await wait(PICK_WAIT_MS);
  // Enter with no suggestion showing would submit the empty form: only pick a shown one.
  if (!(await scanFields(tabId))?.autofill) {
    await press(tabId, "Escape");
    return undefined;
  }
  await press(tabId, "Enter");
  await wait(FILL_WAIT_MS);
  const after = await scanFields(tabId);
  if (screenLeft(fields, after))
    return { fields: after ?? fields, submitted: true, source: "chrome" };
  if (after && chromeFilled(fields, after)) {
    const stop = identityStop(options.account, after, "chrome");
    if (stop) return stop;
    return { fields: after, submitted: false, source: "chrome" };
  }
  return undefined;
}

/** Runs the sign-in with the tab in front, then puts back the tab its window showed before.
 * The window lock covers only the focus change, not the fill. This is a genuine visibility
 * need (Chrome's and a password manager's suggestions only show on a visible tab), so it is
 * exempt from background mode's no-focus rule for normal runs. */
export async function inFront<T>(tabId: number, run: () => Promise<T>): Promise<T> {
  const tab = await chrome.tabs.get(tabId);
  const scope = `window:${tab.windowId}`;
  const previousId = await withLock(scope, () => showTab(tabId, tab.windowId));
  try {
    return await run();
  } finally {
    if (previousId !== undefined && previousId !== tabId)
      await withLock(scope, async () => {
        await chrome.tabs.update(previousId, { active: true }).catch(() => undefined);
      });
  }
}

async function showTab(tabId: number, windowId: number): Promise<number | undefined> {
  // The one sign-in foreground need: Chrome shows its saved logins only on a visible tab.
  await announceForeground(tabId, "signin");
  const [previous] = await chrome.tabs.query({ active: true, windowId });
  await chrome.windows.update(windowId, { focused: true }).catch(() => undefined);
  await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
  return previous?.id;
}
