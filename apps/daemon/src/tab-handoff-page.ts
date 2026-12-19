// Page-target checks for both tab viewer links and unified auth card links: Host, viewer
// cookie ownership, and the one-time link token rule (a spent token needs its viewer cookie).
import type { IncomingMessage, ServerResponse } from "node:http";
import { handoffViewerCookies, safeEqualCookie } from "./handoff-cookies.js";
import { sendStatusPage } from "./tab-handoff-http.js";
import type { Session, UnifiedRelaySession } from "./tab-handoff-types.js";

export type HandoffPageTarget =
  | { kind: "tab"; session: Session; token: string; unspent: boolean }
  | { kind: "unified"; session: UnifiedRelaySession; token: string; unspent: boolean };

function refuse(res: ServerResponse, status: number, heading: string, message: string): undefined {
  sendStatusPage(res, status, heading, message);
  return undefined;
}

export function pageTargetFor(input: {
  req: IncomingMessage;
  res: ServerResponse;
  hostAllowed: boolean;
  token: string | undefined;
  tabSession?: Session | undefined;
  unifiedSession?: UnifiedRelaySession | undefined;
  unspent: boolean;
}): HandoffPageTarget | undefined {
  if (!input.hostAllowed)
    return refuse(
      input.res,
      421,
      "Wrong host for this link",
      "This hand-off link must be opened on the host it was created for.",
    );
  const session = input.tabSession ?? input.unifiedSession;
  if (!session)
    return refuse(
      input.res,
      410,
      "This hand-off link has expired or been used",
      "Run graft handoff again for the same tab and browser profile to renew this link. Taken-over tabs stay paused until verified handback.",
    );
  const cookies = handoffViewerCookies(input.req);
  if (cookies.length && !cookies.some((cookie) => safeEqualCookie(session.viewerCookie, cookie)))
    return refuse(
      input.res,
      403,
      "This hand-off belongs to another session",
      "Open the link from the browser that first opened it, or ask Graft for a new link.",
    );
  if (!input.unspent && !cookies.length)
    return refuse(
      input.res,
      410,
      "This hand-off link has already been opened",
      "Refresh from the browser that opened it, or ask Graft for a new link.",
    );
  const token = input.token ?? "";
  if (input.tabSession)
    return { kind: "tab", session: input.tabSession, token, unspent: input.unspent };
  if (input.unifiedSession)
    return { kind: "unified", session: input.unifiedSession, token, unspent: input.unspent };
  return undefined;
}
