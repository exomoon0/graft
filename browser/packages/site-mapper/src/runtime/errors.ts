// The errors a site call can raise, and what kind of failure each one is, so callers know
// whether to sign in, hand off or repair.

import type { Challenge } from "../challenge.js";
import { BrowserNotConnected } from "./bridge.js";
import { captchaHandoff, type CaptchaHandoff } from "../why-broke.js";
import { isRateLimited } from "./limits.js";
import { softErrorReason, withNotes } from "./outcome.js";
import type { Operation } from "../types.js";
import { badRequestDetail, invalidInputNames } from "./bad-request.js";
import { formatBodySchemaIssues, type BodyValidationResult } from "./json-body.js";
import { MissingParams, type Params, type RuntimeResponse } from "./request.js";
import type { ReplayOutcomeCode } from "./replay-outcome.js";

export class HttpError extends Error {
  public replayCode?: ReplayOutcomeCode;
  constructor(
    public readonly operationId: string,
    public readonly response: RuntimeResponse,
  ) {
    const detail =
      response.json !== undefined ? JSON.stringify(response.json) : (response.text ?? "");
    super(`${operationId} answered HTTP ${response.status}: ${detail.slice(0, 300)}`);
    this.name = "HttpError";
  }
}

/** The site refused the call as signed out (401/403 even after renewing auth). */
export class SignedOut extends HttpError {
  constructor(operationId: string, response: RuntimeResponse) {
    super(operationId, response);
    this.name = "SignedOut";
    this.replayCode = "auth_expired";
    // A 401/403 also comes back when the site wants a sign-in header its own code adds; say both.
    this.message = `The site refused the call as not signed in: ${this.message}. Either the browser is signed out of it (sign in, then call again), or the site adds a sign-in header browserkit has not seen yet: use the site in a tab once so its header can be borrowed, or read the page instead.`;
  }
}

/** The site refused the call with a bot wall (Cloudflare, DataDome, PerimeterX, Akamai). */
export class Challenged extends HttpError {
  /** Invariant I-7: the wall goes to the person in Chrome, never to a retry or a solver. */
  readonly handoff: CaptchaHandoff;
  constructor(
    operationId: string,
    response: RuntimeResponse,
    public readonly wall: Challenge,
  ) {
    super(operationId, response);
    this.name = "Challenged";
    this.handoff = captchaHandoff(siteOf(response.url, operationId), wall, response.url);
    const named = `SITE_BLOCKED: A ${wall.vendor} bot wall answered ${operationId} (${wall.evidence})`;
    this.message = wall.repeat
      ? `${named}. A check already cleared in this tab; fresh browser needed.`
      : `${named}. There is nothing to repair: open the site in a tab, clear the check like a person would, then call again. Re-recording only teaches the wall. Tell the user in plain words that the site wants a human check, and wait for them to clear it.`;
  }
}

function siteOf(url: string | undefined, fallback: string): string {
  try {
    return url ? new URL(url).hostname : fallback;
  } catch {
    return fallback;
  }
}

/**
 * The site refused the inputs (400, or 422): its own words, the inputs it flagged, what the
 * operation declares and what was passed. A bad input is the caller's to fix, so it is an input
 * error, never a "broken site".
 */
export class BadRequest extends HttpError {
  readonly invalid: string[];
  constructor(
    operationId: string,
    response: RuntimeResponse,
    operation?: Operation,
    params: Params = {},
  ) {
    super(operationId, response);
    this.name = "BadRequest";
    this.invalid = invalidInputNames(response);
    this.message = `${this.message} ${badRequestDetail(operation, params, response)}`;
  }
}

/** The site answered 2xx with an error payload or a login wall inside it: not data, and not a
 * transport failure either — the recorded shape (or the sign-in) is what is wrong. */
export class SoftError extends HttpError {
  constructor(
    operationId: string,
    response: RuntimeResponse,
    public readonly reason: string,
  ) {
    super(operationId, response);
    this.name = "SoftError";
    this.replayCode = /sign-?in|log-?in|password/i.test(reason) ? "auth_expired" : "drifted";
    this.message =
      `${operationId} answered HTTP ${response.status} with an error inside it (${reason}), ` +
      `not data. Never replay or learn from it as a success: the site wants a sign-in or the ` +
      `recorded shape has drifted.`;
  }
}

/** The call's value, or the error its status actually is. A rate limit is not data. */
export function finishRead(
  id: string,
  response: RuntimeResponse,
  wall?: Challenge,
  call?: { operation?: Operation; params?: Params },
): unknown {
  if (wall) throw new Challenged(id, response, wall);
  if (isRateLimited(response)) throw rateLimited(id, response);
  if (response.status === 401 || response.status === 403) throw new SignedOut(id, response);
  if (response.status === 400 || response.status === 422)
    throw new BadRequest(id, response, call?.operation, call?.params);
  if (response.status >= 400 || response.status === 0) throw new HttpError(id, response);
  const soft = softErrorReason(response);
  if (soft) throw new SoftError(id, response, soft);
  return withNotes(response);
}

function rateLimited(id: string, response: RuntimeResponse): HttpError {
  const error = new HttpError(id, response);
  error.message = `RATE_LIMITED: ${id} answered HTTP ${response.status} with a rate limit. Next: wait and read again.`;
  return error;
}

/** A write reached the API runtime. Writes go through the site's page UI, never through SiteMapper. */
export class WriteThroughApi extends Error {
  constructor(operationId: string) {
    super(`${operationId} changes state; writes go through the site's page UI`);
    this.name = "WriteThroughApi";
  }
}

/** Pre-network JSON body schema validation error with missing fields, type errors and schema list. */
export class InvalidRequestBody extends Error {
  public readonly operationId: string;
  constructor(
    operation: Operation,
    public readonly validation: BodyValidationResult,
  ) {
    super(formatBodySchemaIssues(operation, validation));
    this.name = "InvalidRequestBody";
    this.operationId = operation.id;
  }
}

export type ErrorKind =
  "signed-out" | "challenged" | "missing-input" | "browser-offline" | "broken" | "failed";

/** What kind of failure an error is, so callers know what to do next. */
export function errorKind(error: unknown): ErrorKind {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  if (cause instanceof Error) return errorKind(cause);
  if (error instanceof Challenged) return "challenged";
  if (error instanceof SignedOut) return "signed-out";
  if (
    error instanceof MissingParams ||
    error instanceof BadRequest ||
    error instanceof InvalidRequestBody
  )
    return "missing-input";
  if (error instanceof BrowserNotConnected) return "browser-offline";
  if (error instanceof HttpError) return "broken";
  return "failed";
}
