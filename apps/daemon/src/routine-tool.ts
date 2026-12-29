import { tokenizer } from "acorn";
import { failingRoutines, lastRunOf, runRoutineNow } from "./routine-run-status.js";
import { scrubSecrets } from "@graft/protocol";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  asChatId,
  type ChatRecord,
  type GraftProductStore,
  type ChatId,
  type RoutineRecord,
  type RoutineOwnerScope,
} from "@graft/domain";
import {
  inferRoutineEffect,
  optionalBoolean,
  parseEffect,
  assertWebhookResolves,
  parseWebhook,
} from "./routine-fields.js";
import { optionalListen } from "./routine-listen.js";
import { nextRoutineOccurrence, parseRoutineSchedule } from "./routine-schedule.js";
import { deleteChangeSetsOwner } from "./host-requests.js";
import { watcherHistoryCall, type WatcherHistorySource } from "./watcher-history.js";

// Routines (watchers) for outside agents (the CLI and MCP). A routine created this way lives in a
// chat scope the same caller created (origin cli or mcp) as a bare store draft — there is no
// embedded agent behind it. Its check runs on schedule with no model; when it passes, the daemon
// raises an attention alert, fires the watcher event and POSTs the webhook if one is set. Pause
// and delete are limited to routines whose scope has the caller's own origin, so an outside agent
// cannot manage the user's routines.

export const EXTERNAL_ROUTINE_TOOL = {
  name: "routine",
  description:
    "Create, list, pause, resume, delete or run now a Graft watcher, or read its history. Its executable check (browser code or a shell command) runs on schedule with no model; when it passes, the daemon alerts the user, fires the watcher event (graft mcp) and POSTs the webhook if set. Create requires an executable check (browser code, checkShell or a notification listen). List, run and history are scoped to the authenticated watcher owner and selected profile. list shows each one's last run (state, error). history reads SQLite time-series entries by watcher name or id: timestamp, outcome (fired/unmet/failed), extracted values, summary/diff; secrets are redacted and retention is bounded.",
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["create", "list", "get", "pause", "resume", "delete", "run", "failing", "history"],
      },
      routineId: { type: "string", maxLength: 100 },
      name: {
        type: "string",
        maxLength: 200,
        description: "Watcher name or routine id, for history.",
      },
      since: {
        anyOf: [{ type: "string", maxLength: 40 }, { type: "number" }],
        description: "History lower bound (inclusive): ISO time or epoch milliseconds.",
      },
      until: {
        anyOf: [{ type: "string", maxLength: 40 }, { type: "number" }],
        description: "History upper bound (exclusive): ISO time or epoch milliseconds.",
      },
      field: { type: "string", maxLength: 100, description: "History: one extracted field." },
      limit: { type: "integer", minimum: 1, maximum: 1000 },
      lastN: { type: "integer", minimum: 1, maximum: 1000 },
      bucketMs: { type: "integer", minimum: 1 },
      raw: { type: "boolean", description: "History: raw points instead of grouped entries." },
      chatId: { type: "string", maxLength: 100 },
      title: { type: "string", maxLength: 120 },
      instruction: { type: "string", maxLength: 20_000 },
      schedule: {
        description: 'A schedule object, or text such as "every 15 minutes" or "daily at 09:00".',
        anyOf: [{ type: "string", maxLength: 200 }, { type: "object" }],
      },
      check: {
        type: "string",
        maxLength: 20_000,
        description:
          "Browser code that runs on schedule with no model; the watcher fires only when it returns a truthy value.",
      },
      listen: {
        type: "object",
        additionalProperties: false,
        description:
          "Live watcher: react to matching responses on an open tab instead of only on the timer.",
        properties: {
          url: { type: "string", minLength: 1, maxLength: 2000 },
          type: { type: "string", minLength: 1, maxLength: 100 },
        },
      },
      sites: {
        type: "array",
        items: { type: "string", maxLength: 200 },
        maxItems: 10,
        description: "Only these sites during the routine's checks.",
      },
      webhook: {
        type: "string",
        maxLength: 2000,
        description:
          "POST {id, routineId, title, value, firedAt} here when the check passes. Needs a check.",
      },
      webhookSecret: {
        type: "string",
        maxLength: 200,
        description:
          "Adds X-Graft-Signature: t=<unix>,v1=<hex HMAC-SHA256 of t.body> so the receiver can verify and reject an old delivery.",
      },
      wait: {
        type: "boolean",
        description: "Wait for the requested run and return its check result.",
      },
      webhookOnly: {
        type: "boolean",
        description: "Only deliver the webhook when the check passes (no attention alert).",
      },
      browser: {
        type: "string",
        maxLength: 80,
        description: "Connected Chrome profile name. The checks stay on that browser.",
      },
      effect: { type: "string", enum: ["read", "write", "irreversible"] },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

