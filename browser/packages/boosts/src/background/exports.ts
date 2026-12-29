// Scoped, explicitly granted read/ack exports for installed patches (boosts).
//
// Security contract:
// - Every read and ack requires an explicit grant bound strictly to (profile, patchId, exportName).
// - Only registered named exports are exposed; arbitrary GM storage keys are never returned.
// - Each exported entry is strictly normalized to { postId, savedAt } (stable ID + ISO timestamp).
// - Reading is strictly side-effect-free and never advances the queue.
// - Explicit ack stores a per-(profile, patchId, exportName) timestamp watermark per postId so:
//   - repeated reads return the same pending entries until explicitly acked;
//   - a stale ack cannot suppress a newer re-save of the same postId;
//   - concurrent mutations are serialized with an async lock.
// - No posting or scheduling operations exist here.

export const DEMO_INBOX_X_PATCH_ID = "demo-inbox-x";
export const PENDING_ENTRIES_EXPORT = "pending-entries";
export const PATCH_EXPORT_CURSOR_KIND = "patch-export-ack" as const;

const GRANTS_KEY = "export:grants";
const ACKS_KEY = "export:acks";

export interface ExportScope {
  profile: string;
  patchId: string;
  exportName: string;
}

export interface ExportGrant extends ExportScope {
  grantedAt: string;
}

export interface ExportEntry {
  postId: string;
  savedAt: string;
}

export interface ExportReadResult extends ExportScope {
  entries: ExportEntry[];
  count: number;
  readAt: string;
}

export interface ExportAckResult extends ExportScope {
  acked: number;
  skipped: number;
  ackedAt: string;
}

/** Read-only snapshot of a patch export's ack watermark cursor (independent of watcher baselines). */
export interface ExportCursorSnapshot extends ExportScope {
  cursorKind: typeof PATCH_EXPORT_CURSOR_KIND;
  readOnly: true;
  watermarks: Record<string, string>;
  watermarkCount: number;
  latestWatermark: string | null;
  pendingCount: number;
  readAt: string;
}

export interface ExportStorageAdapter {
  getItem(key: string): Promise<unknown>;
  setItem(key: string, value: unknown): Promise<void>;
  getValues(patchId: string): Promise<Record<string, unknown>>;
}

export interface PatchExportStore {
  grant(scope: ExportScope): Promise<ExportGrant>;
  revoke(input: { profile: string; patchId: string; exportName?: string }): Promise<{
    revoked: boolean;
    count: number;
  }>;
  list(profile?: string): Promise<ExportGrant[]>;
  read(scope: ExportScope): Promise<ExportReadResult>;
  cursor(scope: ExportScope): Promise<ExportCursorSnapshot>;
  ack(scope: ExportScope & { entries: readonly ExportEntry[] }): Promise<ExportAckResult>;
  removePatch(patchId: string): Promise<void>;
}

const KNOWN_EXPORTS = new Set<string>([PENDING_ENTRIES_EXPORT]);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function cleanIdentifier(value: unknown, label: string, maxLen: number): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > maxLen || hasControlChars(trimmed))
    throw new Error(`EXPORT_INVALID: ${label} must be a non-empty string (max ${maxLen} chars)`);
  return trimmed;
}

function normalizeScope(scope: ExportScope): ExportScope {
  const profile = cleanIdentifier(scope.profile, "profile", 120);
  const patchId = cleanIdentifier(scope.patchId, "patchId", 128);
  const exportName = cleanIdentifier(scope.exportName, "exportName", 64);
  if (!KNOWN_EXPORTS.has(exportName))
    throw new Error(`EXPORT_UNKNOWN: export "${exportName}" is not registered`);
  return { profile, patchId, exportName };
}

function scopeKey(scope: ExportScope): string {
  return JSON.stringify([scope.profile, scope.patchId, scope.exportName]);
}

function normalizeTimestamp(value: unknown): { iso: string; ms: number } | undefined {
  let ms: number;
  if (typeof value === "number" && Number.isFinite(value)) ms = value;
  else if (typeof value === "string" && value.trim()) ms = Date.parse(value.trim());
  else return undefined;
  if (!Number.isFinite(ms)) return undefined;
  return { iso: new Date(ms).toISOString(), ms };
}

function normalizePostId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || hasControlChars(trimmed)) return undefined;
  return trimmed;
}

function extractEntryFromItem(raw: unknown): ExportEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const postId = normalizePostId(rec.postId ?? rec.id);
  const ts = normalizeTimestamp(rec.savedAt ?? rec.timestamp ?? rec.ts);
  if (!postId || !ts) return undefined;
  return { postId, savedAt: ts.iso };
}

function recordPending(
  byPostId: Map<string, { iso: string; ms: number }>,
  postId: string,
  rawTs: unknown,
): void {
  const cleanId = normalizePostId(postId);
  const ts = normalizeTimestamp(rawTs);
  if (!cleanId || !ts) return;
  const prev = byPostId.get(cleanId);
  if (!prev || ts.ms > prev.ms) byPostId.set(cleanId, ts);
}

