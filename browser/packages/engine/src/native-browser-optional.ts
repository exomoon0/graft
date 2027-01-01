// Store builds declare history, bookmarks, clipboardRead, contentSettings, privacy and
// tabCapture (and topSites) as optional permissions. Chrome only shows the permission prompt
// inside a real user gesture (a click on an extension page), and daemon-driven commands have
// none. So a call that needs one never asks from the background: it fails with a structured
// PERMISSION_NEEDED recovery that points at the packaged setup page, where the user clicks
// Grant (chrome.permissions.request) or Remove (chrome.permissions.remove).

export type OptionalPermission =
  | "history"
  | "bookmarks"
  | "clipboardRead"
  | "contentSettings"
  | "privacy"
  | "tabCapture"
  | "topSites";

export const OPTIONAL_PERMISSIONS: readonly OptionalPermission[] = [
  "history",
  "bookmarks",
  "topSites",
  "contentSettings",
  "tabCapture",
  "clipboardRead",
  "privacy",
];

/** The packaged extension page where the user grants permissions and sees setup state. */
export const SETUP_PAGE = "setup.html";

export interface PermissionRecovery {
  code: "PERMISSION_NEEDED";
  permission: OptionalPermission;
  setupUrl: string;
  action: string;
}

export function permissionRecovery(permission: OptionalPermission): PermissionRecovery {
  const base = globalThis.chrome?.runtime?.getURL?.(SETUP_PAGE) ?? SETUP_PAGE;
  const setupUrl = `${base}#permission=${permission}`;
  return {
    code: "PERMISSION_NEEDED",
    permission,
    setupUrl,
    action: `Open ${setupUrl} and click Grant for "${permission}". Chrome only allows this prompt from a click in the extension, so background tasks cannot ask.`,
  };
}

/** Resolves once the permission is held; otherwise throws a structured recovery (no prompt). */
export async function needPermission(permission: OptionalPermission): Promise<void> {
  const api = globalThis.chrome?.permissions;
  if (!api) return;
  const wanted = { permissions: [permission] as chrome.runtime.ManifestPermission[] };
  if (await api.contains(wanted).catch(() => true)) return;
  const recovery = permissionRecovery(permission);
  const error = new Error(
    `PERMISSION_NEEDED: allow "${permission}" for Graft. ${recovery.action}`,
  ) as Error & { recovery?: PermissionRecovery };
  error.recovery = recovery;
  throw error;
}