type Origin = "cli" | "mcp";

/**
 * The routine's scope: a bare chat draft in the store (no session behind it — the slim daemon has
 * no chats, but routines keep their chatId so pins, history and listings stay shaped as before;
 * the draft's origin is also what limits list/pause/delete to the creating caller).
 */
export function createRoutineScopeChat(
  store: { createDraft(record: ChatRecord): ChatRecord },
  dataDirectory: string,
  title: string,
  origin: Origin,
): { chatId: ChatId } {
  const chatId = asChatId(randomUUID());
  const now = new Date().toISOString();
  const clean = title.trim().slice(0, 120) || "Routine";
  const chat = store.createDraft({
    chatId,
    title: clean,
    projectId: null,
    origin,
    pinned: false,
    archived: false,
    workingDirectory: join(dataDirectory, "workspaces", chatId),
    status: "draft",
    activationId: null,
    piReference: null,
    piMaterialized: false,
    createdAt: now,
    updatedAt: now,
  });
  return { chatId: chat.chatId };
}

export interface ExternalRoutineOptions {
  scheduler?: Pick<import("./routine-scheduler.js").RoutineScheduler, "wake" | "waitForRun">;
  store: Pick<
    GraftProductStore,
    | "createRoutine"
    | "listRoutines"
    | "getRoutine"
    | "updateRoutine"
    | "deleteRoutine"
    | "listRoutineRuns"
    | "createManualRoutineRun"
  >;
  createChat(title: string, origin: Origin): Promise<{ chatId: ChatId }>;
  getChat(chatId: ChatId): { origin?: string } | undefined;
  /** The tool call's session: "mcp" or "cli". */
  session: string;
  owner?: RoutineOwnerScope;
  args: Record<string, unknown>;
  /** Pins `browser` (a connected profile name) onto the routine's chat and returns its id. */
  resolveBrowser?: (name: string, chatId: ChatId) => Promise<string>;
  /** The daemon's watcher time-series store, for action history. */
  watcherHistory?: WatcherHistorySource["watcherHistory"];
  /** Drops browser.changes() baselines kept for a deleted routine. */
  deleteChangeSetsOwner?: (owner: string) => void;
}

export function watcherOwner(
  session: string,
  principal?: string,
  browserId?: string,
): RoutineOwnerScope {
  const origin = session === "mcp" || principal ? "mcp" : "cli";
  const who = principal ?? (origin === "mcp" ? "mcp:local" : "cli:local");
  return {
    principal: who,
    ...(who === "mcp:local" || who === "cli:local" ? { legacyOrigin: origin } : {}),
    ...(browserId ? { browserId } : {}),
  };
}

/** Only owner-filtered lookups reach the history store, even when addressed by an exact id. */
export function scopedWatcherSource(
  store: Pick<GraftProductStore, "getRoutine" | "listRoutines">,
  scope: RoutineOwnerScope,
): Pick<WatcherHistorySource, "getRoutine" | "listRoutines"> {
  return {
    getRoutine: (id: string) => store.getRoutine(id, scope),
    listRoutines: () => store.listRoutines(undefined, scope),
  };
}

