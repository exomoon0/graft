// The toolbar popup: connection state, the open-tab count, and a link to the daemon's
// approvals inbox. All the answers come from the service worker (which owns the daemon
// socket); the popup itself never talks to the daemon.

interface PopupStatus {
  connected: boolean;
  tabs: number;
  approvalsUrl: string | null;
}

const status = document.querySelector("#status");
const approvals = document.querySelector<HTMLButtonElement>("#approvals");

void chrome.runtime
  .sendMessage({ kind: "graft.popup.status" })
  .then((reply: unknown) => {
    const value = (reply ?? {}) as Partial<PopupStatus>;
    const connected = value.connected === true;
    const tabs = typeof value.tabs === "number" ? value.tabs : 0;
    if (status)
      status.textContent = connected
        ? `Connected · ${tabs} tab${tabs === 1 ? "" : "s"}`
        : "Not connected";
    const url = typeof value.approvalsUrl === "string" ? value.approvalsUrl : null;
    if (approvals && url) {
      approvals.disabled = false;
      approvals.addEventListener("click", () => void chrome.tabs.create({ url }));
    }
  })
  .catch(() => {
    if (status) status.textContent = "Not connected";
  });
