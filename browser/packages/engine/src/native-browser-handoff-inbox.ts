// Durable notification-first hand-off inbox: one record per waiting hand-off survives service
// worker restarts (chrome.storage.local), drives the global pending badge on Graft's extension
// icon, feeds the compact popup list, and verifies a tab before an explicit user action opens it.
// A notification click only ever opens the verified tab; it never answers or approves a hand-off.
import { hideSecrets } from "./native-browser-secrets.js";
import { switchToForeground } from "./native-browser-focus-notice.js";
import { engineConfig } from "./engine-config.js";
import {
  cleanOneLine,
  handoffReasonLabel,
  safeOrigin,
  type HandoffCategory,
  type HandoffMode,
} from "./native-browser-handoff-mode.js";

export const HANDOFF_INBOX_KEY = "graft-handoff-pending";
export const HANDOFF_TTL_MS = 30 * 60_000;
const BADGE_COLOR = "#8b93a7";

export interface PendingHandoffRecord {
  id: string;
  tabId: number;
  startedAt: number;
  expiresAt: number;
  message: string;
  reason: string;
  category: HandoffCategory;
  kind?: string;
  /** Safe origin only: never a path, query, fragment or userinfo. */
  origin: string;
  expectedOrigin?: string;
  expectedUrl?: string;
  chatId?: string;
  agent?: string;
  actionLabel?: string;
  choices?: string[];
  notifiedAt?: number;
}

export function handoffRecordId(tabId: number, startedAt: number): string {
  return `${tabId}:${startedAt}`;
}

export function handoffNotificationId(
  record: Pick<PendingHandoffRecord, "tabId" | "startedAt">,
): string {
  return `graft-handoff-${record.tabId}-${record.startedAt}`;
}

function parseRecord(value: unknown): PendingHandoffRecord | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const tabId = Number(raw.tabId);
  const startedAt = Number(raw.startedAt);
  if (!Number.isSafeInteger(tabId) || tabId < 0 || !Number.isFinite(startedAt)) return undefined;
  const expiresAt = Number(raw.expiresAt);
  const category = raw.category as HandoffCategory;
  const kind = typeof raw.kind === "string" ? raw.kind.slice(0, 40) : undefined;
  const message = cleanOneLine(hideSecrets(String(raw.message ?? "")), 300);
  const reason =
    cleanOneLine(raw.reason, 120) || handoffReasonLabel(category ?? "handoff", { kind });
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : handoffRecordId(tabId, startedAt),
    tabId,
    startedAt,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : startedAt + HANDOFF_TTL_MS,
    message,
    reason,
    category: category ?? "handoff",
    ...(kind ? { kind } : {}),
    origin: safeOrigin(typeof raw.origin === "string" ? raw.origin : ""),
    ...(typeof raw.expectedOrigin === "string" && raw.expectedOrigin
      ? { expectedOrigin: raw.expectedOrigin }
      : {}),
    ...(typeof raw.expectedUrl === "string" && raw.expectedUrl
      ? { expectedUrl: raw.expectedUrl.slice(0, 2048) }
      : {}),
    ...(typeof raw.chatId === "string" && raw.chatId ? { chatId: raw.chatId.slice(0, 200) } : {}),
    ...(typeof raw.agent === "string" && raw.agent ? { agent: raw.agent.slice(0, 120) } : {}),
    ...(typeof raw.actionLabel === "string" && raw.actionLabel
      ? { actionLabel: raw.actionLabel.slice(0, 80) }
      : {}),
    ...(Array.isArray(raw.choices)
      ? {
          choices: raw.choices
            .filter((item): item is string => typeof item === "string")
            .slice(0, 12),
        }
      : {}),
    ...(typeof raw.notifiedAt === "number" && Number.isFinite(raw.notifiedAt)
      ? { notifiedAt: raw.notifiedAt }
      : {}),
  };
}

const records = new Map<string, PendingHandoffRecord>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let loaded: Promise<void> | undefined;
let saveQueue: Promise<unknown> = Promise.resolve();
let lastBadge: string | undefined;

