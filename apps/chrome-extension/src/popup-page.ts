// The toolbar popup: connection state, the open-tab count, and a link to the daemon's
// approvals inbox. All the answers come from the service worker (which owns the daemon
// socket); the popup itself never talks to the daemon.

interface ControlledTab {
  tabId: number;
  title: string;
  url: string;
}

interface PopupStatus {
  connected: boolean;
  tabs: number;
  approvalsUrl: string | null;
  controlled: ControlledTab[];
}

const status = document.querySelector("#status");
const approvals = document.querySelector<HTMLButtonElement>("#approvals");
const controlled = document.querySelector<HTMLElement>("#controlled");
const controlledList = document.querySelector<HTMLUListElement>("#controlled-list");
const notice = document.querySelector<HTMLParagraphElement>("#notice");

function tabLabel(tab: ControlledTab): string {
  if (tab.title) return tab.title;
  try {
    return new URL(tab.url).hostname || `Tab ${tab.tabId}`;
  } catch {
    return tab.url || `Tab ${tab.tabId}`;
  }
}

function showNotice(text: string): void {
  if (!notice) return;
  notice.textContent = text;
  notice.hidden = !text;
}

function renderControlled(tabs: ControlledTab[]): void {
  if (!controlled || !controlledList) return;
  controlledList.replaceChildren();
  controlled.hidden = tabs.length === 0;
  for (const tab of tabs) {
    const row = document.createElement("li");
    row.className = "controlled-row";
    const name = document.createElement("span");
    name.className = "controlled-name";
    name.textContent = tabLabel(tab);
    name.title = tab.url || tabLabel(tab);
    const stop = document.createElement("button");
    stop.type = "button";
    stop.className = "stop";
    stop.textContent = "Stop";
    stop.setAttribute("aria-label", `Stop agent control on ${tabLabel(tab)}`);
    stop.addEventListener("click", () => {
      stop.disabled = true;
      showNotice(`Stopping control on ${tabLabel(tab)}…`);
      void chrome.runtime
        .sendMessage({ kind: "graft.popup.stop", tabId: tab.tabId })
        .then((reply: unknown) => {
          const result = (reply ?? {}) as { ok?: unknown; error?: unknown };
          if (result.ok !== true) throw new Error(String(result.error ?? "Stop failed"));
          showNotice(`Stopped control on ${tabLabel(tab)}`);
          return refreshStatus();
        })
        .catch((error: unknown) => {
          stop.disabled = false;
          showNotice(error instanceof Error ? error.message : String(error));
        });
    });
    row.append(name, stop);
    controlledList.append(row);
  }
}

function render(value: Partial<PopupStatus>): void {
  const connected = value.connected === true;
  const tabs = typeof value.tabs === "number" ? value.tabs : 0;
  if (status)
    status.textContent = connected
      ? `Connected · ${tabs} tab${tabs === 1 ? "" : "s"}`
      : "Not connected";
  const url = typeof value.approvalsUrl === "string" ? value.approvalsUrl : null;
  if (approvals && url) {
    approvals.disabled = false;
    approvals.onclick = () => void chrome.tabs.create({ url });
  }
  renderControlled(Array.isArray(value.controlled) ? value.controlled : []);
}

function refreshStatus(): Promise<void> {
  return chrome.runtime
    .sendMessage({ kind: "graft.popup.status" })
    .then((reply: unknown) => render((reply ?? {}) as Partial<PopupStatus>))
    .catch(() => {
      if (status) status.textContent = "Not connected";
    });
}

// The WebAuthn proxy permission stays optional. When the user already opted in via settings,
// opening the popup is a user gesture, so ask Chrome for the permission here without extra UI.
const WEBAUTHN_PROXY_KEY = "graftWebAuthenticationProxy";

async function requestWebAuthnProxyPermission(): Promise<void> {
  try {
    const stored = (await chrome.storage.local.get(WEBAUTHN_PROXY_KEY)) as Record<string, unknown>;
    if (stored[WEBAUTHN_PROXY_KEY] !== true) return;
    const has = await chrome.permissions.contains({ permissions: ["webAuthenticationProxy"] });
    if (!has) await chrome.permissions.request({ permissions: ["webAuthenticationProxy"] });
  } catch {
    // Denied or unavailable: the extension reports the proxy as unsupported/not attached.
  }
}

void refreshStatus();
void requestWebAuthnProxyPermission();
