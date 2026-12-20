/* eslint-disable complexity -- health classification maps observed facts and lease states explicitly */
import { has, type Args } from "browserkit/dist/args.js";
import type { DaemonHost } from "./host.js";
import { SpaceManager, type SpaceInfo } from "./space-manager.js";

// `graft space health`: one batch overview across every Space. Leases come from the local
// SpaceManager; auth/blocked state comes from facts observed in the profile's browser tab
// (never guessed from a cookie or URL alone). Explicit non-observed states (offline, unknown)
// are reported as such.

export type SpaceHealthStatus =
  "signed-in" | "logged-out" | "blocked" | "locked" | "stopped" | "offline" | "unknown";

export interface SpaceObservedFacts {
  observed?: boolean;
  url?: string | null;
  signedIn?: boolean | "unknown";
  loginForm?: boolean;
  blocked?: boolean;
  challenge?: string;
  account?: string;
  tabs?: number;
  error?: string;
  source?: string;
  observedAt?: string;
}

export interface SpaceHealthEntry {
  space: string;
  kind: SpaceInfo["kind"];
  profile?: string;
  status: SpaceHealthStatus;
  locked: boolean;
  states: SpaceHealthStatus[];
  lease?: SpaceInfo["lock"];
  observed?: SpaceObservedFacts;
  evidence: string[];
}

export interface ClassifySpaceHealthInput {
  space: SpaceInfo;
  observed?: SpaceObservedFacts | undefined;
  browserConnected?: boolean | undefined;
  browserError?: string | undefined;
}

/** Classifies one Space's health from observed facts and its live lease. */
export function classifySpaceHealth(input: ClassifySpaceHealthInput): SpaceHealthEntry {
  const { space, observed } = input;
  const states: SpaceHealthStatus[] = [];
  const evidence: string[] = [];
  if (space.locked) {
    states.push("locked");
    evidence.push(
      `exclusive lease held by ${space.lock?.owner ?? "another worker"}` +
        (space.lock?.session ? ` (session ${space.lock.session})` : ""),
    );
  }
  const blocked = observed?.blocked === true || Boolean(observed?.challenge);
  if (blocked) {
    states.push("blocked");
    evidence.push(
      observed?.challenge ? `challenge observed: ${observed.challenge}` : "blocked page observed",
    );
  }
  if (observed?.loginForm === true || observed?.signedIn === false) {
    states.push("logged-out");
    evidence.push(observed?.loginForm ? "sign-in form observed" : "signed-out state observed");
  } else if (observed?.signedIn === true) {
    states.push("signed-in");
    evidence.push(
      observed?.account
        ? `signed-in account observed: ${observed.account}`
        : "signed-in state observed",
    );
  }
  const unobserved = observed === undefined;
  if (input.browserError) evidence.push(input.browserError);
  if (input.browserConnected === false) {
    states.push("offline");
    evidence.push("browser profile is not connected");
  } else if (unobserved) {
    if (space.stoppedAt !== undefined && !space.locked) states.push("stopped");
    else states.push("unknown");
    evidence.push("no browser observation was collected");
  } else if (observed?.observed !== true || observed?.error) {
    if (observed?.error && /offline|not connected|no connected browser/i.test(observed.error)) {
      states.push("offline");
      evidence.push(observed.error);
    } else if (space.stoppedAt !== undefined && !space.locked) {
      states.push("stopped");
      evidence.push(
        observed?.error ? `observation unavailable: ${observed.error}` : "Space is stopped",
      );
    } else {
      states.push("unknown");
      evidence.push(
        observed?.error ? `observation unavailable: ${observed.error}` : "no observed page facts",
      );
    }
  } else if (!states.some((s) => s === "signed-in" || s === "logged-out" || s === "blocked")) {
    states.push("unknown");
    evidence.push("page observed but no sign-in or block fact was conclusive");
  }
  const primaryOrder: SpaceHealthStatus[] = [
    "blocked",
    "locked",
    "logged-out",
    "signed-in",
    "offline",
    "stopped",
    "unknown",
  ];
  const status = primaryOrder.find((candidate) => states.includes(candidate)) ?? "unknown";
  return {
    space: space.name,
    kind: space.kind,
    ...(space.profile ? { profile: space.profile } : {}),
    status,
    locked: space.locked,
    states,
    ...(space.lock ? { lease: space.lock } : {}),
    ...(observed ? { observed } : {}),
    evidence,
  };
}

