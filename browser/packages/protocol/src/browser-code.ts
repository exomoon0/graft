import { z } from "zod";
import { BrowserTargetKeySchema } from "./browser-inventory.js";

// A browser_code cell runs inside the browser executor. Core sends the source once; the
// executor performs browser steps locally and calls back only for workspace and Core services.
export const BrowserCodeRunSchema = z
  .object({
    kind: z.literal("browser.code.run"),
    cellId: z.string().uuid(),
    chatId: z.string().uuid(),
    toolCallId: z.string().min(1).max(256),
    code: z.string().min(1).max(16000),
    targets: z.array(BrowserTargetKeySchema).max(64),
    timeoutMs: z.number().int().min(1000).max(600000),
    /** Per-run ad/tracker blocker override; omitted uses the extension setting (on by default). */
    adBlock: z.boolean().optional(),
    /** The chat, routine or session name for its tab group. */
    ownerTitle: z.string().min(1).max(120).optional(),
    /** Where this run's tabs go unless a step chooses: a background window or the user's window. */
    space: z.enum(["window", "tabs"]).optional(),
    /** The daemon's observed host/profile identity for this browser (never a secret). */
    connection: z
      .object({
        hostName: z.string().min(1).max(120),
        profileName: z.string().max(80).nullable(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserCodeRun = z.infer<typeof BrowserCodeRunSchema>;

export const BrowserCodeCancelSchema = z
  .object({ kind: z.literal("browser.code.cancel"), cellId: z.string().uuid(), reset: z.boolean() })
  .strict();

/** Executor → Core: a request the browser cannot serve itself (workspace files, upload paths, site scripts). */
export const BrowserCodeCallSchema = z
  .object({
    kind: z.literal("browser.code.call"),
    cellId: z.string().uuid(),
    callId: z.string().min(1).max(64),
    request: z.unknown(),
  })
  .strict();

export const BrowserCodeReplySchema = z
  .object({
    kind: z.literal("browser.code.reply"),
    cellId: z.string().uuid(),
    callId: z.string().min(1).max(64),
    value: z.unknown().optional(),
    error: z.string().max(20000).optional(),
  })
  .strict();

/** The last hop a cell reached; a deadline names it instead of failing as a black box. */
export const BrowserCodeStageSchema = z.enum([
  "sent",
  "received",
  "offscreen",
  "realm-ready",
  "evaluating",
  "result-sent",
]);
export type BrowserCodeStage = z.infer<typeof BrowserCodeStageSchema>;

export const BrowserCodeProgressSchema = z
  .object({
    kind: z.literal("browser.code.progress"),
    cellId: z.string().uuid(),
    steps: z.array(z.record(z.string(), z.unknown())).max(256),
    // True while the cell is handed off to the user; the cell deadline is paused meanwhile.
    waitingForUser: z.boolean().optional(),
    stage: BrowserCodeStageSchema.optional(),
  })
  .strict();

/** One mutating step a cell ran, as the retry-safety summary reports it. */
export const CompletedActionSchema = z
  .object({
    op: z.string().min(1).max(40),
    label: z.string().max(200).optional(),
    status: z.enum(["completed", "failed"]),
    write: z.boolean().optional(),
    /** A submit-like action (pay/send/submit/…): repeating it could apply it twice. */
    irreversible: z.boolean().optional(),
    /** Sent, then failed: it may already have reached the page. */
    uncertain: z.boolean().optional(),
  })
  .strict();
export type CompletedAction = z.infer<typeof CompletedActionSchema>;

export const BrowserCodeResultSchema = z
  .object({
    kind: z.literal("browser.code.result"),
    cellId: z.string().uuid(),
    output: z.string().max(1_100_000),
    /** Retry safety: a click/write reached the page before this cell failed. */
    actions_completed: z.boolean().optional(),
    completedActions: z.array(CompletedActionSchema).max(100).optional(),
    /** How many completed (click/write) steps ran before the cell ended; next to actions_completed. */
    completedSteps: z.number().int().nonnegative().max(10000).optional(),
    value: z.unknown().optional(),
    error: z.string().max(20000).optional(),
    reset: z.boolean().optional(),
    steps: z.array(z.record(z.string(), z.unknown())).max(256),
    /** How long the cell ran, in ms. */
    ms: z.number().nonnegative().optional(),
    opened: z.array(BrowserTargetKeySchema).max(64),
    openedUnused: z.array(BrowserTargetKeySchema).max(64).optional(),
    popupsUnused: z
      .array(z.object({ tabId: z.number().int(), url: z.string().max(8192) }).strict())
      .max(64)
      .optional(),
    /** Absolute paths of screenshots this cell saved. */
    screenshots: z.array(z.string().max(2000)).max(32).optional(),
    /** Tabs this run opened/closed, the ones still open, all tabs, and parked popups. */
    /** Local ad/tracker blocker state and requests it stopped for this cell's session. */
    adBlock: z
      .object({
        enabled: z.boolean(),
        blocked: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    tabStats: z
      .object({
        opened: z.number().int().nonnegative(),
        closed: z.number().int().nonnegative(),
        mine: z.array(z.number().int().nonnegative()).max(64),
        total: z.number().int().nonnegative(),
        popups: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type BrowserCodeResult = z.infer<typeof BrowserCodeResultSchema>;

// --- Retry safety (actions_completed) ---------------------------------------
// A cell that fails midway must say whether a click/write already reached the
// page, so the agent rereads instead of double-clicking a checkout or submit.

/** Steps that can change the page (reads, listings and attaches do not count). */
const MUTATING_OPS = new Set([
  "click",
  "hold",
  "fill",
  "paste",
  "press",
  "keys",
  "pointer",
  "select",
  "upload",
  "navigate",
  "openTab",
]);

const IRREVERSIBLE_WORDS =
  /\b(submit|pay|send|order|checkout|place|post|publish|delete|remove|confirm|book|buy|purchase|subscribe)\b/i;

type StepRecord = Record<string, unknown>;

function recordOf(value: unknown): StepRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as StepRecord)
    : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function elementName(element: StepRecord | undefined): string | undefined {
  if (!element) return undefined;
  if (element.kind === "locator")
    return [textOf(element.role), textOf(element.name) && JSON.stringify(element.name)]
      .filter(Boolean)
      .join(" ");
  if (element.kind === "query") return textOf(element.value);
  if (element.kind === "ref") return textOf(element.ref);
  if (typeof element.backendNodeId === "number") return String(element.backendNodeId);
  return textOf(element.name) ?? textOf(element.value);
}

function stepLabel(entry: StepRecord, op: string): string {
  const event = recordOf(entry.event);
  const labelled = textOf(event?.label);
  if (labelled) return labelled.slice(0, 200);
  const action = recordOf(entry.action) ?? {};
  const name = elementName(recordOf(action.element));
  const url = textOf(action.url);
  const key = textOf(action.key) ?? (typeof action.keys === "string" ? "keys" : undefined);
  const detail = name ?? url ?? key;
  return (detail ? `${op} ${detail}` : op).slice(0, 200);
}

function isIrreversible(entry: StepRecord, op: string, label: string): boolean {
  const action = recordOf(entry.action) ?? {};
  const element = recordOf(action.element);
  const words = `${label} ${elementName(element) ?? ""}`;
  // A click-ish step whose words name a commitment, or Enter on one.
  const submitLike = op === "click" || op === "hold" || op === "pointer";
  const enter =
    (op === "press" && /^(enter|numpadenter)$/i.test(textOf(action.key) ?? "")) ||
    (op === "keys" && /\n|\r|\{?Enter\}?/i.test(textOf(action.keys) ?? ""));
  return IRREVERSIBLE_WORDS.test(words) && (submitLike || enter);
}

/**
 * The mutating steps a cell actually ran, in order. A completed step counts;
 * a failed step counts only when it was sent and may have landed (its recorded
 * effect is unverifiable), never when it was refused before reaching the page.
 */
export function completedActionsOf(
  steps: readonly StepRecord[] | undefined,
  cap = 100,
): CompletedAction[] {
  const out: CompletedAction[] = [];
  for (const entry of steps ?? []) {
    if (out.length >= cap) break;
    if (!entry || typeof entry !== "object" || entry.internal === true || entry.loopFolded)
      continue;
    const action = recordOf(entry.action);
    const op = textOf(action?.op);
    if (!op || !MUTATING_OPS.has(op)) continue;
    const disposition = textOf(entry.disposition);
    const result = recordOf(entry.result);
    const effect = textOf(entry.effect) ?? textOf(result?.effect);
    const event = recordOf(entry.event);
    if (disposition === "failed") {
      if (effect !== "unverifiable") continue;
      const label = stepLabel(entry, op);
      out.push({
        op,
        label,
        status: "failed",
        write: true,
        uncertain: true,
        ...(isIrreversible(entry, op, label) ? { irreversible: true } : {}),
      });
      continue;
    }
    const completed =
      disposition === "completed" ||
      (disposition === undefined && entry.result !== undefined && entry.code === undefined);
    if (!completed) continue;
    const label = stepLabel(entry, op);
    out.push({
      op,
      label,
      status: "completed",
      ...(event?.write === true || MUTATING_OPS.has(op) ? { write: true } : {}),
      ...(isIrreversible(entry, op, label) ? { irreversible: true } : {}),
    });
  }
  return out;
}

/** Whether any click/write reached the page before the cell ended. */
export function actionsCompletedOf(steps: readonly StepRecord[] | undefined): boolean {
  return completedActionsOf(steps, 1).length > 0;
}

/** How many completed steps ran before the cell ended (the count behind actions_completed). */
export function completedStepsOf(steps: readonly StepRecord[] | undefined): number {
  return completedActionsOf(steps).length;
}

/** `completed_steps: 3` — the count a failure reports next to its nearest controls. */
export function completedStepsSummary(steps: readonly StepRecord[] | undefined): string {
  return `completed_steps: ${completedStepsOf(steps)}`;
}

/** One completed action as a retry-safety line names it. */
export function completedActionText(action: CompletedAction): string {
  const parts = [action.label ?? action.op];
  if (action.irreversible) parts.push("(irreversible)");
  if (action.uncertain) parts.push("(may have landed)");
  return parts.join(" ");
}

/**
 * The last useful page state in a cell's steps: the newest semantic view (or its
 * text), headed by its URL, capped. A timeout returns this instead of raw logs.
 */
export function lastStateExcerptOf(
  steps: readonly StepRecord[] | undefined,
  maxChars = 1600,
): string | undefined {
  for (let index = (steps?.length ?? 0) - 1; index >= 0; index--) {
    const entry = steps?.[index];
    const result = entry ? recordOf(entry.result) : undefined;
    if (!result || result.kind !== "semantic") continue;
    const view = textOf(result.view) ?? textOf(result.text);
    if (!view) continue;
    const action = entry ? recordOf(entry.action) : undefined;
    const url = textOf(result.url) ?? textOf(action?.url) ?? "";
    const body =
      view.length > maxChars
        ? `${view.slice(0, maxChars)}\n[last state excerpt truncated; bu.state() has the whole page]`
        : view;
    return `[last state]${url ? ` ${url}` : ""}\n${body}`;
  }
  return undefined;
}

/** `actions_completed: true; completed: click "Pay" (irreversible), …` (or the false form). */
export function completedActionsSummary(steps: readonly StepRecord[] | undefined, max = 6): string {
  const done = completedActionsOf(steps);
  if (!done.length)
    return "actions_completed: false (no click/write reached the page before this failure)";
  const shown = done.slice(0, max).map(completedActionText);
  const more = done.length > max ? `, +${done.length - max} more` : "";
  return `actions_completed: true; completed before the failure: ${shown.join(", ")}${more}`;
}

export interface BrowserCodeTraceFields {
  tabId?: number;
  /** Origin + path only: a query or fragment may carry a session token, so both go. */
  url?: string;
  actionsCompleted?: boolean;
}

function traceInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function traceUrl(raw: unknown): string | undefined {
  const text = textOf(raw);
  if (!text) return undefined;
  try {
    const parsed = new URL(text);
    return `${parsed.origin}${parsed.pathname}`.slice(0, 2048);
  } catch {
    return text.split("#")[0]?.split("?")[0]?.slice(0, 2048) || undefined;
  }
}

/**
 * The allowlisted trace fields of one browser-code result envelope (`graft trace`): the last
 * tab the cell touched, its page origin+path, and whether any click/write completed. Derived
 * from the envelope's own opened/steps/tabStats — never from the cell's return value, code or
 * arguments, so a trace line can hold these and nothing else.
 */
export function browserCodeTraceFields(envelope: unknown): BrowserCodeTraceFields {
  const record = recordOf(envelope);
  if (!record) return {};
  const steps = (Array.isArray(record.steps) ? record.steps : [])
    .map(recordOf)
    .filter((step): step is StepRecord => !!step);
  let tabId = traceInt(record.tabId);
  let url: string | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i] as StepRecord;
    const action = recordOf(step.action);
    tabId ??=
      traceInt(recordOf(action?.target)?.tabId) ?? traceInt(action?.tabId) ?? traceInt(step.tabId);
    url ??= traceUrl(recordOf(step.result)?.url) ?? traceUrl(action?.url);
    if (tabId !== undefined && url !== undefined) break;
  }
  if (tabId === undefined && Array.isArray(record.opened))
    for (let i = record.opened.length - 1; i >= 0 && tabId === undefined; i--)
      tabId = traceInt(recordOf(record.opened[i])?.tabId);
  if (tabId === undefined) {
    const mine = recordOf(record.tabStats)?.mine;
    if (Array.isArray(mine))
      for (let i = mine.length - 1; i >= 0 && tabId === undefined; i--) tabId = traceInt(mine[i]);
  }
  const actionsCompleted =
    typeof record.actions_completed === "boolean"
      ? record.actions_completed
      : Array.isArray(record.completedActions)
        ? record.completedActions.length > 0
        : typeof record.completedSteps === "number"
          ? record.completedSteps > 0
          : steps.length
            ? actionsCompletedOf(steps)
            : undefined;
  return {
    ...(tabId !== undefined ? { tabId } : {}),
    ...(url ? { url } : {}),
    ...(actionsCompleted !== undefined ? { actionsCompleted } : {}),
  };
}

// --- Recorder action metadata (`graft record` events.json) --------------------
// Screen recorders read the same envelope steps, with their timings. Only allowlisted
// metadata leaves: op, tab id, times, box/point/scroll, origin+path URL and a safe
// element label. Typed values, keys sequences, cookies, headers and evidence text
// never leave the envelope — a sensitive-labelled step carries no label at all.

/** One completed step's recorder metadata. Epoch-ms times on the trace clock. */
export interface BrowserCodeActionTrace {
  op: string;
  tabId?: number;
  tStart: number;
  tEnd?: number;
  box?: { x: number; y: number; width: number; height: number };
  point?: { x: number; y: number };
  scroll?: { direction: string; amount: number; before: number; after: number };
  /** Origin + path only: query/fragment dropped (they may carry a session token). */
  url?: string;
  /** Safe element label/key name only; absent for sensitive steps and typed values. */
  label?: string;
  /** Acted element's role/name where non-sensitive (never a typed value). */
  role?: string;
  name?: string;
}

/** Step ops a recording may carry as action events (reads like observe never became actions). */
const RECORDED_OPS = new Set([
  "click",
  "hold",
  "dblclick",
  "fill",
  "paste",
  "type",
  "press",
  "keys",
  "pointer",
  "scroll",
  "navigate",
  "openTab",
  "goto",
  "back",
  "forward",
  "reload",
  "select",
  "check",
  "uncheck",
  "switchTab",
  "selectTab",
  "tab-switch",
]);

const SENSITIVE_LABEL =
  /password|passcode|one[- ]?time|\botp\b|verification code|security code|secret|token|cookie|auth|credential|api[- ]?key|private[- ]?key|card number|cvv/i;

/** Key names that are metadata; a typed character sequence is a value and never leaves. */
const SAFE_KEYS = new Set([
  "enter",
  "tab",
  "escape",
  "esc",
  "backspace",
  "delete",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
  " ",
  "space",
  "spacebar",
]);

function safeKeyName(raw: unknown): string | undefined {
  const text = textOf(raw);
  if (!text) return undefined;
  const lower = text.trim().toLowerCase();
  if (SAFE_KEYS.has(lower)) return text.trim();
  if (/^f(?:[1-9]|1[0-2])$/i.test(text.trim())) return text.trim().toUpperCase();
  return undefined;
}

/** A label/role/name that carries no secret-shaped text, or undefined to drop it whole. */
function safeLabelText(raw: unknown): string | undefined {
  const text = textOf(raw)?.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!text || SENSITIVE_LABEL.test(text)) return undefined;
  if (/eyJ[\w-]+\.[\w-]+\.[\w-]+/.test(text)) return undefined;
  if (/\b(?:bearer|basic)\s+[\w~+/.=-]{8,}/i.test(text)) return undefined;
  if (/(?:password|passwd|secret|token|api[-_]?key)\s*[:=]/i.test(text)) return undefined;
  return text;
}

function traceBox(raw: unknown): BrowserCodeActionTrace["box"] {
  const box = recordOf(raw);
  const x = traceFinite(box?.x);
  const y = traceFinite(box?.y);
  const width = traceFinite(box?.width);
  const height = traceFinite(box?.height);
  return x !== undefined && y !== undefined && width !== undefined && height !== undefined
    ? { x, y, width, height }
    : undefined;
}

function tracePoint(raw: unknown): BrowserCodeActionTrace["point"] {
  const point = recordOf(raw);
  return typeof point?.x === "number" &&
    Number.isFinite(point.x) &&
    typeof point.y === "number" &&
    Number.isFinite(point.y)
    ? { x: point.x, y: point.y }
    : undefined;
}

function traceScroll(raw: unknown): BrowserCodeActionTrace["scroll"] {
  const scroll = recordOf(raw);
  if (!scroll) return undefined;
  const direction = textOf(scroll.direction);
  const amount = Number(scroll.amount);
  const before = Number(scroll.before);
  const after = Number(scroll.after);
  return direction && [amount, before, after].every(Number.isFinite)
    ? { direction: direction.slice(0, 10), amount, before, after }
    : undefined;
}

function traceFinite(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/**
 * The allowlisted per-step action metadata of one browser-code envelope, in step order.
 * Only completed steps count (a failed step is not in the clip); internal steps and
 * loop folds are skipped, as `completedActionsOf` skips them. Derived from the
 * envelope's own steps/result/event — never the cell's value, code or arguments.
 */
export function browserCodeActionsOf(envelope: unknown, cap = 256): BrowserCodeActionTrace[] {
  const record = recordOf(envelope);
  if (!record || !Array.isArray(record.steps)) return [];
  const out: BrowserCodeActionTrace[] = [];
  for (const rawStep of record.steps) {
    if (out.length >= cap) break;
    const step = recordOf(rawStep);
    if (!step || step.internal === true || step.loopFolded) continue;
    const action = recordOf(step.action);
    const op = textOf(action?.op);
    if (!op || !RECORDED_OPS.has(op)) continue;
    if (textOf(step.disposition) === "failed") continue;
    const tStart = traceFinite(step.tStart);
    if (tStart === undefined) continue;
    const event = recordOf(step.event);
    const target = recordOf(event?.target);
    const sensitive = event?.sensitive === true || SENSITIVE_LABEL.test(textOf(target?.name) ?? "");
    const role = sensitive ? undefined : safeLabelText(target?.role);
    const name = sensitive ? undefined : safeLabelText(target?.name);
    // fill/paste/type carry a typed value in the step: only the field's role/name may ride.
    const typed = op === "fill" || op === "paste" || op === "type";
    const keyLabel = op === "press" ? safeKeyName(action?.key) : undefined;
    const label =
      (sensitive ? undefined : (keyLabel ?? safeLabelText(event?.label))) ??
      (typed || sensitive ? undefined : name);
    const tabId =
      traceInt(step.tabId) ?? traceInt(recordOf(action?.target)?.tabId) ?? traceInt(action?.tabId);
    const tEnd = traceFinite(step.tEnd);
    const box = traceBox(step.box);
    const point =
      tracePoint(step.point) ??
      (box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : undefined);
    const scroll = traceScroll(step.scroll);
    const url =
      traceUrl(recordOf(step.result)?.url) ??
      traceUrl(action?.url) ??
      traceUrl(event?.site ? `https://${textOf(event.site)}` : undefined);
    out.push({
      op,
      ...(tabId !== undefined ? { tabId } : {}),
      tStart,
      ...(tEnd !== undefined ? { tEnd } : {}),
      ...(box ? { box } : {}),
      ...(point ? { point } : {}),
      ...(scroll ? { scroll } : {}),
      ...(url ? { url } : {}),
      ...(label ? { label } : {}),
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
    });
  }
  return out;
}
