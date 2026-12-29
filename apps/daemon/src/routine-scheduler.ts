import { exec } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type {
  GraftProductStore,
  RoutineRecord,
  RoutineRunRecord,
  RoutineRunState,
  WebhookDelivery,
} from "@graft/domain";
import type { BrowserControlService } from "./browser-control-service.js";
import { watcherRateDeadline } from "./origin-rate-limit.js";
import { collectDueSlots } from "./routine-schedule.js";
import { changeSetsRequest, createGraftHostHandler } from "./host-requests.js";
import { siteMapperRequest } from "./site-browser.js";
import {
  isListening,
  listenerPass,
  LISTEN_TIMEOUT_MS,
  RoutineListeners,
} from "./routine-listeners.js";
import { isLive, liveCheckCode, siteHost } from "./routine-listen.js";
import { countBusyRoutines } from "./daemon-activity.js";
import type { OriginRateLimiter } from "@graft/utilities";
import { deliverRoutineWebhook } from "./routine-webhook.js";
import {
  isNotificationRoutine,
  notificationMatches,
  type WebNotification,
} from "./web-notifications.js";

const TICK_MS = 10_000;
const MAX_RUNS_PER_TICK = 32;
// One poll interval of normal jitter, plus one for other checks completing in this tick.
const SLOT_GRACE_MS = 2 * TICK_MS;
/** A scheduled browser check gets as long as a slow travel site needs by hand (~40s), twice. */
export const CHECK_TIMEOUT_MS = 120_000;

interface RunResult {
  state: RoutineRunState;
  outcome: string;
  value?: unknown;
  error?: string;
}

export class RoutineScheduler {
  private wakePending = false;
  private readonly waiters = new Map<
    string,
    {
      check?: { met: boolean; value?: unknown; error?: string };
      finish: (result: RunResult) => void;
      cancel: (error: Error) => void;
    }
  >();