function storage(): chrome.storage.StorageArea | undefined {
  return (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
}

function sortRecords(): PendingHandoffRecord[] {
  return [...records.values()].sort((a, b) => a.startedAt - b.startedAt);
}

function serialize(): PendingHandoffRecord[] {
  return sortRecords();
}

function persist(): Promise<void> {
  const area = storage();
  if (!area?.set) return Promise.resolve();
  const text = serialize();
  saveQueue = saveQueue
    .catch(() => undefined)
    .then(() => area.set({ [HANDOFF_INBOX_KEY]: text }))
    .catch(() => undefined);
  return saveQueue as Promise<void>;
}

function clearTimer(id: string): void {
  const timer = timers.get(id);
  if (timer !== undefined) clearTimeout(timer);
  timers.delete(id);
}

function scheduleExpiry(record: PendingHandoffRecord): void {
  clearTimer(record.id);
  const delay = Math.max(0, record.expiresAt - Date.now());
  if (delay > 2_147_483_647) return;
  const timer = setTimeout(() => {
    timers.delete(record.id);
    void pruneExpiredHandoffs().catch(() => undefined);
  }, delay + 25);
  // Never hold a Node test process open for a 30-minute inbox timer.
  (timer as { unref?: () => void }).unref?.();
  timers.set(record.id, timer);
}

function clearNotification(record: PendingHandoffRecord): void {
  const notifications = (globalThis as { chrome?: typeof chrome }).chrome?.notifications;
  void notifications?.clear?.(handoffNotificationId(record))?.catch?.(() => undefined);
}

async function updateBadge(force = false): Promise<void> {
  const count = records.size;
  const text = count > 0 ? (count > 99 ? "99+" : String(count)) : "";
  if (!force && lastBadge === text) return;
  const action = (globalThis as { chrome?: typeof chrome }).chrome?.action;
  if (!action) return;
  lastBadge = text;
  if (count > 0) {
    await action.setBadgeBackgroundColor?.({ color: BADGE_COLOR }).catch(() => undefined);
    await action.setBadgeText?.({ text }).catch(() => undefined);
    await action.setTitle?.({ title: `Graft — ${count} waiting on you` }).catch(() => undefined);
  } else {
    await action.setBadgeText?.({ text: "" }).catch(() => undefined);
    await action.setTitle?.({ title: "Graft" }).catch(() => undefined);
  }
}

async function load(): Promise<void> {
  const stored = await storage()
    ?.get?.(HANDOFF_INBOX_KEY)
    .catch(() => undefined);
  const raw = stored?.[HANDOFF_INBOX_KEY];
  records.clear();
  if (!Array.isArray(raw)) return;
  // One live record per tab: keep the newest hand-off even if the stored order varies.
  const newestByTab = new Map<number, PendingHandoffRecord>();
  for (const item of raw) {
    const record = parseRecord(item);
    if (!record || record.expiresAt <= Date.now()) continue;
    const existing = newestByTab.get(record.tabId);
    if (!existing || record.startedAt >= existing.startedAt) newestByTab.set(record.tabId, record);
  }
  for (const record of newestByTab.values()) {
    records.set(record.id, record);
    scheduleExpiry(record);
  }
}

function ensureLoaded(): Promise<void> {
  loaded ??= load().catch(() => undefined);
  return loaded;
}

/** Reloads from storage and drops expired or vanished-tab records (worker/browser restart). */
export async function restorePendingHandoffs(now = Date.now()): Promise<PendingHandoffRecord[]> {
  for (const id of [...timers.keys()]) clearTimer(id);
  records.clear();
  loaded = undefined;
  await ensureLoaded();
  const getTab = (
    globalThis as {
      chrome?: { tabs?: { get?: (tabId: number) => Promise<unknown> } };
    }
  ).chrome?.tabs?.get;
  for (const [id, record] of [...records]) {
    if (record.expiresAt <= now) {
      forgetRecord(id);
      continue;
    }
    if (!getTab) continue;
    const tab = await getTab(record.tabId).catch(() => undefined);
    if (!tab) forgetRecord(id);
  }
  await persist();
  await updateBadge(true);
  return sortRecords();
}

/** Adds or updates one record (deduped by tab, so repeated triggers never stack). */
export async function rememberPendingHandoff(
  input: Omit<PendingHandoffRecord, "reason"> & { reason?: string },
): Promise<PendingHandoffRecord> {
  await ensureLoaded();
  const record: PendingHandoffRecord = {
    ...input,
    message: cleanOneLine(hideSecrets(input.message), 300),
    origin: safeOrigin(input.origin),
    reason:
      cleanOneLine(input.reason, 120) ||
      handoffReasonLabel(input.category, { kind: input.kind, actionLabel: input.actionLabel }),
  };
  for (const [id, existing] of [...records])
    if (id !== record.id && existing.tabId === record.tabId) {
      clearTimer(id);
      clearNotification(existing);
      records.delete(id);
    }
  const prior = records.get(record.id);
  if (prior?.notifiedAt && !record.notifiedAt) record.notifiedAt = prior.notifiedAt;
  records.set(record.id, record);
  scheduleExpiry(record);
  await persist();
  await updateBadge();
  return record;
}

function forgetRecord(id: string): PendingHandoffRecord | undefined {
  const record = records.get(id);
  if (!record) return undefined;
  clearTimer(id);
  clearNotification(record);
  records.delete(id);
  return record;
}

/** Removes one record by id, or every record for a closed tab. */
export async function forgetPendingHandoff(identifier: string | number): Promise<boolean> {
  await ensureLoaded();
  let removed = false;
  if (typeof identifier === "number") {
    for (const [id, record] of [...records])
      if (record.tabId === identifier) {
        forgetRecord(id);
        removed = true;
      }
  } else {
    removed = Boolean(forgetRecord(identifier));
  }
  if (!removed) return false;
  await persist();
  await updateBadge();
  return true;
}

export function pendingHandoffRecord(id: string): PendingHandoffRecord | undefined {
  return records.get(id);
}

export function pendingHandoffRecordForTab(tabId: number): PendingHandoffRecord | undefined {
  return sortRecords().find((record) => record.tabId === tabId);
}

export async function listPendingHandoffRecords(now = Date.now()): Promise<PendingHandoffRecord[]> {
  await ensureLoaded();
  await pruneExpiredHandoffs(now);
  return sortRecords();
}

export async function pruneExpiredHandoffs(now = Date.now()): Promise<number> {
  await ensureLoaded();
  let removed = 0;
  for (const [id, record] of [...records])
    if (record.expiresAt <= now) {
      forgetRecord(id);
      removed += 1;
    }
  if (removed > 0) {
    await persist();
    await updateBadge();
  }
  return removed;
}

export async function markHandoffNotified(id: string, at = Date.now()): Promise<void> {
  await ensureLoaded();
  const record = records.get(id);
  if (!record) return;
  record.notifiedAt = at;
  await persist();
}

/** Privacy-safe desktop notification: safe origin and plain category only, never page text/URL. */
export function privacySafeNotification(
  record: Pick<PendingHandoffRecord, "category" | "kind" | "origin">,
): {
  title: string;
  message: string;
  buttons: { title: string }[];
  requireInteraction: boolean;
} {
  const title =
    record.category === "protected_action"
      ? record.kind === "cliff-edge"
        ? "Graft needs your go-ahead"
        : record.kind === "captcha"
          ? "Graft needs a human check"
          : "Graft needs you"
      : record.category === "genuine_sign_in"
        ? "Graft needs you to sign in"
        : record.category === "consent"
          ? "Graft needs your choice"
          : "Graft needs you";
  const label = handoffReasonLabel(record.category, { kind: record.kind });
  const message = record.origin ? `${record.origin} · ${label}` : label;
  return {
    title,
    message,
    buttons: [{ title: "Open tab" }],
    requireInteraction: true,
  };
}

/** Creates at most one desktop notification per pending request. */
export async function notifyPendingHandoff(
  record: PendingHandoffRecord,
  options: { mode: HandoffMode; desktopEnabled: boolean },
): Promise<boolean> {
  if (options.mode !== "notify" || !options.desktopEnabled) return false;
  if (record.notifiedAt) return false;
  const notifications = (globalThis as { chrome?: typeof chrome }).chrome?.notifications;
  if (!notifications?.create) return false;
  const notificationId = handoffNotificationId(record);
  const body = privacySafeNotification(record);
  const icon = (globalThis as { chrome?: typeof chrome }).chrome?.runtime?.getURL?.(
    engineConfig.notificationIcon,
  );
  await notifications
    .create(notificationId, {
      type: "basic",
      iconUrl: icon ?? engineConfig.notificationIcon,
      title: body.title,
      message: body.message,
      buttons: body.buttons,
      requireInteraction: body.requireInteraction,
    })
    .catch(() => undefined);
  await markHandoffNotified(record.id);
  return true;
}

export interface VerifiedTab {
  id?: number | undefined;
  windowId?: number | undefined;
  url?: string | undefined;
}

/**
 * The exact pending tab must still exist and still be on the hand-off's safe origin (or its
 * recorded exact URL). A reused tab id on another site is refused, never focused.
 */
export function verifyPendingHandoffTab(
  record: Pick<PendingHandoffRecord, "tabId" | "origin" | "expectedOrigin" | "expectedUrl">,
  tab: VerifiedTab | undefined,
): { ok: true; origin: string } | { ok: false; code: string } {
  if (!tab || tab.id !== record.tabId) return { ok: false, code: "TARGET_LOST" };
  const origin = safeOrigin(tab.url);
  if (!origin) return { ok: false, code: "TARGET_LOST" };
  const expected =
    safeOrigin(record.expectedOrigin) ||
    safeOrigin(record.expectedUrl) ||
    safeOrigin(record.origin);
  if (expected && origin !== expected) return { ok: false, code: "ORIGIN_CHANGED" };
  if (!expected && record.expectedUrl && tab.url !== record.expectedUrl)
    return { ok: false, code: "URL_CHANGED" };
  return { ok: true, origin };
}

/** User explicitly clicked Open tab (popup or notification): open the verified tab, never answer. */
export async function openPendingHandoff(
  id: string,
): Promise<{ ok: true; tabId: number } | { ok: false; code: string }> {
  await ensureLoaded();
  await pruneExpiredHandoffs();
  const record = records.get(id);
  if (!record) return { ok: false, code: "NOT_PENDING" };
  const tab = await chrome.tabs.get(record.tabId).catch(() => undefined);
  const verified = verifyPendingHandoffTab(record, tab);
  if (!verified.ok) {
    await forgetPendingHandoff(id).catch(() => undefined);
    return verified;
  }
  await switchToForeground(record.tabId, tab!.windowId ?? -1, "explicit", record.message);
  return { ok: true, tabId: record.tabId };
}

/** Resolves the inbox record a notification belongs to (new id or legacy tab-only id). */
export async function recordForNotification(
  notificationId: string,
): Promise<PendingHandoffRecord | undefined> {
  await ensureLoaded();
  await pruneExpiredHandoffs();
  for (const record of records.values())
    if (handoffNotificationId(record) === notificationId) return record;
  if (!notificationId.startsWith("graft-handoff-")) return undefined;
  const legacy = Number(notificationId.slice("graft-handoff-".length));
  if (!Number.isSafeInteger(legacy)) return undefined;
  return pendingHandoffRecordForTab(legacy);
}

export async function openPendingHandoffForNotification(
  notificationId: string,
): Promise<{ ok: boolean; code?: string; tabId?: number }> {
  const record = await recordForNotification(notificationId);
  if (!record) return { ok: false, code: "NOT_PENDING" };
  const result = await openPendingHandoff(record.id);
  return result.ok ? { ok: true, tabId: result.tabId } : { ok: false, code: result.code };
}

/** Test helper: resets in-memory inbox state without touching chrome.storage. */
export function resetPendingHandoffsForTest(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  records.clear();
  loaded = undefined;
  saveQueue = Promise.resolve();
  lastBadge = undefined;
}