export async function runExternalRoutine(options: ExternalRoutineOptions): Promise<unknown> {
  const owner = options.owner ?? watcherOwner(options.session);
  const origin: Origin = owner.principal.startsWith("mcp:") ? "mcp" : "cli";
  const lookup = scopedWatcherSource(options.store, owner);
  const action = requiredString(options.args.action, "action");
  if (action === "create") return create(options, origin, owner);
  if (action === "list")
    return lookup.listRoutines().map((routine) => withLastRun(options, routine));
  if (action === "failing")
    return scrubSecrets(
      failingRoutines({
        listRoutines: lookup.listRoutines,
        listRoutineRuns: (id, limit) => options.store.listRoutineRuns(id, limit),
      }),
    );
  if (action === "history") return history(options, lookup);
  return forOwnedRoutine(options, lookup, action);
}

function forOwnedRoutine(
  options: ExternalRoutineOptions,
  lookup: Pick<WatcherHistorySource, "getRoutine" | "listRoutines">,
  action: string,
): unknown {
  if (!["get", "pause", "resume", "delete", "run"].includes(action))
    throw new Error("Unknown watcher action");
  const routineId = requiredString(options.args.routineId, "routineId");
  const routine = lookup.getRoutine(routineId);
  if (!routine || routine.deletedAt) throw new Error(`No routine ${routineId}`);
  if (action === "get") return withLastRun(options, routine);
  if (action === "pause") return pause(options, routine);
  if (action === "resume") return resume(options, routine);
  if (action === "delete") return remove(options, routine);
  if (!routine.enabled) throw new Error(`Routine ${routineId} is paused; resume it first.`);
  return manualRun(options, routine);
}

async function manualRun(
  options: ExternalRoutineOptions,
  routine: RoutineRecord,
): Promise<unknown> {
  const wait = options.args.wait === true;
  if (wait && !options.scheduler) throw new Error("Watcher scheduler is unavailable.");
  const queued = runRoutineNow(options.store, routine);
  if (queued.state === "coalesced") return { ...queued, outcome: "coalesced" };
  const result = wait ? options.scheduler?.waitForRun(queued.runId) : undefined;
  options.scheduler?.wake();
  return result ? scrubSecrets({ ...queued, ...(await result) }) : queued;
}

function withLastRun(options: ExternalRoutineOptions, routine: RoutineRecord): unknown {
  const lastRun = lastRunOf(options.store, routine.routineId);
  return { ...project(routine), ...(lastRun ? { lastRun: scrubSecrets(lastRun) } : {}) };
}

