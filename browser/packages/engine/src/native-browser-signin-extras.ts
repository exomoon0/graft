import { DEEP, MARK, evaluateForm } from "./native-browser-signin-find.js";
import { typeInto } from "./native-browser-signin-page.js";
import { rememberSecrets } from "./native-browser-secrets.js";
import { waitForInboxCode } from "./native-browser-inbox-code.js";
import { markVaultFill } from "./native-browser-password-lock.js";
import { probeVaultForm, rememberVaultCandidate } from "./native-browser-vault.js";
import { regeneratePassword, type PasswordPolicy } from "./native-browser-password-policy.js";

// Sign-up and email-check helpers that keep secrets inside the engine:
// - bu.newPassword(): a strong random password made here, typed into the sign-up form's password
//   fields; Chrome's own save prompt keeps it (Graft stores no passwords).
// - bu.openVerifyLink(): the verification link the site just mailed, read from the user's own
//   signed-in webmail tab and opened in the tab. The link (it carries a one-time token) never
//   reaches agent code.

type Ask = (request: unknown) => Promise<unknown>;

const LETTERS = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS = "23456789";
const SYMBOLS = "!@#$%^&*-_=+?";

/** A password every common site rule accepts: 20 characters with each kind present. */
export function generatePassword(length = 20): string {
  const all = LETTERS + DIGITS + SYMBOLS;
  const pick = (set: string, count: number): string[] => {
    const bytes = crypto.getRandomValues(new Uint32Array(count));
    return [...bytes].map((value) => set[value % set.length] ?? "x");
  };
  const chars = [
    ...pick(LETTERS, 2),
    ...pick(DIGITS, 2),
    ...pick(SYMBOLS, 1),
    ...pick(all, Math.max(length - 5, 3)),
  ];
  const order = crypto.getRandomValues(new Uint32Array(chars.length));
  return chars
    .map((char, index) => ({ char, key: order[index] ?? 0 }))
    .sort((a, b) => a.key - b.key)
    .map((item) => item.char)
    .join("");
}

/** Marks the visible, empty password fields of a sign-up form (new password and its confirm). */
const MARK_NEW = `(() => {
  ${DEEP}
  const shown = (el) => {
    const box = el.getBoundingClientRect();
    const style = (el.ownerDocument.defaultView || window).getComputedStyle(el);
    return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && !el.disabled && !el.readOnly;
  };
  const fields = all("input[type=password]").filter(shown).filter((el) => !el.value).slice(0, 3);
  fields.forEach((el, index) => el.setAttribute(${JSON.stringify(MARK)}, "newpw" + index));
  return fields.length;
})()`;

export interface NewPasswordResult {
  filled: number;
  site: string;
  reason?: "NO_PASSWORD_FIELD";
}

export interface NewPasswordOptions {
  /** Deterministic policy fallback (see native-browser-password-policy.ts) instead of a random one. */
  policy?: PasswordPolicy;
  seed?: string;
  level?: number;
}

export async function newPasswordOnPage(
  tabId: number,
  ask?: Ask,
  options: NewPasswordOptions = {},
): Promise<NewPasswordResult> {
  const tab = await chrome.tabs.get(tabId);
  const site = siteOf(tab.url ?? "");
  if (!site) throw new Error("INVALID_TARGET: a sign-up needs an http(s) page");
  const count = Number(await evaluateForm(tabId, MARK_NEW).catch(() => 0)) || 0;
  if (!count) return { filled: 0, site, reason: "NO_PASSWORD_FIELD" };
  // Pin the signup domain before any external SSO/IdP hop: vault answers stay on this site.
  if (ask)
    await ask({ credential: "pin-signup-domain", url: tab.url ?? "" }).catch(() => undefined);
  const password =
    options.policy || options.seed !== undefined
      ? regeneratePassword(
          options.policy ?? {},
          options.seed ?? "graft-password",
          options.level ?? 0,
        )
      : generatePassword();
  rememberSecrets([password]);
  markVaultFill(tabId);
  let filled = 0;
  for (let index = 0; index < count; index++)
    if (await typeInto(tabId, "newpw" + index, password)) filled++;
  // Kept as the agent's own new login: Chrome's save prompt keeps it after the submit.
  const form = await probeVaultForm(tabId).catch(() => undefined);
  rememberVaultCandidate(
    tabId,
    {
      url: tab.url ?? "",
      site,
      hasPassword: true,
      passwordFilled: filled > 0,
      username: form?.username ?? "",
      signup: true,
    },
    "agent",
  );
  return { filled, site };
}

export interface VerifyLinkResult {
  opened: boolean;
  site: string;
  reason?: "NO_VERIFY_LINK";
}

export async function openVerifyLinkOnPage(
  tabId: number,
  options: { waitMs?: unknown },
): Promise<VerifyLinkResult> {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url ?? "";
  const site = siteOf(url);
  if (!site) throw new Error("INVALID_TARGET: needs the site's own http(s) page");
  const waitMs = Math.min(Math.max(Number(options.waitMs) || 90_000, 0), 300_000);
  const found = await waitForInboxCode(site, { since: Date.now() - 180_000, waitMs }).catch(
    () => undefined,
  );
  const link = found?.link;
  if (!link || !linkOnSite(link, site)) return { opened: false, site, reason: "NO_VERIFY_LINK" };
  rememberSecrets([link]);
  await chrome.tabs.update(tabId, { url: link });
  return { opened: true, site };
}

function linkOnSite(link: string, site: string): boolean {
  try {
    const parsed = new URL(link);
    const base = site.split(".").slice(-2).join(".");
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === base || parsed.hostname.endsWith("." + base))
    );
  } catch {
    return false;
  }
}

function siteOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}