export function spaceHealthProbeCell(): string {
  return `(async () => {
  const raw = await browser.tabs().catch(() => []);
  const tabs = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tabs) ? raw.tabs : []);
  const http = (tab) => /^https?:/i.test(String((tab && tab.url) || ""));
  const tab = tabs.find((item) => item && item.active && http(item)) || tabs.find(http);
  if (!tab) return { observed: false, tabs: tabs.length, error: "no http(s) tab open" };
  const tabId = tab.tabId ?? tab.id;
  if (tabId === undefined) return { observed: false, tabs: tabs.length, error: "tab id unavailable" };
  try {
    const page = await browser.tab(tabId);
    const facts = await page.evaluate(() => {
      const visible = (el) => el instanceof HTMLElement && el.getClientRects().length > 0;
      const hasLoginForm = [...document.querySelectorAll('input[type=password], input[autocomplete="one-time-code"], input[autocomplete="username"]')].some(visible);
      const title = document.title || "";
      const text = String((document.body && document.body.innerText) || "").slice(0, 6000);
      const challengeMatch = /just a moment|attention required|checking your browser|verify you are human|are you a robot|access denied|datadome|perimeterx|cf-chl/i.exec(title + " " + text);
      const selectors = ['[data-testid="SideNav_AccountSwitcher_Button"]', 'a[href*="/logout" i]', 'button[aria-label*="Account" i]', '[aria-label*="Account menu" i]'];
      let account = "";
      for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (el) {
          account = String(el.getAttribute("aria-label") || el.innerText || "").trim().replace(/\\s+/g, " ").slice(0, 80);
          if (account) break;
        }
      }
      return { url: location.href, hasLoginForm, challenge: challengeMatch ? challengeMatch[0] : "", account };
    });
    const value = facts && typeof facts === "object" ? facts : {};
    const signedIn = value.hasLoginForm ? false : value.account ? true : "unknown";
    return {
      observed: true,
      url: value.url || tab.url || null,
      loginForm: Boolean(value.hasLoginForm),
      blocked: Boolean(value.challenge),
      ...(value.challenge ? { challenge: String(value.challenge) } : {}),
      ...(value.account ? { account: String(value.account) } : {}),
      signedIn,
      tabs: tabs.length,
      source: "active-tab-dom",
      observedAt: new Date().toISOString(),
    };
  } catch (error) {
    return {
      observed: false,
      tabs: tabs.length,
      url: tab.url || null,
      error: String((error && error.message) || error).slice(0, 200),
    };
  }
})()`;
}

/** Turns the probe cell value into typed facts, keeping only observed fields. */
export function parseSpaceObservedFacts(raw: unknown): SpaceObservedFacts | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  const signedIn =
    value.signedIn === true
      ? true
      : value.signedIn === false
        ? false
        : value.signedIn === "unknown"
          ? "unknown"
          : undefined;
  return {
    observed: value.observed === true,
    ...(typeof value.url === "string" || value.url === null ? { url: value.url } : {}),
    ...(signedIn !== undefined ? { signedIn } : {}),
    ...(typeof value.loginForm === "boolean" ? { loginForm: value.loginForm } : {}),
    ...(typeof value.blocked === "boolean" ? { blocked: value.blocked } : {}),
    ...(typeof value.challenge === "string" ? { challenge: value.challenge } : {}),
    ...(typeof value.account === "string" ? { account: value.account } : {}),
    ...(typeof value.tabs === "number" ? { tabs: value.tabs } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(typeof value.source === "string" ? { source: value.source } : {}),
    ...(typeof value.observedAt === "string" ? { observedAt: value.observedAt } : {}),
  };
}

interface ConnectedBrowser {
  clientInstanceId: string;
  name?: string;
}

