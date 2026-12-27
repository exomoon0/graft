import { SECRET_HEADERS } from "../redact.js";
import { isSealedValue } from "../sealed.js";
import { parseJson } from "../infer/schema.js";
import { ndjson } from "../infer/bodies.js";
import type { SecurityScheme } from "../types.js";
import { sharedBridge, type Bridge } from "./bridge.js";
import { followRedirects, type HopTarget, type SingleHop } from "./net-guard.js";
import { pinnedRequest } from "./pinned-request.js";
import type { RuntimeRequest, RuntimeResponse } from "./request.js";
import { PUBLIC_CLIENT_KEY_HEADER, cookieXsrfHeaders } from "../session-headers.js";
import { RunCookieJar, type SessionFile } from "./session.js";

// Two ways to make a call:
// - page: inside one of the site's own tabs in the user's browser. Cookies, CORS, CSRF and any
//   signing the site's code adds to fetch or XMLHttpRequest all apply. Works behind every login.
// - direct: from Node with an exported session (or nothing, for public endpoints). Fast and
//   needs no browser, but signed requests and fresh logins need the page.

export interface CallContext {
  /** Security schemes the operation uses, resolved by the transport where possible. */
  auth: SecurityScheme[];
  /** The page the site makes this call from: the tab is opened there. */
  home: string;
  via?: "fetch" | "xhr";
  /** In-page code that makes the call itself: `async (request) => ({ status, json })`. */
  signer?: string;
  /** Optional cancellation signal for aborting an in-flight call and cleaning up its tab. */
  signal?: AbortSignal;
}

export interface Transport {
  readonly name: "page" | "direct";
  /** True when this transport can run now (the page: a browser is connected). */
  connected?(): Promise<boolean>;
  send(request: RuntimeRequest, context: CallContext): Promise<RuntimeResponse>;
}

/**
 * A site's public client key (`x-airbnb-api-key`) reaches a page call only from the headers the
 * site's own code sent lately, which Graft sees in tabs it watched from their first load. With
 * none seen, the user's open tab can't supply it and the call was refused ("Invalid API key"):
 * a fresh background tab is opened instead, and its own startup calls carry the key.
 */
export function keyedTabCode(home: string, needs: readonly string[]): string {
  if (!needs.length) return "const __keyless = false;";
  const url = JSON.stringify(home);
  const wanted = JSON.stringify(needs.map((name) => name.toLowerCase()));
  return `
const __haveKeys = async () => { try { const __seen = (await __call({ sessionHeaders: { url: ${url} } }))?.headers ?? {}; return ${wanted}.every((name) => __seen[name]); } catch { return false; } };
const __keyless = !(await __haveKeys());
const __waitKeys = async () => { for (let __i = 0; __i < 20 && !(await __haveKeys()); __i++) await new Promise((r) => setTimeout(r, 250)); };`;
}

/** The request the engine's page call sends (native-browser-page-call.ts): data only, no code. */
export function pageCallRequest(
  request: RuntimeRequest,
  context: CallContext,
  crossSite: boolean,
): Record<string, unknown> {
  return {
    request: {
      url: request.url,
      method: request.method,
      headers: request.headers,
      ...(request.body !== undefined ? { body: request.body } : {}),
      ...(request.pageHeaders?.length ? { pageHeaders: request.pageHeaders } : {}),
    },
    auth: crossSite ? [] : context.auth,
    via: context.via ?? "fetch",
    crossSite,
  };
}

/**
 * A signed operation: the site's signer computes its own headers in the page. It never sees
 * borrowed sign-in headers, and nothing sealed is pasted into its code.
 */
export function signerExpression(request: RuntimeRequest, signer: string): string {
  const arg = {
    url: request.url,
    method: request.method,
    headers: unsealed(request.headers),
    ...(request.body !== undefined ? { body: request.body } : {}),
  };
  return `(${signer})(${JSON.stringify(arg)})`;
}

/** The cell that closes every owned pooled transport tab and forgets them (session end / idle). */
export const POOL_RELEASE_CODE = `
const __store = globalThis.__siteToApiTabs ?? {};
const __poolOpened = globalThis.__abilityOpened ?? [];
const __toClose = new Set([
  ...Object.values(__store).filter((__t) => __t && (__t.mine === true || __t.__ownedByPool === true || __poolOpened.includes(__t))),
  ...__poolOpened,
]);
globalThis.__siteToApiTabs = {};
globalThis.__abilityOpened = [];
for (const __tab of __toClose) {
  try { await browser.closeTab(__tab.tabId ?? __tab.id); } catch {}
}
true`;

