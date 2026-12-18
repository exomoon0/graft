import type { BrowserStep } from "@browserkit/protocol";
import { BrowserActionError } from "./native-browser-common.js";
import { bringTabForward, send } from "./cdp/send.js";
import { withBrowserDebugger } from "./native-browser-session.js";
import { onEngineInstall } from "./native-engine-install.js";
import { SessionMap } from "./native-session-map.js";
import { isTrustedRead } from "./trusted-page-reads.js";

// A filled password field keeps arbitrary page code out of the document. The
// isolated probe returns booleans only; it never exports the field's value.
// Kept across service worker restarts: forgetting them locked the agent out of its own sign-up.
const typed = new SessionMap<Set<string>>(
  "graft-agent-typed",
  (values) => [...values],
  (values) => new Set(Array.isArray(values) ? values.map(String) : []),
);
const planted = new SessionMap<Set<string>>(
  "graft-planted-scripts",
  (ids) => [...ids],
  (ids) => new Set(Array.isArray(ids) ? ids.map(String) : []),
);
// Tabs where a password manager (Graft's vault, or Chrome's saved passwords) just filled a password.
// While that password still sits in a field, no agent code runs in the page: literal redaction
// cannot catch a value read back reversed, chunked or encoded, so the read itself is refused.
const vaultFilled = new SessionMap<boolean>(
  "graft-vault-filled",
  (value) => value,
  (value) => value === true,
);

/** Marks a tab as holding a vault-filled password until the field is emptied or the page goes. */
export function markVaultFill(tabId: number): void {
  vaultFilled.set(tabId, true);
}

/** DevTools calls that read nothing from the page: a screenshot shows a password as dots. */
const LEAVES_PAGE_ALONE = new Set([
  "Page.captureScreenshot",
  "Page.reload",
  "Page.navigate",
  "Page.stopLoading",
]);
const READ_ONLY_FRAME_ACTIONS = new Set(["list", "click", "fill", "snapshot"]);

/** Steps that run the agent's own code (or raw DevTools commands) inside the page. */
export function runsPageCode(step: BrowserStep): boolean {
  if (["evaluate", "waitFor", "siteScript", "event"].includes(step.op)) return true;
  if (step.op === "cdp") return !LEAVES_PAGE_ALONE.has(step.method);
  if (step.op === "frames") return !READ_ONLY_FRAME_ACTIONS.has(step.action);
  return false;
}

/** Text the agent typed itself is no secret from it: a password it chose for a new account. */
export function noteAgentText(step: BrowserStep): void {
  const text =
    step.op === "fill"
      ? step.value
      : step.op === "paste"
        ? step.text
        : step.op === "keys"
          ? step.keys
          : step.op === "frames" && step.action === "fill"
            ? step.value
            : undefined;
  if (!text || !("target" in step)) return;
  const values = typed.get(step.target.tabId) ?? new Set<string>();
  values.add(text);
  typed.set(step.target.tabId, values);
}

/**
 * Whether the agent typed this value into the tab itself, in one step or across several
 * (keyboard.type, pressSequentially, a fill): a password it chose for a new account.
 */
export function agentTyped(tabId: number, value: string): boolean {
  const values = [...(typed.get(tabId) ?? [])];
  return values.includes(value) || values.join("").includes(value);
}

/** Whether the agent typed anything into the tab: only then can a click submit its password. */
export function agentTypedIn(tabId: number): boolean {
  return (typed.get(tabId)?.size ?? 0) > 0;
}

/** A script the agent registered to run on every new document of this tab. */
export function notePlantedScript(tabId: number, result: unknown): void {
  const id = (result as { identifier?: unknown } | undefined)?.identifier;
  if (typeof id !== "string") return;
  const ids = planted.get(tabId) ?? new Set<string>();
  ids.add(id);
  planted.set(tabId, ids);
}

export function forgetPasswordLock(tabId: number): void {
  typed.delete(tabId);
  planted.delete(tabId);
  vaultFilled.delete(tabId);
}
onEngineInstall(() => chrome.tabs.onRemoved.addListener(forgetPasswordLock));

// Runs in every frame, in the extension's isolated world. Marks the document when a password
// field holds a value the agent did not type (or when told to), and says whether agent code ran.
function probe(
  known: string[],
  mark: boolean,
  agent: boolean,
): { password: boolean; agent: boolean; filled: boolean } {
  const page = window as unknown as Record<string, boolean | undefined>;
  const dom = (globalThis as { chrome?: { dom?: typeof chrome.dom } }).chrome?.dom;
  const shadowOf = (el: Element) => {
    if (!(el instanceof HTMLElement)) return el.shadowRoot;
    try {
      return (dom?.openOrClosedShadowRoot?.(el) as ShadowRoot | null) ?? el.shadowRoot;
    } catch {
      return el.shadowRoot;
    }
  };
  const filled = (root: Document | ShadowRoot): boolean => {
    let any = false;
    for (const input of root.querySelectorAll("input")) {
      if (input.type !== "password" || !input.value || known.includes(input.value)) continue;
      any = true;
    }
    for (const el of root.querySelectorAll("*")) {
      const shadow = shadowOf(el);
      if (shadow && filled(shadow)) any = true;
    }
    return any;
  };
  const filledNow = filled(document);
  if (mark || filledNow) page.__uxPasswordPage = true;
  const ran = page.__uxAgentCode === true;
  if (agent) page.__uxAgentCode = true;
  return {
    password: page.__uxPasswordPage === true,
    agent: ran,
    filled: filledNow,
  };
}

