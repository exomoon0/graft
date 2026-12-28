// Observe only positive, site-specific active-account markers on the exact live document.
import { randomUUID } from "node:crypto";
import {
  AccountDocumentSchema,
  isLoginDocument,
  type AccountDocument,
  type SiteAccountObservation,
} from "@graft/protocol";
import type { BrowserControlService } from "./browser-control-service.js";
import { pin } from "./core-browsers.js";
import { sessionChatId } from "./site-browser.js";

export interface ObservedTabFacts {
  url: string;
  signedIn: boolean | "unknown";
  document: AccountDocument;
  account?: string;
  challenge?: string;
  /** "unsupported" is an explicit state: this site has no exact active-account marker. */
  accountSupport: "exact" | "unsupported";
}

type Command = (method: string, params: Record<string, unknown>) => Promise<unknown>;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function observationCode(): string {
  return `(() => {
    const url = location.href;
    const visible = (element) => element instanceof HTMLElement && element.getClientRects().length > 0;
    const hasLoginForm = [...document.querySelectorAll('input[type=password],input[autocomplete="one-time-code"],input[autocomplete="username"]')].some(visible);
    const x = location.hostname === "x.com" || location.hostname === "twitter.com";
    let account = null;
    if (x) {
      // X's active-account button is distinct from the selectable sibling rows in the menu.
      const buttons = [...document.querySelectorAll('[data-testid="SideNav_AccountSwitcher_Button"], button[aria-label="Account menu"]')].filter(visible);
      const handles = [...new Set(buttons.flatMap((button) => (button.innerText || "").split(/\\s+/).filter((s) => /^@[a-z0-9_]{1,15}$/i.test(s))))];
      if (handles.length === 1) {
        account = handles[0];
      } else if (handles.length === 0) {
        const profileLink = [...document.querySelectorAll('nav a[aria-label="Profile"][href^="/"], a[data-testid="AppTabBar_Profile_Link"][href^="/"]')].find(visible);
        const match = profileLink ? /^\\/([a-z0-9_]{1,15})\\/?$/i.exec(profileLink.getAttribute("href") || "") : null;
        if (match) account = "@" + match[1];
      }
    }
    return {url, hasLoginForm, account};
  })()`;
}

function mainFrame(tree: unknown): Record<string, unknown> {
  return record(record(record(tree).frameTree).frame);
}

export async function observeExactDocument(
  tabId: number,
  command: Command,
): Promise<ObservedTabFacts | undefined> {
  const before = mainFrame(await command("Page.getFrameTree", {}));
  const evaluated = await command("Runtime.evaluate", {
    expression: observationCode(),
    returnByValue: true,
  });
  const after = mainFrame(await command("Page.getFrameTree", {}));
  if (!sameDocument(before, after) || record(evaluated).exceptionDetails) return undefined;
  return decodeDocument(tabId, after, evaluated);
}

function sameDocument(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return Boolean(
    before.id &&
    before.loaderId &&
    before.id === after.id &&
    before.loaderId === after.loaderId &&
    before.url === after.url,
  );
}

function accountSupportFor(url: string): "exact" | "unsupported" {
  try {
    const host = new URL(url).hostname;
    return host === "x.com" || host === "twitter.com" ? "exact" : "unsupported";
  } catch {
    return "unsupported";
  }
}

function decodedAccount(login: boolean, raw: unknown): string | undefined {
  if (login || typeof raw !== "string") return undefined;
  return /^@[a-z0-9_]{1,15}$/i.test(raw) ? raw : undefined;
}

function decodeDocument(
  tabId: number,
  after: Record<string, unknown>,
  evaluated: unknown,
): ObservedTabFacts | undefined {
  const value = record(record(record(evaluated).result).value);
  if (value.url !== after.url || value.hasLoginForm === undefined) return undefined;
  const parsed = AccountDocumentSchema.safeParse({
    tabId,
    navigationEpoch: after.loaderId,
    url: after.url,
  });
  if (!parsed.success) return undefined;
  const document = parsed.data;
  const login = value.hasLoginForm === true || isLoginDocument(document.url);
  const account = decodedAccount(login, value.account);
  return {
    url: document.url,
    document,
    signedIn: login ? false : account ? true : "unknown",
    accountSupport: accountSupportFor(document.url),
    ...(account ? { account } : {}),
  };
}