function finish(raw: {
  status: number;
  headers?: Record<string, string>;
  text?: string;
  json?: unknown;
  url?: string;
}): RuntimeResponse {
  const response: RuntimeResponse = { status: raw.status, headers: raw.headers ?? {} };
  if (raw.url) response.url = raw.url;
  if (raw.json !== undefined) response.json = raw.json;
  else {
    const mime =
      Object.entries(raw.headers ?? {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] ??
      "";
    const json = /x-ndjson|jsonl|json-seq/i.test(mime) ? ndjson(raw.text) : parseJson(raw.text);
    if (json !== undefined) response.json = json;
    else if (raw.text !== undefined) response.text = raw.text;
  }
  return response;
}

/** How long a pooled transport tab idles before it closes itself (0: never). */
export const TRANSPORT_IDLE_MS = 120_000;

/**
 * Keeps one isolated, pool-owned background tab per site page origin: reused across calls in
 * this session — across calls, across cells and across processes (a pooled tab a dead process
 * left behind is adopted, and its duplicate siblings closed). User tabs are NEVER adopted,
 * navigated, focused, or closed. Keyless calls reuse the pooled tab too: waiting for the site's
 * public client key never justifies a second tab. The pooled tab closes when the transport goes
 * idle, fails/times out/cancels, or `releaseIdle()` runs.
 */
export { pageSessionFor } from "./session.js";

export class PageTransport implements Transport {
  readonly name = "page" as const;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly bridge: () => Promise<Bridge> = sharedBridge,
    private readonly session = "site-to-api",
    private readonly idleMs: number = TRANSPORT_IDLE_MS,
    /** Explicit connected-browser selector (name/id) every cell runs in; never another profile. */
    private readonly browser?: string,
  ) {}

  /** The bridge run options every cell this transport sends carries. */
  private runOptions(timeoutMs?: number): {
    session: string;
    timeoutMs?: number;
    browser?: string;
  } {
    return {
      session: this.session,
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(this.browser ? { browser: this.browser } : {}),
    };
  }

  /** Closes every pooled transport tab this session opened and forgets them. */
  async releaseIdle(): Promise<void> {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    try {
      await (await this.bridge()).run(POOL_RELEASE_CODE, this.runOptions(30_000));
    } catch {
      // The pooled tab is adopted (and its siblings closed) on the next call; a failed
      // release here must never fail the call that already answered.
    }
  }

  /** (Re)arms the idle close: one pooled tab per origin, gone `idleMs` after the last call. */
  private armIdleClose(): void {
    if (this.idleMs <= 0) return;
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.releaseIdle(), this.idleMs);
    this.idleTimer.unref?.();
  }

  /** True when a browser is connected to call from. */
  async connected(): Promise<boolean> {
    return (await (await this.bridge()).status()).browsers > 0;
  }

  /** Runs a cell with optional AbortSignal; cleans up pooled tabs and listeners on failure/cancel. */
  private async runCell(code: string, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      await this.releaseIdle();
      throw signal.reason ?? new Error("ABORTED: page transport call cancelled");
    }
    let settled = false;
    try {
      const bridge = await this.bridge();
      const runPromise = bridge.run(code, this.runOptions(timeoutMs));
      const result = signal
        ? await new Promise<unknown>((resolve, reject) => {
            const onAbort = () => {
              if (settled) return;
              settled = true;
              reject(signal.reason ?? new Error("ABORTED: page transport call cancelled"));
            };
            signal.addEventListener("abort", onAbort, { once: true });
            runPromise.then(
              (value) => {
                signal.removeEventListener("abort", onAbort);
                if (!settled) {
                  settled = true;
                  resolve(value);
                }
              },
              (error) => {
                signal.removeEventListener("abort", onAbort);
                if (!settled) {
                  settled = true;
                  reject(error);
                }
              },
            );
          })
        : await runPromise;
      this.armIdleClose();
      return result;
    } catch (error) {
      await this.releaseIdle();
      throw error;
    }
  }

  /**
   * The site's one isolated, pool-owned background tab for `home` in a cell, then `body` run
   * with it as `__tab`. Never adopts, navigates, focuses, or closes a user tab.
   */
  private cell(home: string, body: string, needs: readonly string[] = []): string {
    const origin = JSON.stringify(new URL(home).origin);
    return `
const __store = (globalThis.__siteToApiTabs ??= {});
const __poolOpened = (globalThis.__abilityOpened ??= []);
const __tabIdOf = (t) => { const target = t && typeof t === "object" && typeof t.target === "object" ? t.target : t; const id = target?.tabId ?? t?.tabId ?? t?.id; return typeof id === "number" ? id : undefined; };
const __incOf = (t) => { const target = t && typeof t === "object" && typeof t.target === "object" ? t.target : t; return target?.tabIncarnation ?? t?.tabIncarnation; };
${keyedTabCode(home, needs)}
let __created = false;
let __tab = __store[${origin}];
let __liveTabs;
const __getTabs = async () => (__liveTabs ??= typeof browser.tabs === "function" ? await browser.tabs() : []);
if (__tab) {
  const __owned = __tab.__ownedByPool === true || __tab.mine === true || __poolOpened.includes(__tab);
  if (!__owned) {
    __tab = undefined;
  } else {
    try {
      const __id = __tabIdOf(__tab);
      if (__id !== undefined) {
        const __listed = (await __getTabs()).find((t) => __tabIdOf(t) === __id);
        if (__listed) {
          const __mineInc = __incOf(__tab);
          const __listedInc = __incOf(__listed);
          if (__listed.heldByOther || __listed.mine === false || (__mineInc && __listedInc && __mineInc !== __listedInc)) {
            __tab = undefined;
          }
        }
      }
      if (__tab && (await __tab.inspect(() => location.origin)) !== ${origin}) __tab = undefined;
    } catch { __tab = undefined; }
  }
  if (!__tab) delete __store[${origin}];
}
if (!__tab) {
  // Adopt only an existing pool-owned tab (mine:true) on this origin, never a user tab.
  // Extra pooled siblings are closed; user tabs are never touched.
  try {
    const __same = (await __getTabs()).filter((t) => { try { return t.mine === true && !t.heldByOther && !t.graftUi && new URL(t.url).origin === ${origin}; } catch { return false; } });
    const __pooled = __same[0];
    if (__pooled) {
      await browser.attachTab(__pooled.target);
      __pooled.__ownedByPool = true;
      __tab = __pooled;
      __store[${origin}] = __tab;
      for (const __extra of __same.filter((t) => t !== __pooled)) {
        try { await browser.closeTab(__extra.tabId ?? __extra.id); } catch {}
      }
    }
  } catch { __tab = undefined; }
}
if (!__tab) {
  __tab = await browser.openTab(${JSON.stringify(home)}, { newTab: true, background: true, present: false });
  __created = true;
  if (__tab) __tab.__ownedByPool = true;
  __poolOpened.push(__tab);
  __store[${origin}] = __tab;
}
if (__keyless && !__tab.__keyWaited) { __tab.__keyWaited = true; await __waitKeys(); }
let __value;
try { __value = await (async () => (
${body}
))(); } catch (__err) {
  if (__created) {
    try { await browser.closeTab(__tab.tabId ?? __tab.id); } catch {}
    if (__store[${origin}] === __tab) delete __store[${origin}];
    const __idx = __poolOpened.indexOf(__tab);
    if (__idx !== -1) __poolOpened.splice(__idx, 1);
  }
  throw __err;
}
__value`;
  }

  /** Runs `expression` inside the site's isolated background tab for `home`. */
  async inPage(
    home: string,
    expression: string,
    timeoutMs = 120_000,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const code = this.cell(home, `await __tab.inspect(${JSON.stringify(expression)})`);
    return this.runCell(code, timeoutMs, signal);
  }

  /** One request sent by the engine from the site's isolated background tab; the cell never sees sign-in values. */
  async pageCall(
    home: string,
    call: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const body = `await __call({ pageCall: { target: __tab.target, ...${JSON.stringify(call)} } })`;
    const pageHeaders = (call.request as { pageHeaders?: string[] } | undefined)?.pageHeaders ?? [];
    const needs = pageHeaders.filter((name) => PUBLIC_CLIENT_KEY_HEADER.test(name));
    return this.runCell(this.cell(home, body, needs), 120_000, signal);
  }

  async send(request: RuntimeRequest, context: CallContext): Promise<RuntimeResponse> {
    const raw = await followRedirects({
      url: request.url,
      method: request.method,
      ...(request.body !== undefined ? { body: request.body } : {}),
      home: context.home,
      request: (hop) => this.pageHop(request, context, hop),
    });
    return finish(raw);
  }

  private async pageHop(
    request: RuntimeRequest,
    context: CallContext,
    hop: HopTarget,
  ): Promise<SingleHop> {
    const next: RuntimeRequest = { ...request, url: hop.url, method: hop.method };
    if (hop.crossSite) next.headers = crossSiteHeaders(next.headers);
    if (hop.body !== undefined) next.body = hop.body;
    else delete next.body;
    const raw = (
      context.signer && !hop.crossSite
        ? await this.inPage(
            context.home,
            signerExpression(next, context.signer),
            120_000,
            context.signal,
          )
        : await this.pageCall(
            context.home,
            pageCallRequest(next, context, hop.crossSite),
            context.signal,
          )
    ) as SingleHop;
    if (!raw || typeof raw.status !== "number") throw new Error("The page returned no response.");
    return raw;
  }
}

