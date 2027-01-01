export { openChatStore } from "./sqlite-chat-store.js";
export { STORE_SCHEMA_VERSION, currentSchemaVersion, migrate } from "./migrations.js";
export {
  STATE_BACKUP_KEEP,
  STATE_BACKUPS_DIR,
  backupStateFile,
  backupStateFiles,
  pruneStateBackups,
  type StateBackupOptions,
} from "./state-backup.js";
export { SqliteProductStore } from "./sqlite-product-store.js";

export { SqliteProjectStore } from "./sqlite-project-store.js";

export { SqliteSiteScriptStore } from "./sqlite-site-script-store.js";

export { SqliteChangeSetsStore, type ChangeSetEntries } from "./sqlite-change-sets-store.js";

export { SqliteEventLog, StaleEpochError, type EventRecord } from "./sqlite-event-log.js";

export { maintainDatabase, tuneDatabase, type HygieneReport } from "./sqlite-hygiene.js";

export {
  SqliteWatcherHistoryStore,
  WATCHER_HISTORY_DEFAULT_LIMIT,
  WATCHER_HISTORY_MAX_LIMIT,
  WATCHER_HISTORY_RETENTION_MS,
  WATCHER_HISTORY_MAX_POINTS_PER_WATCHER,
  WATCHER_HISTORY_MAX_TEXT,
  type WatcherHistoryBucket,
  type WatcherHistoryEntriesResult,
  type WatcherHistoryEntry,
  type WatcherHistoryOutcome,
  type WatcherHistoryPoint,
  type WatcherHistoryPointInput,
  type WatcherHistoryQuery,
  type WatcherHistoryResult,
  type WatcherHistoryStoreOptions,
} from "./sqlite-watcher-history-store.js";
export {
  recordWatcherGap,
  isUnknownGapEntry,
  type WatcherEventSource,
  type WatcherGapInput,
  type WatcherGapReason,
} from "./sqlite-watcher-events.js";
export {
  SqlitePatchAppStore,
  PatchAppError,
  type InstallPatchAppInput,
  type UpsertPatchAppItemInput,
  type RecordRefreshInput,
} from "./sqlite-patch-app-store.js";
export {
  extractNumericValue,
  computeChangeDelta,
  planSchemaMigrations,
  applyMigrationStepToValue,
  applyMigrationsToRowValue,
} from "./patch-app-migrations.js";
