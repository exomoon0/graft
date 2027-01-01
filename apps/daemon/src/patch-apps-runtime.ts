import { randomUUID } from "node:crypto";
import {
  PATCH_APP_MAX_BACKOFF_MS,
  type PatchAppEntityRecord,
  type PatchAppInstance,
  type PatchAppJobState,
  type PatchAppOwnerContext,
  type PatchAppSnapshot,
  type PatchAppUninstallMode,
} from "@graft/domain";
import { PatchAppError, SqlitePatchAppStore, type UpsertPatchAppItemInput } from "@graft/store";

export interface PatchAppReadRequest {
  instanceId: string;
  account: string;
  site: string;
  operation: string;
  params: Record<string, unknown>;
  signal: AbortSignal;
}

export interface PatchAppReadResult {
  value: unknown;
  sourceUrl?: string | null;
  stale?: boolean;
  offline?: boolean;
  error?: string;
}

export type PatchAppSourceReader = (request: PatchAppReadRequest) => Promise<PatchAppReadResult>;

export interface PatchAppsRuntimeOptions {
  dataDirectory: string;
  readSource: PatchAppSourceReader;
  clock?: () => number;
  maxBackoffMs?: number;
}

export interface RefreshSummary {
  instanceId: string;
  attempted: number;
  succeeded: number;
  failed: number;
  skippedOverlap: number;
  ignoredRevoked: number;
  revision: number;
}

function classifyError(error: unknown): {
  outcome: "offline" | "stale" | "error";
  message: string;
} {
  const msg = error instanceof Error ? error.message : String(error ?? "refresh failed");
  if (/offline|network|econnrefused|enotfound|timeout|fetch failed|503/i.test(msg)) {
    return { outcome: "offline", message: msg };
  }
  if (/stale|expired|outdated|304/i.test(msg)) {
    return { outcome: "stale", message: msg };
  }
  return { outcome: "error", message: msg };
}

export class PatchAppsRuntime {
  readonly store: SqlitePatchAppStore;
  private readonly readSource: PatchAppSourceReader;
  private readonly clock: () => number;
  private readonly maxBackoffMs: number;
  private readonly inFlightKeys = new Set<string>();
  private readonly controllers = new Map<string, AbortController>();
  private timer: NodeJS.Timeout | undefined;
  private ticking = false;
  private closed = false;

  constructor(options: PatchAppsRuntimeOptions) {
    this.clock = options.clock ?? Date.now;
    this.maxBackoffMs = options.maxBackoffMs ?? PATCH_APP_MAX_BACKOFF_MS;
    this.readSource = options.readSource;
    this.store = new SqlitePatchAppStore(options.dataDirectory, this.clock);
  }

  /**
   * Startup/restart recovery: releases any interrupted in-flight jobs left by a
   * crashed/stopped process and coalesces overdue downtime slots into a single due slot.
   */
  recover(): { instancesRecovered: number; jobsReleased: number } {
    const active = this.store.listActiveInstancesAll();
    let jobsReleased = 0;
    for (const instance of active) {
      jobsReleased += this.store.releaseInterruptedJobs(instance.instanceId);
    }
    return { instancesRecovered: active.length, jobsReleased };
  }