/**
 * Plain HTTP from Node, with the user's exported cookies, only when no browser is connected (or
 * the caller asks for it). It claims nothing: no user agent override, no made-up origin or referer.
 */
export class DirectTransport implements Transport {
  readonly name = "direct" as const;
  /** Run-local cookie jar: rotations live and die with this transport (one run), never in the
   * caller's exported session object. */
  private readonly jar: RunCookieJar;

  constructor(private session?: SessionFile) {
    this.jar = new RunCookieJar(session);
  }

  /** Swaps in a renewed session, re-seeding the run's jar from it. */
  useSession(session: SessionFile): void {
    this.session = session;
    this.jar.useSession(session);
  }

  private sessionValue(
    source: NonNullable<SecurityScheme["source"]>,
    home: string,
  ): string | undefined {
    if (source.kind === "constant") return source.value;
    if (source.kind === "cookie")
      return this.session?.cookies.find((c) => c.name === source.name)?.value;
    if (source.kind === "storage") return storageValue(this.session, new URL(home).origin, source);
    return undefined;
  }

  private authHeaders(context: CallContext, headers: Record<string, string>): void {
    for (const auth of context.auth) {
      if (!auth.source || !auth.key || headers[auth.key] !== undefined) continue;
      const value = this.sessionValue(auth.source, context.home);
      if (!value) continue;
      if (auth.type === "bearer")
        headers.authorization = /^bearer /i.test(value) ? value : `Bearer ${value}`;
      else if (auth.in === "header") headers[auth.key] = value;
    }
  }