export async function observeTabFacts(
  browser: BrowserControlService,
  _directory: string,
  input: { tabId: number; profile?: string | undefined },
): Promise<ObservedTabFacts | undefined> {
  if (!input.profile) return undefined;
  const link = browser.remoteViewLink();
  const resolved = await link
    .resolveRemoteViewTab(input.tabId, input.profile)
    .catch(() => undefined);
  if (
    !resolved ||
    resolved.target.clientInstanceId !== input.profile ||
    resolved.target.tabId !== input.tabId
  )
    return undefined;
  const channel = link.remoteViewChannel();
  return observeExactDocument(input.tabId, (method, params) =>
    channel.command(resolved.target, method, params),
  ).catch(() => undefined);
}

function siteMatches(site: string, url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === site || host.endsWith("." + site);
  } catch {
    return false;
  }
}

const MAX_EVIDENCE_LENGTH = 200;
const MAX_EVIDENCE_ITEMS = 20;

export function clipEvidence(value: string): string {
  if (value.length <= MAX_EVIDENCE_LENGTH) return value;
  return `${value.slice(0, MAX_EVIDENCE_LENGTH - 1)}…`;
}

export function clipEvidenceList(values: readonly string[] | undefined): string[] | undefined {
  if (!values?.length) return undefined;
  return values.slice(0, MAX_EVIDENCE_ITEMS).map(clipEvidence);
}

function observationEvidence(facts: ObservedTabFacts): string[] | undefined {
  const evidence: string[] = [];
  if (facts.signedIn === false) evidence.push("sign-in form or route observed");
  if (facts.accountSupport === "unsupported" && facts.signedIn === "unknown")
    evidence.push("account-observation-unsupported: no exact active-account marker for this site");
  return clipEvidenceList(evidence);
}

function observedFromFacts(
  site: string,
  facts: ObservedTabFacts,
  observedAt: string,
): SiteAccountObservation {
  const evidence = observationEvidence(facts);
  return {
    site,
    signedIn: facts.signedIn,
    document: facts.document,
    observedAt,
    ...(facts.account ? { account: facts.account } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

export async function observeSiteAccount(
  browser: BrowserControlService,
  directory: string,
  input: { site: string; account?: string; profile?: string; tabId?: number; signal?: AbortSignal },
): Promise<SiteAccountObservation> {
  const { site } = input;
  const observedAt = new Date().toISOString();
  const unknown = (reason: string): SiteAccountObservation => ({
    site,
    signedIn: "unknown",
    evidence: [clipEvidence(reason)],
    observedAt,
  });
  if (!input.profile || input.signal?.aborted) return unknown("exact browser profile unavailable");
  const session = sessionChatId("external", `readiness-${randomUUID()}`);
  await pin(browser, directory, session, input.profile);
  const profile = browser.browserOf(session);
  if (!profile) return unknown("exact browser profile unavailable");
  const tab = selectObservedTab(browser, profile, site, input.tabId);
  if (!tab) return unknown("no unambiguous target tab for the site");
  const facts = await observeTabFacts(browser, directory, { tabId: tab.tabId, profile });
  if (!facts || !siteMatches(site, facts.url) || input.signal?.aborted)
    return unknown("the target document could not be observed");
  return observedFromFacts(site, facts, observedAt);
}

function selectObservedTab(
  browser: BrowserControlService,
  profile: string,
  site: string,
  tabId: number | undefined,
) {
  const candidates = browser
    .remoteViewLink()
    .remoteViewTabs(profile)
    .filter(
      (tab) =>
        tab.browser === profile &&
        siteMatches(site, tab.url) &&
        (tabId === undefined || tab.tabId === tabId),
    );
  return candidates.length === 1 ? candidates[0] : undefined;
}
