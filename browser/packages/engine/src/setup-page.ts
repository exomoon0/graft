// The packaged setup page (assets/setup.html + setup.js). Every chrome.permissions.request / remove call below runs inside a
// click handler on this page (a real user gesture); background code only points the user here.
import { OPTIONAL_PERMISSIONS, type OptionalPermission } from "./native-browser-optional.js";
import { userScriptsDiagnosis } from "./user-scripts-diagnostics.js";

const WHY: Record<OptionalPermission, string> = {
  history: "Search your browsing history when you ask.",
  bookmarks: "Find, add or tidy bookmarks when you ask.",
  topSites: "List your most visited sites when you ask.",
  contentSettings: "Allow or block a site's camera, location or notification prompts for a task.",
  tabCapture: "Record a tab when you ask for a recording.",
  clipboardRead: "Save and restore your clipboard around a paste step.",
  privacy: "Turn Chrome's password-saving prompt off when you choose Graft's own vault.",
};

type PermissionState = "granted" | "not granted" | "denied" | "revoked";
const states = new Map<OptionalPermission, PermissionState>();
const had = new Set<OptionalPermission>();

const $ = (id: string): HTMLElement => document.getElementById(id) as HTMLElement;
const say = (text: string): void => {
  $("message").textContent = text;
};
const wanted = (permission: OptionalPermission) => ({
  permissions: [permission] as chrome.runtime.ManifestPermission[],
});

async function refresh(): Promise<void> {
  for (const permission of OPTIONAL_PERMISSIONS) {
    const held = await chrome.permissions.contains(wanted(permission)).catch(() => false);
    if (held) {
      had.add(permission);
      states.set(permission, "granted");
    } else if (states.get(permission) !== "denied") {
      states.set(permission, had.has(permission) ? "revoked" : "not granted");
    }
  }
  renderPermissions();
  await renderAccess();
}

function renderPermissions(): void {
  const focus = new URLSearchParams(location.hash.slice(1)).get("permission");
  const root = $("permissions");
  root.replaceChildren();
  for (const permission of OPTIONAL_PERMISSIONS) {
    const state = states.get(permission) ?? "not granted";
    const row = document.createElement("div");
    row.className = `row${focus === permission ? " focus" : ""}`;
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = permission;
    const why = document.createElement("span");
    why.className = "why";
    why.textContent = WHY[permission];
    name.append(why);
    const label = document.createElement("span");
    label.className = "state";
    label.textContent = state;
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.permission = permission;
    if (state === "granted") {
      button.textContent = "Remove";
      button.addEventListener("click", () => void onRemove(permission));
    } else {
      button.textContent = state === "not granted" ? "Grant" : "Grant again";
      button.addEventListener("click", () => void onGrant(permission));
    }
    row.append(name, label, button);
    root.append(row);
  }
}

// Called straight from the click handler so the user gesture is still live.
async function onGrant(permission: OptionalPermission): Promise<void> {
  try {
    const ok = await chrome.permissions.request(wanted(permission));
    states.set(permission, ok ? "granted" : "denied");
    say(ok ? `Granted ${permission}.` : `Chrome did not grant ${permission}. You can try again.`);
  } catch (error) {
    states.set(permission, "denied");
    say(`Could not request ${permission}: ${error instanceof Error ? error.message : error}`);
  }
  await refresh();
}

async function onRemove(permission: OptionalPermission): Promise<void> {
  try {
    const removed = await chrome.permissions.remove(wanted(permission));
    states.set(permission, removed ? "revoked" : "granted");
    say(removed ? `Removed ${permission}.` : `Chrome kept ${permission}.`);
  } catch (error) {
    say(`Could not remove ${permission}: ${error instanceof Error ? error.message : error}`);
  }
  await refresh();
}

async function renderAccess(): Promise<void> {
  const all = await chrome.permissions
    .contains({ origins: ["http://*/*", "https://*/*"] })
    .catch(() => false);
  $("site-access").textContent = all
    ? "Graft can reach all sites. It acts only on tabs a task is using."
    : "Site access is limited. In chrome://extensions → Graft → Details, set Site access to On all sites.";
  const diagnosis = await userScriptsDiagnosis();
  $("user-scripts").textContent = diagnosis.available
    ? `Allow User Scripts is on${diagnosis.canExecute ? "" : " (this Chrome cannot run one-off site scripts; update Chrome)"}.`
    : diagnosis.recovery;
}

$("recheck").addEventListener("click", () => void refresh());
chrome.permissions.onAdded.addListener(() => void refresh());
chrome.permissions.onRemoved.addListener(() => void refresh());
window.addEventListener("hashchange", () => void refresh());
void refresh();