function collectPendingMap(
  byPostId: Map<string, { iso: string; ms: number }>,
  rawPending: Record<string, unknown>,
): void {
  for (const [key, value] of Object.entries(rawPending)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const rec = value as Record<string, unknown>;
      recordPending(byPostId, String(rec.postId ?? rec.id ?? key), rec.savedAt ?? rec.ts);
    } else {
      recordPending(byPostId, key, value);
    }
  }
}

/**
 * Extracts strictly `{ postId, savedAt }` entries from the patch's `pending` GM storage key.
 * All other GM storage keys and extra fields are intentionally ignored so arbitrary GM data
 * can never leak through an export.
 */
export function extractPendingEntries(values: Record<string, unknown>): ExportEntry[] {
  const rawPending = values.pending;
  const byPostId = new Map<string, { iso: string; ms: number }>();
  if (Array.isArray(rawPending)) {
    for (const item of rawPending) {
      const entry = extractEntryFromItem(item);
      if (entry) recordPending(byPostId, entry.postId, entry.savedAt);
    }
  } else if (rawPending && typeof rawPending === "object") {
    collectPendingMap(byPostId, rawPending as Record<string, unknown>);
  }
  return [...byPostId.entries()]
    .map(([postId, ts]) => ({ postId, savedAt: ts.iso, ms: ts.ms }))
    .sort((a, b) => a.ms - b.ms || a.postId.localeCompare(b.postId))
    .map(({ postId, savedAt }) => ({ postId, savedAt }));
}

function asRecord<T>(value: unknown): Record<string, T> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return { ...(value as Record<string, T>) };
}

type LockRunner = <T>(name: string, task: () => Promise<T>) => Promise<T>;

function createLockRunner(): LockRunner {
  const locks = new Map<string, Promise<void>>();
  return async <T>(name: string, task: () => Promise<T>): Promise<T> => {
    const previous = locks.get(name) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => undefined).then(() => current);
    locks.set(name, tail);
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
      if (locks.get(name) === tail) locks.delete(name);
    }
  };
}

interface StoreCtx {
  storage: ExportStorageAdapter;
  now: () => number;
  withLock: LockRunner;
}

async function requireGrant(
  storage: ExportStorageAdapter,
  scope: ExportScope,
): Promise<ExportGrant> {
  const grants = asRecord<ExportGrant>(await storage.getItem(GRANTS_KEY));
  const grant = grants[scopeKey(scope)];
  if (!grant || grant.profile !== scope.profile || grant.patchId !== scope.patchId) {
    throw new Error(
      `EXPORT_DENIED: export "${scope.exportName}" is not granted for (${scope.profile}, ${scope.patchId})`,
    );
  }
  return grant;
}

function filterUnackedPending(
  allPending: ExportEntry[],
  acked: Record<string, string>,
): ExportEntry[] {
  return allPending.filter((entry) => {
    const prior = acked[entry.postId];
    if (!prior) return true;
    const priorMs = Date.parse(prior);
    return !Number.isFinite(priorMs) || Date.parse(entry.savedAt) > priorMs;
  });
}

function buildCursorSnapshot(
  scope: ExportScope,
  allPending: ExportEntry[],
  acked: Record<string, string>,
  nowMs: number,
): ExportCursorSnapshot {
  const watermarks: Record<string, string> = {};
  let latestMs = -Infinity;
  let latestWatermark: string | null = null;
  for (const postId of Object.keys(acked).sort((a, b) => a.localeCompare(b))) {
    const raw = acked[postId];
    const ts = normalizeTimestamp(raw);
    if (!ts) continue;
    watermarks[postId] = ts.iso;
    if (ts.ms > latestMs) {
      latestMs = ts.ms;
      latestWatermark = ts.iso;
    }
  }
  const watermarkCount = Object.keys(watermarks).length;
  const pendingCount = filterUnackedPending(allPending, watermarks).length;
  return {
    ...scope,
    cursorKind: PATCH_EXPORT_CURSOR_KIND,
    readOnly: true,
    watermarks,
    watermarkCount,
    latestWatermark,
    pendingCount,
    readAt: new Date(nowMs).toISOString(),
  };
}

function applyAckWatermarks(
  acked: Record<string, string>,
  entries: readonly ExportEntry[],
): { accepted: number; skipped: number } {
  let accepted = 0;
  let skipped = 0;
  for (const entry of entries) {
    const entryMs = Date.parse(entry.savedAt);
    const prior = acked[entry.postId];
    const priorMs = prior ? Date.parse(prior) : NaN;
    if (!Number.isFinite(priorMs) || entryMs > priorMs) {
      acked[entry.postId] = entry.savedAt;
      accepted++;
    } else {
      skipped++;
    }
  }
  return { accepted, skipped };
}