  waitForRun(runId: string): Promise<RunResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(runId);
        reject(new Error("Timed out waiting for watcher run " + runId));
      }, CHECK_TIMEOUT_MS + 30_000);
      this.waiters.set(runId, {
        finish: (result) => {
          clearTimeout(timer);
          this.waiters.delete(runId);
          resolve(result);
        },
        cancel: (error) => {
          clearTimeout(timer);
          this.waiters.delete(runId);
          reject(error);
        },
      });
    });
  }

  private timer: NodeJS.Timeout | undefined;
  private started = false;
  private ticking = false;
  /** What a listening routine heard, waiting for the run it triggered. */
  private readonly heard = new Map<string, unknown>();
  private rateLimiter: OriginRateLimiter | undefined;
  private readonly listeners = new RoutineListeners({
    routines: () => this.store.listRoutines(),
    available: (routine) => !this.blockedWatcher(routine),
    check: (routine) =>
      listenerPass(
        routine,
        () => this.runLiveCheck(routine, `listen:${randomUUID()}`, LISTEN_TIMEOUT_MS),
        () => this.runCheck(routine, `listen:${randomUUID()}`, LISTEN_TIMEOUT_MS),
      ),
    failed: (routine, error) => this.onCheck?.(routine, { met: false, error }),
    heard: (routine, value) => this.hear(routine, value),
  });

  /** Keep what was heard for the next check, but never stack a run on one already open. */
  private hear(routine: RoutineRecord, value: unknown): void {
    this.heard.set(routine.routineId, value);
    if (this.store.listOpenRoutineRuns().some((run) => run.routineId === routine.routineId)) return;
    this.runNow(routine.routineId);
  }

  /** A web notification was shown: wake every `listen: {type: "notification"}` routine it matches. */
  notify(notification: WebNotification): number {
    if (!this.started) return 0;
    let woke = 0;
    for (const routine of this.store.listRoutines())
      if (notificationMatches(routine, notification)) {
        this.hear(routine, notification);
        woke += 1;
      }
    return woke;
  }

  constructor(
    private readonly store: GraftProductStore,
    private readonly browser: BrowserControlService,
    private readonly clock: () => number = Date.now,
  ) {}

  private handoffPauseReason(routine: RoutineRecord): string | undefined {
    if (routine.checkShell || isNotificationRoutine(routine)) return undefined;
    const browserId =
      routine.requiredBrowserInstanceId ?? this.browser.browserForChat(routine.chatId);
    if (!this.browser.isHandoffPaused?.(browserId)) return undefined;
    return "HANDOFF_PAUSED: active human hand-off pause on this browser";
  }

  private blockedWatcher(routine: RoutineRecord): string | undefined {
    const until =
      !routine.checkShell && !isNotificationRoutine(routine)
        ? watcherRateDeadline(this.rateLimiter, watcherRateUrls(routine))
        : 0;
    if (until > this.clock())
      return `MISSED_SLOT: rate-limited until ${new Date(until).toISOString()}`;
    if (
      routine.requiredBrowserInstanceId &&
      !this.browser.isInstanceAvailable(routine.requiredBrowserInstanceId)
    )
      return "MISSED_SLOT: required browser offline";
    return this.handoffPauseReason(routine);
  }

  private missedSlot(routine: RoutineRecord, slot: string, now: number): string | undefined {
    if (!hasWatcherCheck(routine)) return undefined;
    return (
      this.blockedWatcher(routine) ??
      (now - Date.parse(slot) > SLOT_GRACE_MS
        ? "MISSED_SLOT: scheduler did not run this slot before its grace period ended"
        : undefined)
    );
  }

  /** Share the daemon-wide per-origin limiter with watcher checks. */
  useOriginRateLimiter(limiter: OriginRateLimiter | undefined): void {
    this.rateLimiter = limiter;
  }

  /** The browser a routine created in this chat runs its checks in (see BrowserControlService). */
  browserForChat(chatId: string): string | undefined {
    return this.browser.browserForChat(chatId);
  }

  /** Told when a watcher's check passes, before its agent run (a notification, at once). */
  onAlert: ((chatId: string, title: string, message: string) => void) | undefined;
  /** Every watcher check, passed or not: its pin on home shows the value and history. */
  onCheck:
    | ((routine: RoutineRecord, check: { met: boolean; value?: unknown; error?: string }) => void)
    | undefined;
  /** A passed check, for MCP event subscribers. */
  onFired: ((routine: RoutineRecord, value: unknown) => void) | undefined;
  /** Webhook POST for a passing check. Tests replace it. */
  webhookDeliver = deliverRoutineWebhook;

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.reconcileOpenRuns();
    this.listeners.start();
    // Due checks can sit on a page that is gone. Ready must not wait for that first tick:
    // initialization is killed if it has not finished in about 15 s.
    void this.tick();
  }

  wake(): void {
    if (!this.started) return;
    if (this.ticking) {
      this.wakePending = true;
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    void this.tick();
  }

  /** Runs that have left the queue. A due slot is not work yet. */
  busyCount(): number {
    return countBusyRoutines(this.store.listOpenRoutineRuns());
  }

  close(): void {
    this.started = false;
    this.listeners.close();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const waiter of [...this.waiters.values()]) {
      waiter.cancel(new Error("Watcher scheduler closed before run finished."));
    }
  }

  runNow(routineId: string): RoutineRunRecord {
    const now = new Date(this.clock()).toISOString();
    const run = this.store.createManualRoutineRun({
      runId: randomUUID(),
      routineId,
      scheduledSlot: `manual:${randomUUID()}`,
      now,
    });
    this.wake();
    return run;
  }

  private async tick(): Promise<void> {
    if (this.ticking || !this.started) return;
    this.ticking = true;
    try {
      await this.claimDueSlots();
      await this.dispatchDueRuns();
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown scheduler error";
      process.stderr.write(`Graft routine scheduler: ${message.slice(0, 400)}\n`);
    } finally {
      this.ticking = false;
      if (this.started) {
        const immediate = this.wakePending;
        this.wakePending = false;
        this.timer = setTimeout(() => void this.tick(), immediate ? 0 : TICK_MS);
        if (!immediate || this.waiters.size === 0) this.timer.unref();
      }
    }
  }

  private async claimDueSlots(): Promise<void> {
    const now = new Date(this.clock()).toISOString();
    for (const routine of this.store.listDueRoutines(now)) {
      if (!routine.nextDueAt) continue;
      const collected = collectDueSlots(
        routine.schedule,
        routine.nextDueAt,
        now,
        routine.routineId,
      );
      const lastSlot = collected.slots.at(-1);
      const slots = collected.slots.map((scheduledSlot) => {
        const reason =
          this.missedSlot(routine, scheduledSlot, Date.parse(now)) ??
          (scheduledSlot !== lastSlot && hasWatcherCheck(routine)
            ? "MISSED_SLOT: superseded by a newer scheduled slot"
            : undefined);
        return { runId: randomUUID(), scheduledSlot, ...(reason ? { missedReason: reason } : {}) };
      });
      this.store.claimDueRoutineSlots({
        routineId: routine.routineId,
        expectedRevision: routine.revision,
        expectedNextDueAt: routine.nextDueAt,
        nextDueAt: collected.nextDueAt,
        now,
        slots,
      });
    }
  }

  private async dispatchDueRuns(): Promise<void> {
    const due = this.store.listDueRoutineRuns(MAX_RUNS_PER_TICK);
    await Promise.allSettled(due.map((run) => this.dispatch(run)));
  }

  /**
   * One due run, watcher-only: there is no embedded agent behind a routine any more. A routine
   * with a check (browser code, a shell command, a live listen or a web notification) runs that
   * check with no model; when it passes, the watcher fires — attention alert, watcher event and
   * webhook — and the run completes. A routine with no check has nothing to run without an
   * agent, so its run is recorded unavailable instead of silently doing nothing.
   */
  private async dispatch(run: RoutineRunRecord): Promise<void> {
    const routine = this.store.getRoutine(run.routineId);
    if (!routine || !routine.enabled || routine.deletedAt) {
      this.update(run.runId, "unavailable", { lastError: "ROUTINE_TARGET_UNAVAILABLE" });
      return;
    }
    if (
      routine.requiredBrowserInstanceId &&
      !this.browser.isInstanceAvailable(routine.requiredBrowserInstanceId)
    ) {
      this.update(run.runId, "unavailable", {
        lastError: "REQUIRED_BROWSER_INSTANCE_UNAVAILABLE",
      });
      return;
    }
    const missed = run.manual
      ? this.blockedWatcher(routine)
      : this.missedSlot(routine, run.scheduledSlot, this.clock());
    if (missed) {
      this.update(run.runId, "skipped", {
        lastError: missed,
        completedAt: new Date(this.clock()).toISOString(),
      });
      return;
    }
    if (!hasWatcherCheck(routine)) {
      this.update(run.runId, "unavailable", { lastError: "ROUTINE_NO_AGENT_RUNTIME" });
      return;
    }
    const check = await this.watcherCheck(routine, run).catch((error: unknown) => ({
      met: false,
      error: ("CHECK_FAILED: " + String(error)).slice(0, 500),
      value: undefined,
    }));
    this.onCheck?.(routine, check);
    const waiter = this.waiters.get(run.runId);
    if (waiter) waiter.check = check;
    if (!check.met) {
      this.recordUnmetCheck(run, check);
      return;
    }
    await this.completePassedCheck(routine, run, check.value);
  }

  /**
   * A live routine fires from a response with the value it heard. With no matching tab open its
   * listener stays idle and the normal timer check runs against the same realm (and the same
   * "new since last time" state), so dedupe is identical to a timer routine's.
   *
   * Only a `listen` filter makes a routine live. A check that merely starts with "use listen" has
   * no response to wait on; its scheduled slots run the check like any other watcher, so the run is
   * recorded and a check that never hears cannot leave the watcher silently dead.
   */
  private async watcherCheck(
    routine: RoutineRecord,
    run: RoutineRunRecord,
  ): Promise<{ met: boolean; value?: unknown; error?: string; reason?: string }> {
    if (isNotificationRoutine(routine)) {
      const heard = this.takeHeard(routine.routineId);
      return heard.met ? heard : { met: false, reason: "no notification since the last slot" };
    }
    if (!isLive(routine)) return this.runCheck(routine, run.runId);
    const heard = this.takeHeard(routine.routineId);
    if (heard.met) return heard;
    // A check that also waits on responses runs from the listener instead of its slot; a plain
    // live check (a page it reads) still runs on the slot, which is its fallback when no tab is open.
    if (isListening(routine))
      return { met: false, reason: "listening routine: nothing heard since the last slot" };
    return this.runCheck(routine, run.runId);
  }

  private recordUnmetCheck(
    run: RoutineRunRecord,
    check: { value?: unknown; error?: string; reason?: string },
  ): void {
    const completedAt = new Date(this.clock()).toISOString();
    if (check.error) {
      this.update(run.runId, "failed", { completedAt, lastError: check.error });
      return;
    }
    const reason = skipReason(check);
    console.error(`Graft routine ${run.routineId}: run ${run.runId} skipped (${reason})`);
    this.update(run.runId, "skipped", { completedAt, lastError: `SKIPPED: ${reason}` });
  }

  /**
   * A passed check fires the watcher: the attention alert (unless webhook-only), the MCP
   * watcher event, and the webhook POST when one is set. The run then completes; there is no
   * agent turn after it.
   */
  private async completePassedCheck(
    routine: RoutineRecord,
    run: RoutineRunRecord,
    value: unknown,
  ): Promise<void> {
    if (!routine.webhookOnly) this.onAlert?.(routine.chatId, routine.title, describeCheck(value));
    this.onFired?.(routine, value);
    const delivery = routine.webhook ? await this.webhookDeliver(routine, value) : undefined;
    const failed = delivery?.status === "failed";
    this.update(run.runId, failed ? "failed" : "completed", {
      completedAt: new Date(this.clock()).toISOString(),
      ...(failed && delivery?.error ? { lastError: delivery.error } : {}),
      ...(delivery ? { webhookDelivery: delivery } : {}),
    });
  }

  /**
   * Runs a watcher's check as plain browser code: no model call. It gets its own realm (one per
   * routine), so a check can keep values between slots without touching the chat's own realm.
   */
  /** A listening routine's runs carry what it heard; its scheduled slots are skipped. */
  private takeHeard(routineId: string): { met: boolean; value?: unknown; error?: string } {
    if (!this.heard.has(routineId)) return { met: false };
    const value = this.heard.get(routineId);
    this.heard.delete(routineId);
    return { met: true, value };
  }

  private async runCheck(
    routine: RoutineRecord,
    id: string,
    timeoutMs = CHECK_TIMEOUT_MS,
  ): Promise<{ met: boolean; value?: unknown; error?: string; reason?: string }> {
    if (routine.checkShell) return runShellCheck(routine.checkShell, timeoutMs);
    return this.executeCheck(routine, id, routine.check ?? "", timeoutMs);
  }

  /**
   * One live check: attach to an already-open tab, wait for the next matching response, then run
   * the routine's own check with `response` in scope. The generated code keeps the check last, so
   * its value drives met/skipped/failed exactly as a timer tick does. An idle result (no matching
   * tab, or no response before the deadline) makes the loop back off and leaves the timer to run.
   */
  private async runLiveCheck(
    routine: RoutineRecord,
    id: string,
    timeoutMs = LISTEN_TIMEOUT_MS,
  ): Promise<{ met: boolean; value?: unknown; error?: string; reason?: string; idle?: boolean }> {
    if (!routine.listen) return { met: false, idle: true };
    const code = liveCheckCode(routine.check ?? "", routine.listen, routine.sites ?? []);
    const result = await this.executeCheck(routine, id, code, timeoutMs);
    const value = result.value as { __liveIdle?: boolean } | undefined;
    if (value && typeof value === "object" && value.__liveIdle === true)
      return { met: false, idle: true };
    return result;
  }

  /** Runs browser code in the routine's own persistent realm and reads its met value. */
  private async executeCheck(
    routine: RoutineRecord,
    id: string,
    code: string,
    timeoutMs: number,
  ): Promise<{ met: boolean; value?: unknown; error?: string; reason?: string }> {
    const host = createGraftHostHandler({
      source: "routine",
      ...(routine.ownerPrincipal
        ? {
            watcherOwner: {
              principal: routine.ownerPrincipal,
              ...(routine.requiredBrowserInstanceId
                ? { browserId: routine.requiredBrowserInstanceId }
                : {}),
            },
          }
        : {}),
      siteRules: () => ({ blocked: [], only: routine.sites ?? [], allow: [] }),
      siteMapper: (request) => siteMapperRequest(checkRealm(routine.routineId), request),
    });
    const browser =
      routine.requiredBrowserInstanceId ?? this.browser.browserForChat(routine.chatId);
    const pausedBeforeRun = this.handoffPauseReason(routine);
    if (pausedBeforeRun) return { met: false, reason: pausedBeforeRun };
    if (browser) this.browser.pinChat(checkRealm(routine.routineId), browser);
    const realm = checkRealm(routine.routineId);
    const rateUrls = await this.acquireRateLimit(routine);
    const pausedAfterRate = this.handoffPauseReason(routine);
    if (pausedAfterRate) return { met: false, reason: pausedAfterRate };
    let raw: string;
    try {
      raw = await this.runCheckCell(
        routine,
        id,
        withDefaultSite(code, routine.sites),
        timeoutMs,
        host,
      );
    } catch (error) {
      this.recordCheckRateLimit(rateUrls, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      // A timed-out cell never reaches its own `finally`: close the check's tabs from here.
      this.browser.closeChatTabs(realm);
    }
    const result = readCheckResult(raw);
    if (result.error?.includes("HANDOFF_PAUSED")) {
      return {
        met: false,
        reason: "HANDOFF_PAUSED: active human hand-off pause on this browser",
      };
    }
    this.recordCheckRateLimit(rateUrls, result.error);
    return result;
  }

  private async acquireRateLimit(routine: RoutineRecord): Promise<string[]> {
    const limiter = this.rateLimiter;
    if (!limiter) return [];
    const list = watcherRateUrls(routine);
    for (const url of list) await limiter.acquire(url);
    return list;
  }

  private recordCheckRateLimit(urls: readonly string[], error: string | undefined): void {
    if (!this.rateLimiter || !urls.length) return;
    const limited = error !== undefined && /RATE_LIMITED|HTTP 429|\b429\b/i.test(error);
    if (error !== undefined && !limited) return;
    for (const url of urls) {
      try {
        this.rateLimiter.recordResponse(url, limited ? 429 : 200);
      } catch {
        // A limiter write must never change a watcher's result.
      }
    }
  }

  private runCheckCell(
    routine: RoutineRecord,
    id: string,
    code: string,
    timeoutMs: number,
    host: ReturnType<typeof createGraftHostHandler>,
  ): Promise<string> {
    return this.browser.execute(checkRealm(routine.routineId), `routine-check:${id}`, {
      codeCell: {
        code,
        timeoutMs,
        // A check may sign in from the password manager and must stay off blocked sites; the
        // answers are the machine's and never reach the check's code. Site API calls work;
        // workspace files stay with the chat. A check never lifts a block.
        onCall: async (request: unknown) => {
          // Refuse baseline saves for a routine deleted while this check was in flight so no
          // orphaned routine:<id> row is written back into graft-change-sets.sqlite.
          if ((request as { changeSets?: unknown } | null)?.changeSets === "save") {
            const current = this.store.getRoutine(routine.routineId);
            if (!current || current.deletedAt) return { saved: false };
          }
          // browser.changes() sets belong to the routine, so they outlive its realm and restarts.
          const answer =
            changeSetsRequest(request, `routine:${routine.routineId}`) ??
            host(request, {
              source: "routine",
              scope: checkRealm(routine.routineId),
            });
          if (answer) return answer;
          throw new Error("Workspace calls are unavailable in routine checks");
        },
        onProgress: () => undefined,
      },
    });
  }

  /**
   * Runs a previous daemon left open are settled, not resumed: a due run is dispatched again by
   * the next tick, and anything mid-flight (accepted/running from an agent era, or a crash
   * mid-check) is recorded uncertain rather than left open forever.
   */
  private async reconcileOpenRuns(): Promise<void> {
    for (const run of this.store.listOpenRoutineRuns()) {
      if (run.state === "due") continue;
      this.update(run.runId, "uncertain", { lastError: "ROUTINE_RECOVERY_UNCERTAIN" });
    }
  }

  private update(
    runId: string,
    state: RoutineRunState,
    fields: {
      piEntryId?: string;
      acceptedTurnId?: string;
      completedAt?: string;
      lastError?: string;
      webhookDelivery?: WebhookDelivery | null;
    } = {},
  ): void {
    this.store.updateRoutineRun(runId, { state, ...fields }, new Date(this.clock()).toISOString());
    const waiter = this.waiters.get(runId);
    if (!waiter) return;
    const check = waiter.check;
    const outcome = !check ? state : check.error ? "failed" : check.met ? "fired" : "unmet";
    waiter.finish({
      state,
      outcome,
      value: check?.value,
      ...(fields.lastError && outcome !== "unmet" ? { error: fields.lastError } : {}),
    });
  }
}