  startScheduler(intervalMs = 5_000): void {
    if (this.timer || this.closed) return;
    this.recover();
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const controller of this.controllers.values()) controller.abort();
    this.controllers.clear();
    this.inFlightKeys.clear();
    this.store.close();
  }

  private getController(instanceId: string): AbortController {
    let controller = this.controllers.get(instanceId);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.controllers.set(instanceId, controller);
    }
    return controller;
  }

  private abortInstance(instanceId: string): void {
    const controller = this.controllers.get(instanceId);
    if (controller) {
      controller.abort();
      this.controllers.delete(instanceId);
    }
    const prefix = `${instanceId}:`;
    for (const key of [...this.inFlightKeys]) {
      if (key.startsWith(prefix)) this.inFlightKeys.delete(key);
    }
  }

  list(owner: PatchAppOwnerContext): PatchAppInstance[] {
    return this.store.listInstances(owner);
  }

  install(owner: PatchAppOwnerContext, manifest: unknown, instanceId?: string): PatchAppInstance {
    return this.store.install({ owner, manifest, instanceId });
  }

  readState(
    owner: PatchAppOwnerContext,
    instanceId: string,
    sinceRevision?: number,
  ): PatchAppSnapshot {
    return this.store.readSnapshot(owner, instanceId, sinceRevision);
  }

  upsertItem(
    owner: PatchAppOwnerContext,
    instanceId: string,
    input: UpsertPatchAppItemInput,
  ): { item: PatchAppEntityRecord; revision: number } {
    return this.store.upsertItem(owner, instanceId, input);
  }

  deleteItem(
    owner: PatchAppOwnerContext,
    instanceId: string,
    entity: string,
    key: string,
  ): { deleted: boolean; revision: number } {
    return this.store.deleteItem(owner, instanceId, entity, key);
  }

  pause(owner: PatchAppOwnerContext, instanceId: string, targetKey?: string): PatchAppInstance {
    const updated = this.store.setPaused(owner, instanceId, true, targetKey);
    if (!targetKey) this.abortInstance(instanceId);
    return updated;
  }

  resume(owner: PatchAppOwnerContext, instanceId: string, targetKey?: string): PatchAppInstance {
    return this.store.setPaused(owner, instanceId, false, targetKey);
  }

  upgrade(owner: PatchAppOwnerContext, instanceId: string, manifest: unknown): PatchAppInstance {
    this.abortInstance(instanceId);
    return this.store.upgrade(owner, instanceId, manifest);
  }

  rollback(
    owner: PatchAppOwnerContext,
    instanceId: string,
    targetRevision?: number,
  ): PatchAppInstance {
    this.abortInstance(instanceId);
    return this.store.rollback(owner, instanceId, targetRevision);
  }

  revoke(owner: PatchAppOwnerContext, instanceId: string): PatchAppInstance {
    this.abortInstance(instanceId);
    return this.store.revoke(owner, instanceId);
  }

  uninstall(
    owner: PatchAppOwnerContext,
    instanceId: string,
    mode: PatchAppUninstallMode,
  ): { instance: PatchAppInstance; dataErased: boolean } {
    this.abortInstance(instanceId);
    return this.store.uninstall(owner, instanceId, mode);
  }

  private assertActiveGrant(
    instance: PatchAppInstance,
    job: PatchAppJobState,
    accountOverride?: string,
  ): void {
    if (instance.status !== "active") {
      throw new PatchAppError(403, `patch app is ${instance.status}`);
    }
    if (accountOverride && accountOverride !== job.account) {
      throw new PatchAppError(
        403,
        `wrong account "${accountOverride}" for item "${job.targetKey}"`,
      );
    }
    const grant = instance.grants.find(
      (g) =>
        g.active &&
        g.account === job.account &&
        g.site === job.site &&
        g.operation === job.operation &&
        g.effect === "read",
    );
    if (!grant) {
      throw new PatchAppError(
        403,
        `missing active read grant for account="${job.account}" op="${job.site}:${job.operation}"`,
      );
    }
  }

  private isStillActive(instanceId: string, signal: AbortSignal): boolean {
    if (signal.aborted) return false;
    const current = this.store.getInstanceSystem(instanceId);
    return Boolean(current && current.status === "active");
  }

  private commitJobResult(
    instanceId: string,
    job: PatchAppJobState,
    runId: string,
    result: PatchAppReadResult,
  ): "succeeded" | "failed" | "revoked" {
    const isErr = Boolean(result.offline || result.stale || result.error);
    const outcome = result.offline ? "offline" : result.stale ? "stale" : isErr ? "error" : "ok";
    const recorded = this.store.recordRefreshResult(instanceId, {
      entity: job.targetEntity,
      key: job.targetKey,
      runId,
      outcome,
      value: isErr ? undefined : result.value,
      error: isErr ? (result.error ?? outcome) : undefined,
      sourceUrl: result.sourceUrl,
      scheduleId: job.scheduleId,
      intervalMs: job.intervalMs,
      maxBackoffMs: this.maxBackoffMs,
    });
    if (!recorded.committed) return "revoked";
    return isErr ? "failed" : "succeeded";
  }

  private async runJob(
    instance: PatchAppInstance,
    job: PatchAppJobState,
  ): Promise<"succeeded" | "failed" | "overlap" | "revoked"> {
    const flightKey = `${instance.instanceId}:${job.scheduleId}:${job.targetKey}`;
    if (this.inFlightKeys.has(flightKey)) return "overlap";
    const runId = randomUUID();
    if (!this.store.tryClaimJob(instance.instanceId, job.scheduleId, job.targetKey, runId)) {
      return "overlap";
    }
    this.inFlightKeys.add(flightKey);
    const controller = this.getController(instance.instanceId);
    try {
      const result = await this.readSource({
        instanceId: instance.instanceId,
        account: job.account,
        site: job.site,
        operation: job.operation,
        params: job.params,
        signal: controller.signal,
      });
      if (!this.isStillActive(instance.instanceId, controller.signal)) return "revoked";
      return this.commitJobResult(instance.instanceId, job, runId, result);
    } catch (error) {
      if (!this.isStillActive(instance.instanceId, controller.signal)) return "revoked";
      const c = classifyError(error);
      return this.commitJobResult(instance.instanceId, job, runId, {
        value: null,
        offline: c.outcome === "offline",
        stale: c.outcome === "stale",
        error: c.message,
      });
    } finally {
      this.inFlightKeys.delete(flightKey);
    }
  }

  async refresh(
    owner: PatchAppOwnerContext,
    instanceId: string,
    targetKey?: string,
  ): Promise<RefreshSummary> {
    const instance = this.store.getInstance(owner, instanceId);
    if (instance.status !== "active") {
      throw new PatchAppError(403, `patch app is ${instance.status}`);
    }
    const jobs = this.store
      .listJobs(instanceId)
      .filter((job) => !job.paused && (!targetKey || job.targetKey === targetKey));

    for (const job of jobs) {
      this.assertActiveGrant(instance, job, owner.account);
    }

    let attempted = 0;
    let succeeded = 0;
    let failed = 0;
    let skippedOverlap = 0;
    let ignoredRevoked = 0;

    const outcomes = await Promise.all(
      jobs.map(async (job) => {
        attempted += 1;
        return this.runJob(instance, job);
      }),
    );

    for (const outcome of outcomes) {
      if (outcome === "succeeded") succeeded += 1;
      else if (outcome === "failed") failed += 1;
      else if (outcome === "overlap") skippedOverlap += 1;
      else ignoredRevoked += 1;
    }

    const latest = this.store.getInstanceSystem(instanceId);
    return {
      instanceId,
      attempted,
      succeeded,
      failed,
      skippedOverlap,
      ignoredRevoked,
      revision: latest?.revision ?? instance.revision,
    };
  }

  async tick(): Promise<number> {
    if (this.ticking || this.closed) return 0;
    this.ticking = true;
    let ran = 0;
    try {
      const nowIso = new Date(this.clock()).toISOString();
      const active = this.store.listActiveInstancesAll();
      for (const instance of active) {
        const dueJobs = this.store
          .listJobs(instance.instanceId)
          .filter((job) => !job.paused && job.nextDueAt !== null && job.nextDueAt <= nowIso);
        for (const job of dueJobs) {
          try {
            this.assertActiveGrant(instance, job);
          } catch {
            continue;
          }
          const outcome = await this.runJob(instance, job);
          if (outcome === "succeeded" || outcome === "failed") ran += 1;
        }
      }
    } finally {
      this.ticking = false;
    }
    return ran;
  }
}
