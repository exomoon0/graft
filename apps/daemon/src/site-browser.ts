import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import {
  BrowserNotConnected,
  handleSiteMapperRequest,
  isSiteMapperRequest,
  useBrowser,
  type Bridge,
} from "@browserkit/tools/site-to-api";
import { clampTimeoutMs } from "@graft/protocol";
import { createGraftHostHandler } from "./host-requests.js";
import { originRateLimiter, rateLimitSiteUrl } from "./origin-rate-limit.js";

// site-to-api and browser-crawl run small pieces of browser code in named sessions. In Graft they
// run in the user's Chrome through the same executor as browser_code: each (session, name) pair
// gets its own runtime, so a crawl's parallel tabs and an API call never share variables with the
// caller's own browser_code cells.

export type BrowserCodeCell = {
  code: string;
  timeoutMs: number;
  ownerTitle?: string;
  onCall: (request: unknown, signal?: AbortSignal) => Promise<unknown>;
  onProgress: (steps: Record<string, unknown>[]) => void;
};

export type BrowserInput =
  | { steps: unknown[] }
  | { release: true; reset?: boolean; tidy?: boolean }
  | { siteScript: unknown }
  | { browserInfo: true }
  | { codeCell: BrowserCodeCell };

export type BrowserToolRunner = (
  chatId: string,
  toolCallId: string,
  input: BrowserInput,
  signal?: AbortSignal,
) => Promise<string>;

const sessions = new AsyncLocalStorage<{ chatId: string }>();
/** A crawl worker session that must run in a named browser, set for the duration of bridge.run. */
const namedBrowser = new Map<string, string>();
const BACKGROUND = "graft-background";
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;

function boundedCellTimeout(requested: number | undefined): number {
  const wanted = Math.min(Math.max(requested ?? 60_000, MIN_TIMEOUT_MS), MAX_TIMEOUT_MS);
  const timeoutMs = clampTimeoutMs(wanted).timeoutMs;
  if (timeoutMs <= 0) throw new Error("Not run: the cell timeout is invalid.");
  return timeoutMs;
}

/** A stable UUID for a session's named runtime (the executor keys runtimes by session id). */
export function sessionChatId(chatId: string, session: string): string {
  const hex = createHash("sha256").update(`${chatId}\u0000${session}`).digest("hex");
  // Shaped as a version 5 UUID so the protocol's validation accepts it.
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

interface CellOutput {
  error?: string;
  detail?: string;
  value?: unknown;
}

/** The session whose browser pin a nested crawl call should copy. */
export function browserParentChat(): string | undefined {
  return sessions.getStore()?.chatId;
}

/** The profile a worker session was asked to use, while its cell is in flight. */
export function browserNamedFor(chatId: string): string | undefined {
  return namedBrowser.get(chatId);
}

export function graftBridge(run: BrowserToolRunner): Bridge {
  return {
    async run(code, options = {}) {
      const chatId = sessions.getStore()?.chatId ?? BACKGROUND;
      const timeoutMs = boundedCellTimeout(options.timeoutMs);
      const child = sessionChatId(chatId, options.session ?? "default");
      const host = createGraftHostHandler({
        source: "external",
        siteMapper: (request) => siteMapperRequest(chatId, request),
      });
      if (options.browser) namedBrowser.set(child, options.browser);
      try {
        const output = await run(child, `site-${randomUUID()}`, {
          codeCell: {
            code,
            timeoutMs,
            ...(options.session?.startsWith("site-to-api")
              ? { ownerTitle: "Mapping" }
              : options.session === "browser-crawl-check"
                ? { ownerTitle: "Site check" }
                : {}),
            onCall: (request) =>
              host(request, {
                source: "external",
                scope: chatId,
                ...(options.browser ? { browser: options.browser } : {}),
              }) ?? Promise.resolve({ error: "UNSUPPORTED" }),
            onProgress: () => undefined,
          },
        });
        const cell = JSON.parse(output) as CellOutput;
        if (cell.error === "BROWSER_OFFLINE")
          throw new BrowserNotConnected("Graft's browser is not connected.");
        if (cell.error) throw new Error(cell.detail ? `${cell.error}: ${cell.detail}` : cell.error);
        return cell.value;
      } finally {
        namedBrowser.delete(child);
      }
    },
    status: () => Promise.resolve({ browsers: 1 }),
    close: () => undefined,
  };
}

/** Routes every site-to-api and browser-crawl browser call through Graft's executor. */
export function installGraftBrowser(run: BrowserToolRunner | undefined): void {
  if (run) useBrowser(graftBridge(run));
}

/** Runs tool work with browser calls attributed to this session. */
export function inChat<T>(chatId: string, work: () => Promise<T>): Promise<T> {
  return sessions.run({ chatId }, work);
}

const NETWORK_SITE_MAPPER = new Set([
  "call",
  "watch",
  "write",
  "action",
  "channel",
  "heal",
  "undo",
  "rewind",
  "export",
]);

function siteMapperTarget(request: {
  siteMapper: string;
  site?: string;
  url?: string;
}): string | undefined {
  if (!NETWORK_SITE_MAPPER.has(request.siteMapper)) return undefined;
  return rateLimitSiteUrl(request.site, request.url);
}

function limitedSiteMapper(
  limiter: NonNullable<ReturnType<typeof originRateLimiter>>,
  target: string,
  work: () => Promise<unknown>,
): Promise<unknown> {
  return limiter.acquire(target).then(
    () =>
      work().then(
        (result) => {
          try {
            limiter.recordResponse(target, 200);
          } catch {
            // A limiter write must never turn a completed site call into a failure.
          }
          return result;
        },
        (error: unknown) => {
          try {
            const message = error instanceof Error ? error.message : String(error);
            if (/RATE_LIMITED|HTTP 429|\b429\b/i.test(message)) {
              limiter.recordResponse(target, 429);
            }
          } catch {
            // Best effort only.
          }
          throw error;
        },
      ),
    (error: unknown) => {
      throw error;
    },
  );
}

/** Browser code's siteMapper.call / watch requests (cells and watcher checks), run for this session. */
export function siteMapperRequest(chatId: string, request: unknown): Promise<unknown> | undefined {
  if (!isSiteMapperRequest(request)) return undefined;
  const limiter = originRateLimiter();
  const target = limiter ? siteMapperTarget(request) : undefined;
  const work = () => inChat(chatId, () => handleSiteMapperRequest(request));
  return limiter && target ? limitedSiteMapper(limiter, target, work) : work();
}