function hasWatcherCheck(routine: RoutineRecord): boolean {
  return Boolean(routine.check || routine.checkShell || isNotificationRoutine(routine));
}

function watcherRateUrls(routine: RoutineRecord): string[] {
  const urls = new Set<string>();
  for (const site of routine.sites ?? []) {
    const candidate = site.trim();
    if (!candidate) continue;
    try {
      const url = new URL(candidate.includes("://") ? candidate : `https://${candidate}`);
      if (url.protocol === "http:" || url.protocol === "https:") urls.add(url.href);
    } catch {
      // An invalid site entry is ignored; the check itself reports it.
    }
  }
  return [...urls];
}

function readCheckResult(raw: string): { met: boolean; value?: unknown; error?: string } {
  try {
    const result = JSON.parse(raw) as { value?: unknown; error?: string };
    if (result.error) return { met: false, error: `CHECK_FAILED: ${result.error}`.slice(0, 500) };
    const value = result.value;
    const negative =
      value &&
      typeof value === "object" &&
      (("fired" in value && value.fired === false) || ("met" in value && value.met === false));
    return { met: Boolean(value) && !negative, value };
  } catch {
    return { met: false, error: "CHECK_FAILED: unreadable result" };
  }
}

/** Why a check that did not fail still did not fire, in words for `graft automation list`. */
export function skipReason(check: { value?: unknown; reason?: string }): string {
  if (check.reason) return check.reason;
  const shown = check.value === undefined ? "nothing" : JSON.stringify(check.value);
  return `check returned ${String(shown).slice(0, 120)}, so nothing new to act on`;
}