async function create(
  options: ExternalRoutineOptions,
  origin: Origin,
  owner: RoutineOwnerScope,
): Promise<unknown> {
  const instruction = requiredString(options.args.instruction, "instruction");
  const title = optionalString(options.args.title).slice(0, 120) || instruction.slice(0, 60);
  const { check, checkShell, listen } = executableCheck(options, origin);
  const now = new Date();
  const schedule = parseRoutineSchedule(scheduleValue(options.args.schedule), now, 1);
  const sites = sitesOf(options.args.sites);
  const chatId = await chatFor(options, origin, owner);
  const requiredBrowserInstanceId = await ownedBrowser(options, owner, chatId);
  await assertWebhookResolves(options.args.webhook);
  const webhook = parseWebhook(options.args.webhook, options.args.webhookSecret, null);
  const webhookOnly = optionalBoolean(options.args.webhookOnly, "webhookOnly", false);
  const timestamp = now.toISOString();
  const routineId = randomUUID();
  const saved = options.store.createRoutine({
    routineId,
    ownerPrincipal: owner.principal,
    chatId,
    title,
    instruction,
    check,
    checkShell,
    sites,
    listen,
    schedule,
    nextDueAt: nextRoutineOccurrence(schedule, now, routineId),
    requiredBrowserInstanceId,
    webhook,
    webhookOnly,
    effect: inferRoutineEffect({
      title,
      instruction,
      check,
      webhookOnly,
      override: parseEffect(options.args.effect),
    }),
    enabled: true,
    deletedAt: null,
    revision: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const warning = [onceCheckWarning(saved), fetchBodyWarning(saved.check)]
    .filter(Boolean)
    .join(" ");
  return warning ? { ...project(saved), warning } : project(saved);
}

function executableCheck(options: ExternalRoutineOptions, origin: Origin) {
  const check = checkedCheck(optionalString(options.args.check).trim() || null);
  const checkShell = optionalString(options.args.checkShell).trim() || null;
  const listen = optionalListen(options.args.listen);
  if (!check && !checkShell && listen?.type !== "notification")
    throw new Error(
      'A watcher needs an executable check: pass --check "<browser code>" (or checkShell, ' +
        "or a notification listen). Without one it can never run.",
    );
  if (checkShell && origin === "mcp")
    throw new Error("Shell watcher checks require the local CLI.");
  return { check, checkShell, listen };
}

async function ownedBrowser(
  options: ExternalRoutineOptions,
  owner: RoutineOwnerScope,
  chatId: ChatId,
): Promise<string | null> {
  const browserName = optionalString(options.args.browser).trim();
  const requiredBrowserInstanceId = browserName
    ? await browserFor(options, browserName, chatId)
    : (owner.browserId ?? null);
  if (owner.browserId && requiredBrowserInstanceId !== owner.browserId)
    throw new Error("The watcher browser differs from the authorized profile.");
  return requiredBrowserInstanceId;
}

async function chatFor(
  options: ExternalRoutineOptions,
  origin: Origin,
  owner: RoutineOwnerScope,
): Promise<ChatId> {
  const given = optionalString(options.args.chatId);
  if (!given) {
    const chat = await options.createChat(
      String(options.args.title ?? "Routine").slice(0, 120),
      origin,
    );
    return chat.chatId;
  }
  const chatId = given as ChatId;
  const chat = options.getChat(chatId);
  const owned = options.store.listRoutines(chatId, owner).length > 0;
  if (chat?.origin !== origin || (!owned && !owner.legacyOrigin))
    throw new Error(`No chat ${given} in this watcher scope.`);
  return chatId;
}

function patchOf(
  routine: RoutineRecord,
  changes: { enabled: boolean; nextDueAt: string | null },
): Parameters<GraftProductStore["updateRoutine"]>[2] {
  return {
    title: routine.title,
    instruction: routine.instruction,
    check: routine.check ?? null,
    checkShell: routine.checkShell ?? null,
    sites: routine.sites ?? [],
    listen: routine.listen ?? null,
    schedule: routine.schedule,
    requiredBrowserInstanceId: routine.requiredBrowserInstanceId ?? null,
    webhook: routine.webhook ?? null,
    webhookOnly: routine.webhookOnly === true,
    effect: routine.effect ?? "write",
    enabled: changes.enabled,
    nextDueAt: changes.nextDueAt,
  };
}

function pause(options: ExternalRoutineOptions, routine: RoutineRecord): unknown {
  if (!routine.enabled) return project(routine);
  return project(
    options.store.updateRoutine(
      routine.routineId,
      routine.revision,
      patchOf(routine, { enabled: false, nextDueAt: null }),
      new Date().toISOString(),
    ),
  );
}

function resume(options: ExternalRoutineOptions, routine: RoutineRecord): unknown {
  if (routine.enabled) return project(routine);
  const now = new Date();
  return project(
    options.store.updateRoutine(
      routine.routineId,
      routine.revision,
      patchOf(routine, {
        enabled: true,
        nextDueAt: nextRoutineOccurrence(routine.schedule, now, routine.routineId),
      }),
      now.toISOString(),
    ),
  );
}

function remove(options: ExternalRoutineOptions, routine: RoutineRecord): unknown {
  options.store.deleteRoutine(routine.routineId, routine.revision, new Date().toISOString());
  try {
    (options.deleteChangeSetsOwner ?? deleteChangeSetsOwner)(`routine:${routine.routineId}`);
  } catch (error) {
    process.stderr.write(
      `Graft change sets cleanup (${routine.routineId}): ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  return { routineId: routine.routineId, deleted: true };
}

function history(
  options: ExternalRoutineOptions,
  lookup: ReturnType<typeof scopedWatcherSource>,
): unknown {
  const watcherHistory =
    options.watcherHistory ??
    (options.store as { watcherHistory?: WatcherHistorySource["watcherHistory"] }).watcherHistory;
  if (!watcherHistory) throw new Error("Watcher history is unavailable in this daemon.");
  return watcherHistoryCall({ ...lookup, watcherHistory }, options.args);
}

function project(routine: RoutineRecord): Record<string, unknown> {
  return {
    routineId: routine.routineId,
    chatId: routine.chatId,
    title: scrubSecrets(routine.title),
    instruction: scrubSecrets(routine.instruction),
    schedule: routine.schedule,
    nextDueAt: routine.nextDueAt,
    enabled: routine.enabled,
    sites: routine.sites ?? [],
    check: Boolean(routine.check),
    ...(routine.checkShell ? { checkShell: true } : {}),
    ...(routine.listen ? { listen: routine.listen } : {}),
    ...(routine.webhook ? { webhook: scrubSecrets(routine.webhook.url) } : {}),
    ...(routine.webhookOnly ? { webhookOnly: true } : {}),
    effect: routine.effect,
    ...(routine.requiredBrowserInstanceId
      ? { requiredBrowserInstanceId: routine.requiredBrowserInstanceId }
      : {}),
    createdAt: routine.createdAt,
  };
}

async function browserFor(
  options: ExternalRoutineOptions,
  name: string,
  chatId: ChatId,
): Promise<string> {
  if (!options.resolveBrowser) throw new Error("This daemon cannot pin a browser by name.");
  return options.resolveBrowser(name, chatId);
}

const DECLARED_KEYWORDS = /\b(?:let|const|var)\s+([^=;]+?)(?:=(?!=)|;|\bof\b|\bin\b|$)/gm;
const NAMED = /\b(?:function\*?|class)\s+([A-Za-z_$][\w$]*)/g;
// Arrow, function and catch parameters; `if (...) {` is not a parameter list.
const PARAMS =
  /\(([^()]*)\)\s*=>|\b(?:function\*?\s*[\w$]*|catch)\s*\(([^()]*)\)|([A-Za-z_$][\w$]*)\s*=>/g;
const ASSIGNED =
  /(?<![\w$.\]])\s*([A-Za-z_$][\w$]*)\s*(?:\+\+|--|(?:[-+*/%|&^]|\*\*|\?\?|\|\||&&)?=(?![=>]))/g;
const IDENT = /[A-Za-z_$][\w$]*/g;

/**
 * Names a check assigns (`seen = true`, `count++`) but never declares with let, const, var, a
 * function or a parameter. Reading such a name throws a ReferenceError before the first
 * assignment, so the check fails on every run and its watcher never fires.
 */
export function undeclaredAssignments(code: string): string[] {
  const plain = checkSource(code);
  const declared = new Set<string>();
  const add = (text: string | undefined) => {
    for (const name of text?.match(IDENT) ?? []) declared.add(name);
  };
  for (const match of plain.matchAll(DECLARED_KEYWORDS)) add(match[1]);
  for (const match of plain.matchAll(NAMED)) add(match[1]);
  for (const match of plain.matchAll(PARAMS)) add(match[1] ?? match[2] ?? match[3]);
  const found = new Set<string>();
  for (const match of plain.matchAll(ASSIGNED)) {
    const name = match[1] ?? "";
    if (name && !declared.has(name) && !/^(?:globalThis|window|self|location)$/.test(name))
      found.add(name);
  }
  return [...found];
}

/**
 * The listen directive is a string statement, like "use strict". Written bare (`use listen;`) it
 * is a syntax error that fails every run, so the watcher never fires; quote it.
 */
export function withListenDirective(check: string): string {
  return check.replace(/^(\s*)use listen\b\s*;?/, '$1"use listen";');
}

/**
 * A one-time check runs once: if the moment is a little early or late it returns false and the
 * watcher never fires. Said back to the caller so they can switch to a poll or browser.snipe.
 */
export function onceCheckWarning(
  routine: Pick<RoutineRecord, "check" | "schedule">,
): string | null {
  if (routine.schedule.kind !== "once" || !routine.check) return null;
  if (/\bbrowser\.snipe\s*\(/.test(routine.check)) return null;
  return (
    "This check runs one time only: if the page is not ready at that instant it returns false " +
    "and the watcher never fires. For 'tell me when it opens/changes', use schedule " +
    "{kind: 'interval', everyMinutes: 1} (or listen) starting now, or browser.snipe for an exact moment."
  );
}

function checkedCheck(value: string | null): string | null {
  if (!value) return value;
  const undeclared = undeclaredAssignments(value);
  if (undeclared.length)
    throw new Error(
      `check assigns ${undeclared.map((name) => "`" + name + "`").join(", ")} without declaring it, ` +
        "so every run fails with a ReferenceError and the watcher never fires. Declare it " +
        `(\`let ${undeclared[0]} = false;\`; check variables persist between runs) or drop it.`,
    );
  return withListenDirective(value);
}

function sitesOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))].slice(0, 10);
}

/** Text schedules for CLI/MCP callers; objects go to parseRoutineSchedule as they are. */
function scheduleValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.trim().toLowerCase();
  const every = /^every\s+(\d+)\s*(minute|minutes|min|hour|hours|h)$/.exec(text);
  if (every) {
    const minutes = Number(every[1] ?? 0) * ((every[2] ?? "").startsWith("h") ? 60 : 1);
    return { kind: "interval", everyMinutes: minutes };
  }
  // "at 2026-11-02T10:00:00+05:30" or "once at …": one run at that moment.
  const once = /^(?:once\s+)?at\s+(\d{4}-\d\d-\d\dt\S+)$/.exec(text);
  if (once) return { kind: "once", atUtc: value.trim().replace(/^(?:once\s+)?at\s+/i, "") };
  const daily = /^(?:daily|every day)(?:\s+at\s+([0-2]?\d:[0-5]\d))?$/.exec(text);
  if (daily)
    return {
      kind: "calendar",
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
      localTime: daily[1]?.padStart(5, "0") ?? "09:00",
    };
  return value;
}

function requiredString(value: unknown, name: string): string {
  const text = optionalString(value).trim();
  if (!text) throw new Error(`${name} is required`);
  return text;
}

function optionalString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// Keep executable template interpolations. Acorn distinguishes division from regex literals.
function checkSource(code: string): string {
  const parts: string[] = [];
  try {
    for (const token of tokenizer(code, { ecmaVersion: "latest" })) {
      parts.push(
        ["string", "regexp", "template"].includes(token.type.label)
          ? '""'
          : code.slice(token.start, token.end),
      );
    }
  } catch {
    // Leave syntax errors to the engine.
    return "";
  }
  return parts.join(" ").replace(/\s*\.\s*/g, ".");
}

export function fetchBodyWarning(check: string | null): string | null {
  if (!check) return null;
  const source = checkSource(check);
  const results = new Set(
    Array.from(source.matchAll(/([\w$]+) = (?:await )?browser\.fetch \(/g), (m) => m[1]),
  );
  const body = [...source.matchAll(/([\w$]+) ?\??\.body\b/g)].some((m) => results.has(m[1]));
  return body || /browser\.fetch \([^()]*\)(?: \))?\.body\b/.test(source)
    ? "browser.fetch returns the response in .text. Reading .body gives undefined."
    : null;
}