// executeScript over all frames answers only once every frame has run, so one stuck frame (an ad or
// tracker iframe in a busy renderer) held every page command for a minute. All frames get a short
// bound; past it, each frame is probed on its own and a frame from another site that still does not
// answer is skipped: code in the top page could not read its fields anyway.
const PROBE_MS = 2500;
interface ProbeState {
  password: boolean;
  agent: boolean;
  filled: boolean;
}
type ProbeResult = chrome.scripting.InjectionResult<ProbeState>;

function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  return Promise.race([work, new Promise<undefined>((done) => setTimeout(done, ms, undefined))]);
}

async function probeFrames(
  tabId: number,
  options: { mark?: boolean; agent?: boolean },
): Promise<ProbeResult[]> {
  const run = (target: chrome.scripting.InjectionTarget) =>
    chrome.scripting.executeScript({
      target,
      world: "ISOLATED",
      func: probe,
      args: [[...(typed.get(tabId) ?? [])], options.mark ?? false, options.agent ?? false],
    }) as Promise<ProbeResult[]>;
  const all = await within(PROBE_MS, run({ tabId, allFrames: true }));
  if (all) return all;
  const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
  const top = frames.find((frame) => frame.frameId === 0);
  const origin = (url: string | undefined) => {
    try {
      return new URL(url ?? "").origin;
    } catch {
      return "";
    }
  };
  const answers = await Promise.all(
    frames.map(async (frame) => ({
      frame,
      result: await within(
        PROBE_MS,
        run({ tabId, frameIds: [frame.frameId] }).then(
          (items) => items[0],
          (error: unknown) => ({ frameId: frame.frameId, error }) as unknown as ProbeResult,
        ),
      ),
    })),
  );
  const silent = answers.filter(
    (item) =>
      !item.result && (item.frame.frameId === 0 || origin(item.frame.url) === origin(top?.url)),
  );
  if (silent.length)
    throw new Error(`the page did not answer the check within ${(2 * PROBE_MS) / 1000} s`);
  return answers.flatMap((item) => (item.result ? [item.result] : []));
}

async function probeTab(
  tabId: number,
  options: { mark?: boolean; agent?: boolean },
): Promise<ProbeState> {
  const results = await probeFrames(tabId, options);
  // The top page must answer; a frame the probe could not run in has nothing it could read.
  const top = results.find((item) => item.frameId === 0);
  if (!top?.result) {
    const reason = (top as { error?: unknown } | undefined)?.error;
    throw new Error(top ? `the check failed in the page: ${String(reason)}` : "no top frame");
  }
  const states = results.flatMap((item) => (item.result ? [item.result as ProbeState] : []));
  return {
    password: states.some((state) => state.password),
    agent: states.some((state) => state.agent),
    filled: states.some((state) => state.filled),
  };
}

/** Blocks arbitrary reads while a browser-owned password is present. */
export async function guardPageCode(step: BrowserStep): Promise<boolean> {
  if (!runsPageCode(step) || !("target" in step)) return false;
  const tabId = step.target.tabId;
  await typed.ready;
  await vaultFilled.ready;
  const state = await checkedProbe(tabId);
  if (state.filled) {
    if (isTrustedRead(step)) return false;
    throw new BrowserActionError(
      "SECRET_ON_PAGE",
      "A browser-owned password is still in this page. Submit the form, clear the field, or navigate away before running page code.",
    );
  }
  // Reload a document that held a password before allowing arbitrary code in it.
  vaultFilled.delete(tabId);
  if (!state.password) return false;
  await reload(tabId);
  return true;
}

/** Chrome's answer when the page's document went away mid-check (it navigated, reloaded or was discarded). */
export function documentReplaced(message: string): boolean {
  return /frame with id \d+ was removed|frame was removed|no top frame|no frame with id/i.test(
    message,
  );
}

/** Chrome's answer when the tab shows its own error page (the load failed: DNS, proxy, offline). */
export function showsErrorPage(message: string): boolean {
  return /showing error page|chrome-error:\/\//i.test(message);
}

/**
 * The probe, once more after a moment when the page was being replaced. A page Graft still
 * cannot check runs no code either way; only the reason differs.
 */
function unansweredPage(): BrowserActionError {
  const seconds = (4 * PROBE_MS) / 1000;
  return new BrowserActionError(
    "TIMEOUT",
    `The page did not answer within ${seconds} s (a busy page, or a background tab Chrome paused), so no code ran in it; the cell is still running: try again, or bring the tab to the front.`,
  );
}

