// What the unit tests import: the pure parts of the extension.
export * from "./shared/match.js";
export * from "./shared/userscript.js";
export * from "./shared/css.js";
export * from "./shared/network.js";
export * from "./shared/diff.js";
export * from "./shared/review.js";
export * from "./shared/bundle.js";
export * from "./shared/ai.js";
export * from "./shared/health.js";
export * from "./shared/grants.js";
export { exposeGm } from "./runtime/gm.js";
export { mayConnect } from "./background/xhr.js";
export { Widgets, WIDGET_ATTRIBUTE } from "./content/widgets.js";
export { Applier } from "./content/apply.js";
export {
  MAX_SOCKETS,
  MAX_TOTAL_SOCKETS,
  KEEP_ALIVE_MS,
  socketHub,
  socketRefusal,
} from "./background/ws.js";
export * from "./shared/checks.js";
export { webSocket } from "./runtime/ws.js";
export {
  DEMO_INBOX_X_PATCH_ID,
  PENDING_ENTRIES_EXPORT,
  PATCH_EXPORT_CURSOR_KIND,
  createPatchExportStore,
  extractPendingEntries,
} from "./background/exports.js";