function browserSelectorFor(
  space: SpaceInfo,
  pinned: string | undefined,
  connected: ConnectedBrowser[],
): string | undefined {
  if (space.kind === "isolated" && space.profile) return space.profile;
  if (pinned) return pinned;
  if (connected.length === 1) return connected[0]?.name ?? connected[0]?.clientInstanceId;
  return connected.find((browser) => browser.name === "shared")?.name;
}

function browserConnected(
  space: SpaceInfo,
  selector: string | undefined,
  connected: ConnectedBrowser[],
): boolean {
  if (space.kind === "isolated" && space.profile)
    return connected.some(
      (browser) => browser.name === space.profile || browser.clientInstanceId === space.profile,
    );
  if (connected.length === 0) return false;
  if (!selector) return connected.length > 0;
  return connected.some(
    (browser) =>
      browser.name === selector ||
      browser.clientInstanceId === selector ||
      browser.clientInstanceId.startsWith(selector),
  );
}

export async function collectSpaceHealth(
  host: DaemonHost,
  manager: SpaceManager,
  options: { name?: string } = {},
): Promise<SpaceHealthEntry[]> {
  const spaces = await manager.list();
  const chosen = options.name ? spaces.filter((space) => space.name === options.name) : spaces;
  if (options.name && chosen.length === 0)
    throw new Error(`No Space named ${options.name}. See: graft space list`);
  let connected: ConnectedBrowser[] = [];
  let browsersError: string | undefined;
  try {
    const reply = await host.browsers();
    if (typeof reply.error === "string" && reply.error) browsersError = reply.error;
    connected = Array.isArray(reply.browsers) ? (reply.browsers as ConnectedBrowser[]) : [];
  } catch (error) {
    browsersError = `daemon/browser unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const entries: SpaceHealthEntry[] = [];
  for (const space of chosen) {
    const selector = browserSelectorFor(space, host.browser, connected);
    const isConnected = browserConnected(space, selector, connected);
    let observed: SpaceObservedFacts | undefined;
    let observationError: string | undefined;
    if (connected.length > 0 && (isConnected || (space.kind === "shared" && selector))) {
      try {
        const raw = await host.runInBrowser(spaceHealthProbeCell(), {
          session: "space-health",
          timeoutMs: 15_000,
          ...(selector ? { browser: selector } : {}),
        });
        observed = parseSpaceObservedFacts(raw);
        if (!observed) observationError = "browser probe returned no facts";
      } catch (error) {
        observationError = `browser probe failed: ${error instanceof Error ? error.message : String(error)}`;
      }
    } else if (!isConnected && space.kind === "isolated") {
      observationError = `browser profile ${space.profile ?? "(unnamed)"} is not connected`;
    } else if (connected.length === 0) {
      observationError = browsersError ?? "no connected browser";
    }
    if (observationError && !observed) observed = { observed: false, error: observationError };
    entries.push(
      classifySpaceHealth({
        space,
        observed,
        browserConnected: connected.length > 0 ? isConnected : false,
        ...(browsersError ? { browserError: browsersError } : {}),
      }),
    );
  }
  return entries;
}

export function formatSpaceHealth(entries: readonly SpaceHealthEntry[]): string {
  if (entries.length === 0) return "No Spaces. Create one: graft space create work --isolated";
  return entries
    .map((entry) => {
      const lease = entry.lease
        ? ` locked by ${entry.lease.owner} until ${new Date(entry.lease.expiresAt).toISOString()}`
        : "";
      const observed = entry.observed?.url ? ` at ${entry.observed.url}` : "";
      const evidence = entry.evidence.length ? ` (${entry.evidence.join("; ")})` : "";
      return `${entry.space.padEnd(16)} ${entry.kind.padEnd(8)} ${entry.status.padEnd(10)}${lease}${observed}${evidence}`;
    })
    .join("\n");
}

export function spaceHealthActionArgs(args: Args): { json: boolean; name?: string } {
  const name = args.positional[1];
  return {
    json: has(args, "json"),
    ...(name ? { name } : {}),
  };
}