/**
 * A routine on one site lets its check call `site.run(name, inputs)` with no tab open: the
 * check realm starts with that site as its default.
 */
export function withDefaultSite(code: string, sites: readonly string[] | undefined): string {
  const host = sites?.length === 1 && sites[0] ? siteHost(sites[0]) : "";
  if (!host) return code;
  return `globalThis.__graftDefaultSite = ${JSON.stringify(host)};\n${code}`;
}

/** A stable UUID per routine, used as the chat id of its check realm. */
function checkRealm(routineId: string): string {
  const hex = createHash("sha256").update(`routine-check:${routineId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** One line about what a passing check found, for the notification. */
export function describeCheck(value: unknown): string {
  const items = Array.isArray(value) ? value : (value as { items?: unknown })?.items;
  if (Array.isArray(items) && items.length)
    return `${items.length} new: ${labelOf(items[0])}${items.length > 1 ? " and more" : ""}`;
  return labelOf(value) || "Its check passed.";
}
function labelOf(value: unknown): string {
  if (typeof value === "string") return value.slice(0, 200);
  if (typeof value !== "object" || value === null) return "";
  const record = value as Record<string, unknown>;
  const name = [record.title, record.name, record.text, record.summary].find(
    (field) => typeof field === "string" && field,
  );
  const price = record.price ?? record.amount;
  return [name, price === undefined ? "" : String(price)].filter(Boolean).join(" · ").slice(0, 200);
}

/**
 * An opt-in local command check: exit 0 means the routine should wake, stdout is the value. It
 * runs on this machine, never through the browser, with the routine timeout and bounded output.
 * Only a routine whose checkShell was set explicitly takes this path.
 */
export function runShellCheck(
  command: string,
  timeoutMs = CHECK_TIMEOUT_MS,
): Promise<{ met: boolean; value?: unknown; error?: string }> {
  return new Promise((done) => {
    exec(
      command,
      { timeout: Math.min(timeoutMs, 60_000), maxBuffer: 256_000, windowsHide: true },
      (error, stdout, stderr) => {
        const output = String(stdout).trim().slice(0, 2000);
        if (error) {
          const timedOut = (error as { killed?: boolean }).killed === true;
          const detail = String(stderr).trim() || error.message;
          done({
            met: false,
            ...(output ? { value: output } : {}),
            error: `${timedOut ? "CHECK_TIMEOUT" : "CHECK_FAILED"}: ${detail.slice(0, 400)}`,
          });
          return;
        }
        done({ met: true, value: output || true });
      },
    );
  });
}
