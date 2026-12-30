// Service-worker entry points of the engine. The worker calls installEngineListeners() at load
// to register the engine's Chrome listeners (debugger events, tabs, runtime messages); importing
// a module never touches `chrome` by itself.
export { installEngineListeners } from "./native-engine-install.js";
export { configureEngine, type EngineConfig } from "./engine-config.js";
export {
  detectSoftBlock,
  softBlockMessage,
  portalHandoffHint,
  PortalBlockError,
  type SoftBlock,
  type SoftBlockCode,
} from "./portal-challenge.js";
export {
  HostPacer,
  checkDownloadContent,
  sniffFileKind,
  pacingDelay,
  type DownloadCheck,
  type DownloadExpect,
  type FileKind,
} from "./portal-download.js";
export { HostIncidentLog, hostIncidents, hostOf, type PortalIncident } from "./portal-cooldown.js";
export {
  PortalHooks,
  portalHooks,
  type BeforeNavigateEvent,
  type ChallengeDetectedEvent,
  type NetworkResponseEvent,
  type PortalHookName,
  type PortalHookHandlers,
  type Unsubscribe,
} from "./portal-hooks.js";
export { authenticate } from "./native-authenticate.js";
export {
  cancelCellForTab,
  handleBrowserCodeMessage,
  rebindBrowserCodeSocket,
  resetRealm,
} from "./code-runtime-host.js";
export { controlledTabIds, stopTabControl, type StopResult } from "./native-browser-stop.js";
export { handleBrowserExecutorMessage, releaseBrowserExecutor } from "./native-browser-executor.js";
export { installBrowserPopupGuard } from "./native-browser-popup.js";
export { installBoosts } from "./native-browser-boosts.js";
export {
  currentInventoryTabs,
  refreshInventoryTab,
  synchronizeBrowserInventory,
} from "./native-inventory-client.js";
export {
  installNativeStartup,
  scheduleExecutorReconnect,
  startExecutorHeartbeat,
  disconnectSnapshot,
  noteLinkUp,
  reconnectNow,
  resetLinkState,
  scheduleReconnect,
} from "./native-executor-lifecycle.js";
export {
  DISCONNECT_ALERT_AFTER_ATTEMPTS,
  DISCONNECT_BADGE_COLOR,
  DISCONNECT_BADGE_TEXT,
  DISCONNECT_TITLE,
  type DisconnectState,
} from "./disconnect-alert.js";
export {
  getBrowserIdentity,
  hostErrorCode,
  nativeErrorCode,
  sameScope,
  type BrowserIdentity,
} from "./native-worker-identity.js";
export {
  DEFAULT_MAX_OUTPUT_CHARS,
  clampOutputText,
  createBoundaryNonce,
  wrapDialogText,
  wrapPageText,
  wrapUntrustedContent,
  wrapUntrustedError,
  type BoundedOutput,
  type ClampedText,
  type ContentBoundary,
  type UntrustedDialogInput,
  type WrapOptions,
} from "./content-boundary.js";
export {
  REDACTED as MEDIA_REDACTED,
  MediaError,
  MediaHandleRegistry,
  UnifiedMediaLifecycle,
  detectProtectedMedia,
  isSignedUrlExpired,
  normalizeScope,
  redactMediaHeaders,
  redactMediaText,
  redactMediaUrl,
  redactMediaValue,
  scopesMatch,
  type MediaCapabilities,
  type MediaDiscoveryInput,
  type MediaDiscoveryResult,
  type MediaDownloadOptions,
  type MediaDownloadReceipt,
  type MediaErrorJSON,
  type MediaHandle,
  type MediaKind,
  type MediaLifecycleAdapters,
  type MediaProtectionStatus,
  type MediaSaveOptions,
  type MediaSaveReceipt,
  type MediaScope,
  type MediaSelectFilter,
  type MediaStage,
  type MediaUnavailableReason,
  type UnifiedMediaItem,
} from "./unified-media.js";
export {
  activeCdpDenyProfile,
  clearTabCdpDenyProfile,
  enableStickyCdpDenyProfile,
  refusedByCdpDenyProfile,
  type CdpDenyProfile,
} from "./cdp/deny-profile.js";