async function ackEntries(
  ctx: StoreCtx,
  input: ExportScope & { entries: readonly ExportEntry[] },
): Promise<ExportAckResult> {
  const scope = normalizeScope(input);
  await requireGrant(ctx.storage, scope);
  if (!Array.isArray(input.entries))
    throw new Error("EXPORT_INVALID: entries must be an array of { postId, savedAt }");
  const normalized = input.entries.map((item) => {
    const entry = extractEntryFromItem(item);
    if (!entry) throw new Error("EXPORT_INVALID: each ack entry requires valid postId and savedAt");
    return entry;
  });
  return ctx.withLock("acks", async () => {
    await requireGrant(ctx.storage, scope);
    const key = scopeKey(scope);
    const allAcks = asRecord<Record<string, string>>(await ctx.storage.getItem(ACKS_KEY));
    const acked = asRecord<string>(allAcks[key]);
    const { accepted, skipped } = applyAckWatermarks(acked, normalized);
    allAcks[key] = acked;
    await ctx.storage.setItem(ACKS_KEY, allAcks);
    return { ...scope, acked: accepted, skipped, ackedAt: new Date(ctx.now()).toISOString() };
  });
}

async function removePatchData(ctx: StoreCtx, patchId: string): Promise<void> {
  const cleanId = cleanIdentifier(patchId, "patchId", 128);
  await ctx.withLock("grants", async () => {
    const grants = asRecord<ExportGrant>(await ctx.storage.getItem(GRANTS_KEY));
    let changed = false;
    for (const [key, grant] of Object.entries(grants)) {
      if (grant.patchId === cleanId) {
        delete grants[key];
        changed = true;
      }
    }
    if (changed) await ctx.storage.setItem(GRANTS_KEY, grants);
  });
  await ctx.withLock("acks", async () => {
    const allAcks = asRecord<Record<string, string>>(await ctx.storage.getItem(ACKS_KEY));
    let changed = false;
    for (const key of Object.keys(allAcks)) {
      try {
        const parsed = JSON.parse(key) as unknown;
        if (Array.isArray(parsed) && parsed[1] === cleanId) {
          delete allAcks[key];
          changed = true;
        }
      } catch {
        /* ignore malformed key */
      }
    }
    if (changed) await ctx.storage.setItem(ACKS_KEY, allAcks);
  });
}

export function createPatchExportStore(
  storage: ExportStorageAdapter,
  now: () => number = () => Date.now(),
): PatchExportStore {
  const ctx: StoreCtx = { storage, now, withLock: createLockRunner() };
  return {
    async grant(input) {
      const scope = normalizeScope(input);
      return ctx.withLock("grants", async () => {
        const grants = asRecord<ExportGrant>(await storage.getItem(GRANTS_KEY));
        const key = scopeKey(scope);
        const saved: ExportGrant = grants[key] ?? {
          ...scope,
          grantedAt: new Date(now()).toISOString(),
        };
        grants[key] = saved;
        await storage.setItem(GRANTS_KEY, grants);
        return { ...saved };
      });
    },
    async revoke(input) {
      const profile = cleanIdentifier(input.profile, "profile", 120);
      const patchId = cleanIdentifier(input.patchId, "patchId", 128);
      const exportName =
        input.exportName !== undefined
          ? cleanIdentifier(input.exportName, "exportName", 64)
          : undefined;
      return ctx.withLock("grants", async () => {
        const grants = asRecord<ExportGrant>(await storage.getItem(GRANTS_KEY));
        let count = 0;
        for (const [key, grant] of Object.entries(grants)) {
          if (
            grant.profile === profile &&
            grant.patchId === patchId &&
            (exportName === undefined || grant.exportName === exportName)
          ) {
            delete grants[key];
            count++;
          }
        }
        if (count > 0) await storage.setItem(GRANTS_KEY, grants);
        return { revoked: count > 0, count };
      });
    },
    async list(profile) {
      const filter = profile !== undefined ? cleanIdentifier(profile, "profile", 120) : undefined;
      const grants = asRecord<ExportGrant>(await storage.getItem(GRANTS_KEY));
      return Object.values(grants)
        .filter((grant) => filter === undefined || grant.profile === filter)
        .sort(
          (a, b) =>
            a.profile.localeCompare(b.profile) ||
            a.patchId.localeCompare(b.patchId) ||
            a.exportName.localeCompare(b.exportName),
        )
        .map((grant) => ({ ...grant }));
    },
    async read(input) {
      const scope = normalizeScope(input);
      await requireGrant(storage, scope);
      const allPending = extractPendingEntries(await storage.getValues(scope.patchId));
      const allAcks = asRecord<Record<string, string>>(await storage.getItem(ACKS_KEY));
      const acked = asRecord<string>(allAcks[scopeKey(scope)]);
      const entries = filterUnackedPending(allPending, acked);
      return { ...scope, entries, count: entries.length, readAt: new Date(now()).toISOString() };
    },
    async cursor(input) {
      const scope = normalizeScope(input);
      await requireGrant(storage, scope);
      const allPending = extractPendingEntries(await storage.getValues(scope.patchId));
      const allAcks = asRecord<Record<string, string>>(await storage.getItem(ACKS_KEY));
      const acked = asRecord<string>(allAcks[scopeKey(scope)]);
      return buildCursorSnapshot(scope, allPending, acked, now());
    },
    ack: (input) => ackEntries(ctx, input),
    removePatch: (patchId) => removePatchData(ctx, patchId),
  };
}
