// Graft's own page reads (page.read, page.challenges, bu.state's probes) are page code too, so the
// vault-fill lock used to refuse them and left the agent unable to read its own sign-up form. A
// read is let through only when its expression is exactly one of these built-in functions called
// with plain JSON data: agent code cannot change a character of it, so it cannot read a field.
import type { BrowserStep } from "@browserkit/protocol";
import * as readers from "./page-readers.js";
import { browserMediaChallengesApi } from "./code-api-media-challenges.js";
import { browserFastApi } from "./code-api-page.js";
import { browserListApi } from "./code-api-list.js";
import { browserControlsApi } from "./code-api-controls.js";
import { browserFormApi } from "./code-api-form.js";
import { browserScrollersApi } from "./code-api-scrollers.js";
import {
  FRAME_TEXT_READ,
  isTrustedLocatorExpression,
  preludeFunction,
  trustedLocatorSources,
  type TrustedLocatorReads,
} from "./trusted-locator-reads.js";

export { preludeFunction };

/** The same compaction page.read applies before sending its batch (code-api-read.ts). */
function compact(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("//"))
    .join("\n");
}

// The code runtime runs Graft's compiled files, while an extension bundle prints the same
// functions differently, so the extension build bakes in the runtime's spelling.
declare const __GRAFT_TRUSTED_READS__: TrustedReads | undefined;

interface TrustedReads {
  calls: string[];
  tokens: string[];
  locator: TrustedLocatorReads;
}

/** The built-in reads, spelled as this build of the code runtime sends them. */
export function trustedReadSources(): TrustedReads {
  const own = (fn: { toString(): string }) => fn.toString();
  const pieces = [
    readers.__readMetadata,
    readers.__readPageData,
    readers.__readMarkdown,
    readers.__expandRead,
    readers.__waitRead,
    readers.__readProbe,
    readers.__readWindowScroll,
    readers.__readBatch,
  ].map(own);
  const prelude = [
    preludeFunction(browserMediaChallengesApi, "__pageChallenge"),
    preludeFunction(browserFastApi, "__pageSelection"),
    preludeFunction(browserListApi, "__listStep"),
    preludeFunction(browserScrollersApi, "__scrollerStep"),
    // bu.clear(): finds a cookie banner or pop-up (its labels, never a field's value), then checks
    // the tagged control left.
    preludeFunction(browserControlsApi, "__pageControls"),
    preludeFunction(browserControlsApi, "__pageOverlay"),
    preludeFunction(browserControlsApi, "__overlayPresent"),
    // page.form() / site.form(): masks password fields and never exports live password values.
    preludeFunction(browserFormApi, "__pageFormCollect"),
    preludeFunction(browserFormApi, "__formSnapshotPage"),
    preludeFunction(browserFormApi, "__formTouch"),
  ].filter((text): text is string => Boolean(text));
  const all = [...pieces, ...prelude];
  const fns =
    "{expand: " +
    compact(own(readers.__expandRead)) +
    ", wait: " +
    compact(own(readers.__waitRead)) +
    ", markdown: " +
    compact(own(readers.__readMarkdown)) +
    ", data: " +
    compact(own(readers.__readPageData)) +
    ", metadata: " +
    compact(own(readers.__readMetadata)) +
    ", probe: " +
    compact(own(readers.__readProbe)) +
    "}";
  const anon = (fn: string) => fn.replace(/^function\s+[\w$]+\s*\(/, "function (");
  return {
    calls: [...all, ...all.map(compact), ...all.map(anon), ...all.map((fn) => compact(anon(fn)))],
    tokens: [fns, ...all],
    locator: trustedLocatorSources(),
  };
}

let cached: TrustedReads | undefined;

function reads(): TrustedReads {
  cached ??=
    typeof __GRAFT_TRUSTED_READS__ === "undefined" ? trustedReadSources() : __GRAFT_TRUSTED_READS__;
  return cached;
}

/** Whether an expression is a built-in read: `(fn)(args)`, args only JSON or built-in functions. */
export function isTrustedReadExpression(expression: string): boolean {
  if (isTrustedLocatorExpression(expression, reads().locator)) return true;
  return isTrustedCall(expression, reads());
}

function isTrustedCall(expression: string, cached: TrustedReads): boolean {
  for (const fn of cached.calls) {
    const head = `(${fn})(`;
    if (!expression.startsWith(head) || !expression.endsWith(")")) continue;
    let args = expression.slice(head.length, -1);
    // Longest first, so a function never matches inside the object of functions.
    for (const token of cached.tokens) args = args.split(token).join("null");
    try {
      JSON.parse(`[${args}]`);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// page.waitForLoadState / waitForLoad: the document's load state, nothing from a field. Compared
// with spaces removed, since the runtime and an extension bundle print them differently.
const LOAD_STATE_CHECKS = new Set([
  "(()=>document.readyState!=='loading')()",
  "(()=>document.readyState==='complete')()",
  "(function(){returndocument.readyState==='complete';})()",
  "(function(){returndocument.readyState;})()",
]);

// The stamp first()/nth().fill() puts on the element it picked, taken off again afterwards.
const UNSTAMP =
  /^document\.querySelectorAll\("\[data-v-9e2f41c7=\\"[a-z0-9]{1,40}\\"\]"\)\.forEach\(\(el\) => el\.removeAttribute\("data-v-9e2f41c7"\)\)$/;

/** A built-in wait or clean-up that reads no field value. */
export function isTrustedHelperExpression(expression: string): boolean {
  return LOAD_STATE_CHECKS.has(expression.replace(/\s+/g, "")) || UNSTAMP.test(expression);
}

/** A step that runs only a built-in read, never code the agent wrote. */
export function isTrustedRead(step: BrowserStep): boolean {
  if (step.op === "frames")
    return step.action === "evaluate" && step.expression === FRAME_TEXT_READ;
  if (step.op === "waitFor") return isTrustedHelperExpression(step.expression);
  return (
    step.op === "evaluate" &&
    (isTrustedReadExpression(step.expression) || isTrustedHelperExpression(step.expression))
  );
}
