// Observes real site/account facts on one browser profile without reading cookies or tokens.
// The destination profile's open tab for the site is inspected with the same browser_code
// runtime agents use; sign-in markers, the sign-in wall and the requested account string are
// the only evidence returned (bounded and scrubbed).
import { randomUUID } from "node:crypto";
import { scrubSecretText } from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { pin } from "./core-browsers.js";
import { callExternalTool } from "./external-tools.js";
import { sessionChatId } from "./site-browser.js";

export interface ObservedSiteAccount {
  site: string;
  signedIn: boolean | "unknown";
  account?: string;
  accounts?: string[];
  evidence?: string[];
  observedAt?: string;
  challenge?: string;
}

export interface SiteAccountObservationInput {
  site: string;
  account?: string | undefined;
  profile?: string | undefined;
  signal?: AbortSignal | undefined;
}

export function observationCode(site: string, account: string | undefined): string {
  const wanted = account ? JSON.stringify(account) : "undefined";
  return `const site = ${JSON.stringify(site)};
const account = ${wanted};
const hostOf = (raw) => { try { return new URL(raw).hostname.toLowerCase().replace(/^www\\./, ""); } catch { return ""; } };
const match = (host) => host === site || host.endsWith("." + site);
const tabs = await browser.tabs();
const tab = tabs.find((item) => match(hostOf(item.url)));
const observedAt = new Date().toISOString();
if (!tab) return { site, signedIn: "unknown", evidence: ["no open tab for site"], observedAt };
const page = await bu.use(tab.target ?? tab.tabId);
const glance = await page.glance({ maxControls: 60 }).catch(() => ({}));
const readiness = await page.readiness().catch(() => undefined);
const text = String(glance.text || "") + " " + String(glance.title || "") + " " + String(glance.url || "");
const lower = text.toLowerCase();
const accountLower = account ? account.toLowerCase() : "";
const hasAccount = Boolean(accountLower) && lower.includes(accountLower);
const signOut = /\\b(sign out|log out|sign-out|logout)\\b/.test(lower);
const signInForm = readiness === "login" || (/\\b(sign in|log in|signin|login)\\b/.test(lower) && /\\b(password|email|username|continue with)\\b/.test(lower));
const twoFactor = /\\b(two[- ]?(factor|step)|2fa|verification code|enter the code|one-time code|authenticator|security code|security key|passkey|verify your identity|confirm your identity|we sent a code)\\b/.test(lower);
const signedIn = hasAccount || signOut ? true : signInForm ? false : "unknown";
const evidence = [];
if (hasAccount) evidence.push("account text observed");
if (signOut) evidence.push("sign-out control observed");
if (signInForm && signedIn !== true) evidence.push("sign-in form observed");
if (readiness) evidence.push("page readiness: " + String(readiness));
return {
  site,
  signedIn,
  ...(hasAccount && account ? { account } : {}),
  ...(hasAccount && account ? { accounts: [account] } : {}),
  evidence,
  observedAt,
  ...(twoFactor ? { challenge: "two-factor" } : {}),
};`;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function stringListOf(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list = value.filter((item): item is string => typeof item === "string").slice(0, max);
  return list.length ? list : undefined;
}

function parseObserved(site: string, value: unknown): ObservedSiteAccount {
  const record = recordOf(value);
  const rawSignedIn = record.signedIn;
  const signedIn = rawSignedIn === true ? true : rawSignedIn === false ? false : "unknown";
  const observedAccount =
    typeof record.account === "string" ? scrubSecretText(record.account).slice(0, 200) : undefined;
  const accounts = stringListOf(record.accounts, 20);
  const evidence = stringListOf(record.evidence, 20)?.map((item) =>
    scrubSecretText(item).slice(0, 200),
  );
  const observedAt =
    typeof record.observedAt === "string"
      ? record.observedAt.slice(0, 60)
      : new Date().toISOString();
  const challenge =
    typeof record.challenge === "string"
      ? scrubSecretText(record.challenge).slice(0, 40)
      : undefined;
  return {
    site,
    signedIn,
    ...(observedAccount ? { account: observedAccount } : {}),
    ...(accounts ? { accounts } : {}),
    ...(evidence ? { evidence } : {}),
    observedAt,
    ...(challenge ? { challenge } : {}),
  };
}

export async function observeSiteAccount(
  browser: BrowserControlService,
  directory: string,
  input: SiteAccountObservationInput,
): Promise<ObservedSiteAccount> {
  const session = `readiness-${randomUUID()}`;
  const chatId = sessionChatId("external", session);
  if (input.profile) await pin(browser, directory, chatId, input.profile);
  const result = await callExternalTool(
    { browser, dataDirectory: directory },
    "browser_code",
    session,
    { code: observationCode(input.site, input.account) },
    input.signal,
  );
  if (result.isError) {
    const detail = result.content
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join(" ")
      .trim();
    return {
      site: input.site,
      signedIn: "unknown",
      evidence: [scrubSecretText(detail || "observation failed").slice(0, 200)],
      observedAt: new Date().toISOString(),
    };
  }
  return parseObserved(input.site, result.value);
}

export function tabFactsCode(tabId: number): string {
  return `const wanted = ${JSON.stringify(tabId)};
const tabs = await browser.tabs();
const tab = tabs.find((item) => (item.target?.tabId ?? item.tabId) === wanted);
if (!tab) return { url: "", title: "", text: "", missing: true };
const page = await bu.use(tab.target ?? tab.tabId);
const glance = await page.glance({ maxControls: 60 }).catch(() => ({}));
const readiness = await page.readiness().catch(() => undefined);
return {
  url: String(glance.url || tab.url || ""),
  title: String(glance.title || tab.title || ""),
  text: String(glance.text || ""),
  ...(readiness ? { readiness } : {}),
};`;
}

export interface ObservedTabFacts {
  url?: string;
  title?: string;
  text?: string;
  account?: string;
  confirmation?: boolean;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function matchedAccount(haystack: string, expected: string | undefined): string | undefined {
  const wanted = expected?.trim();
  if (!wanted) return undefined;
  return haystack.includes(wanted.toLowerCase()) ? wanted : undefined;
}

function matchedConfirmation(haystack: string, expected: string | undefined): boolean | undefined {
  const wanted = expected?.trim();
  if (!wanted) return undefined;
  return haystack.includes(wanted.toLowerCase()) ? true : undefined;
}

function parseTabFacts(
  value: unknown,
  input: { expectedAccount?: string; confirmation?: string },
): ObservedTabFacts {
  const record = recordOf(value);
  const url = optionalText(record.url);
  const title = optionalText(record.title);
  const rawText = optionalText(record.text);
  const text = rawText ? scrubSecretText(rawText).slice(0, 4000) : undefined;
  const haystack = `${title ?? ""}\n${text ?? ""}\n${url ?? ""}`.toLowerCase();
  const facts: ObservedTabFacts = {};
  if (url) facts.url = url;
  if (title) facts.title = title;
  if (text) facts.text = text;
  const account = matchedAccount(haystack, input.expectedAccount);
  if (account) facts.account = account;
  const confirmation = matchedConfirmation(haystack, input.confirmation);
  if (confirmation !== undefined) facts.confirmation = confirmation;
  return facts;
}

export async function observeTabFacts(
  browser: BrowserControlService,
  directory: string,
  input: { tabId: number; profile?: string; expectedAccount?: string; confirmation?: string },
): Promise<ObservedTabFacts | undefined> {
  const session = `handback-${randomUUID()}`;
  const chatId = sessionChatId("external", session);
  if (input.profile) await pin(browser, directory, chatId, input.profile).catch(() => undefined);
  const result = await callExternalTool(
    { browser, dataDirectory: directory },
    "browser_code",
    session,
    { code: tabFactsCode(input.tabId) },
  ).catch(() => undefined);
  if (!result || result.isError) return undefined;
  return parseTabFacts(result.value, input);
}