  async send(request: RuntimeRequest, context: CallContext): Promise<RuntimeResponse> {
    const headers: Record<string, string> = {
      accept: "application/json, text/plain, */*",
      "accept-language": this.session?.language ?? "en-US,en;q=0.9",
      ...unsealed(request.headers),
    };
    this.authHeaders(context, headers);
    // Same as the page: the session's XSRF cookie goes into the header the site expects. Read
    // from the run's jar, so a cookie rotated earlier in this run is the one used.
    const host = new URL(request.url).hostname;
    const jarCookies = this.jar
      .cookies()
      .filter((item) => host.endsWith(item.domain.replace(/^\./, "")));
    Object.assign(
      headers,
      cookieXsrfHeaders((name) => jarCookies.find((item) => item.name === name)?.value, headers),
    );
    const raw = await followRedirects({
      url: request.url,
      method: request.method,
      ...(request.body !== undefined ? { body: request.body } : {}),
      home: context.home,
      request: (hop) => this.oneHop(headers, hop),
    });
    return finish(raw);
  }

  private async oneHop(headers: Record<string, string>, hop: HopTarget): Promise<SingleHop> {
    const hopHeaders = hopHeadersFor(headers, hop.crossSite);
    // The run's jar always applies (seeded empty without an exported session), so a redirect
    // chain's Set-Cookie rotations carry to the next hop of this run and nowhere else.
    const cookies = !hop.crossSite ? this.jar.header(hop.url) : "";
    if (cookies) hopHeaders.cookie = cookies;
    const response = await pinnedRequest({
      url: hop.url,
      method: hop.method,
      headers: hopHeaders,
      ...(hop.body !== undefined ? { body: hop.body } : {}),
      address: hop.address,
      host: hop.host,
      publicReach: hop.publicReach,
    });
    this.jar.store(hop.url, response.setCookies);
    const redirect = response.status >= 300 && response.status < 400;
    return {
      status: response.status,
      url: hop.url,
      headers: response.headers,
      location: response.location,
      ...(redirect ? {} : { text: response.text }),
    };
  }
}

/** A sealed handle or redacted value is only real in the page: never sent over plain HTTP. */
function unsealed(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([, value]) => !isSealedValue(value)));
}

function hopHeadersFor(
  headers: Record<string, string>,
  crossSite: boolean,
): Record<string, string> {
  return crossSite ? crossSiteHeaders(headers) : dropCookie(headers);
}

/** Headers that may leave the call's origin. Secrets, cookies, and origin stay behind. */
export function crossSiteHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => {
      const lower = name.toLowerCase();
      return !SECRET_HEADERS.test(lower) && lower !== "origin" && lower !== "referer";
    }),
  );
}

function dropCookie(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name.toLowerCase() !== "cookie"),
  );
}

function storageValue(
  session: SessionFile | undefined,
  origin: string,
  source: { storage: "localStorage" | "sessionStorage"; key: string; pointer?: string },
): string | undefined {
  const raw = session?.[source.storage]?.[origin]?.[source.key];
  if (raw === undefined || !source.pointer) return raw;
  let value: unknown = parseJson(raw);
  for (const key of source.pointer.split("/").slice(1))
    value = (value as Record<string, unknown> | undefined)?.[key === "*" ? "0" : key];
  return value === undefined || value === null ? undefined : String(value);
}