async function checkedProbe(tabId: number): Promise<ProbeState> {
  let brought = false;
  for (let attempt = 0; ; attempt++) {
    try {
      return await probeTab(tabId, { agent: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/did not answer the check/.test(message)) {
        if (!brought) {
          brought = true;
          bringTabForward(tabId);
          continue;
        }
        throw unansweredPage();
      }
      if (showsErrorPage(message)) {
        throw new Error(
          `NETWORK: the page did not load (the tab shows Chrome's error page), so no code ran in it; check the URL or connection and navigate again (${message})`,
        );
      }
      const replaced = documentReplaced(message);
      if (replaced && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      throw new Error(
        replaced
          ? `TARGET_LOST: the page was being replaced (it navigated, reloaded or was discarded), so no code ran in it; wait for it to load (page.waitForLoadState()) and try again (${message})`
          : `PASSWORD_PAGE: could not check this page for a typed password, so code cannot run in it (${message})`,
      );
    }
  }
}

async function reload(tabId: number): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.webNavigation.onDOMContentLoaded.removeListener(ready);
      resolve();
    };
    const ready = (event: { tabId: number; frameId: number }) => {
      if (event.tabId === tabId && event.frameId === 0) done();
    };
    const timer = setTimeout(done, 15_000);
    chrome.webNavigation.onDOMContentLoaded.addListener(ready);
    chrome.tabs.reload(tabId).catch(done);
  });
}

async function removePlanted(tabId: number): Promise<void> {
  const ids = planted.get(tabId);
  if (!ids?.size) return;
  await withBrowserDebugger(tabId, async (debuggee) => {
    for (const identifier of ids)
      await send(
        debuggee,
        "Page.removeScriptToEvaluateOnNewDocument",
        { identifier },
        { label: "removePlanted" },
      ).catch(() => undefined);
  });
  planted.delete(tabId);
}

function patternMatches(pattern: string, url: string): boolean {
  if (pattern === "<all_urls>") return /^(https?|file|ftp):/i.test(url);
  const parts = /^(\*|https?|file|ftp|wss?):\/\/([^/]*)(\/.*)?$/i.exec(pattern);
  if (!parts) return false;
  const [, scheme = "*", host = "", path = "/*"] = parts;
  const escape = (text: string) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const hostSource =
    host === "*"
      ? "[^/]*"
      : host.startsWith("*.")
        ? `(?:[^/]*\\.)?${escape(host.slice(2))}`
        : escape(host);
  const schemeSource = scheme === "*" ? "https?" : escape(scheme);
  const pathSource = path.split("*").map(escape).join(".*");
  return new RegExp(`^${schemeSource}:\\/\\/${hostSource}(?::\\d+)?${pathSource}$`, "i").test(url);
}

/** Scripts registered to run on this page (boosts, site scripts): any could read the field. */
async function pageScripts(url: string): Promise<string[]> {
  if (boostedScripts) return boostedScripts(url).catch(() => []);
  const api = (globalThis as { chrome?: { userScripts?: typeof chrome.userScripts } }).chrome
    ?.userScripts;
  const scripts = await api?.getScripts().catch(() => []);
  return (scripts ?? [])
    .filter(
      (script) =>
        (script.matches ?? []).some((pattern) => patternMatches(pattern, url)) &&
        !(script.excludeMatches ?? []).some((pattern) => patternMatches(pattern, url)),
    )
    .map((script) => script.id);
}

/**
 * Which boost scripts really run on a URL, from the boost engine's own site rules. Chrome's
 * userScripts matches are widened to the whole host (paths are checked inside the page), so the
 * registered list would flag a boost scoped to /x3/* on every page of the host and block an
 * unrelated sign-in there with PAGE_SCRIPTS.
 */
let boostedScripts: ((url: string) => Promise<string[]>) | undefined;

export function setBoostedPageScripts(
  resolve: ((url: string) => Promise<string[]>) | undefined,
): void {
  boostedScripts = resolve;
}

/**
 * Before a sign-in types anything: refuses while page scripts run on the page (their ids are
 * returned), reloads the page when agent code ran in it, then marks it as a password page.
 */
export async function prepareSignIn(tabId: number, url: string): Promise<string[] | undefined> {
  const scripts = await pageScripts(url);
  if (scripts.length) return scripts;
  const state = await probeTab(tabId, {}).catch(() => ({
    password: false,
    agent: true,
    filled: false,
  }));
  if (state.agent || planted.get(tabId)?.size) {
    await removePlanted(tabId);
    await reload(tabId);
  }
  await probeTab(tabId, { mark: true });
  return undefined;
}

/** After signing in: a page that is still the same document is reloaded, clearing its memory. */
export async function finishSignIn(tabId: number): Promise<void> {
  const state = await probeTab(tabId, {}).catch(() => ({
    password: true,
    agent: false,
    filled: true,
  }));
  if (state.password) await reload(tabId);
}
