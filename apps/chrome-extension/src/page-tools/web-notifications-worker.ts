import { askCore } from "../companion-requests.js";
import { NOTIFICATION_EVENTS_KEY, readAgentFlag } from "../agent-tab-view.js";

// Notification events, worker side. Off by default. When on, two content scripts are registered
// for every http(s) page at document_start: the page-world hook and the isolated relay. Each
// notification a page shows becomes one companion request to core, which appends it to the event
// log and wakes matching routines: no polling anywhere, and no model call until a routine wakes.

const SCRIPT_IDS = ["graft-notification-hook", "graft-notification-relay"];
const MATCHES = ["http://*/*", "https://*/*"];

export async function syncNotificationScripts(on: boolean): Promise<void> {
  const existing = await chrome.scripting
    .getRegisteredContentScripts({ ids: SCRIPT_IDS })
    .catch(() => []);
  if (!on) {
    if (existing.length)
      await chrome.scripting.unregisterContentScripts({ ids: existing.map((item) => item.id) });
    return;
  }
  if (existing.length === SCRIPT_IDS.length) return;
  if (existing.length)
    await chrome.scripting.unregisterContentScripts({ ids: existing.map((item) => item.id) });
  await chrome.scripting.registerContentScripts([
    {
      id: "graft-notification-hook",
      js: ["notification-hook.js"],
      matches: MATCHES,
      runAt: "document_start",
      world: "MAIN",
      persistAcrossSessions: true,
    },
    {
      id: "graft-notification-relay",
      js: ["notification-relay.js"],
      matches: MATCHES,
      runAt: "document_start",
      persistAcrossSessions: true,
    },
  ]);
}

interface NotificationMessage {
  kind?: unknown;
  via?: unknown;
  title?: unknown;
  body?: unknown;
  tag?: unknown;
}

/** The companion data for one relay message, or undefined when it is not one from a web page. */
export function notificationData(
  message: NotificationMessage | null | undefined,
  sender: Pick<chrome.runtime.MessageSender, "id" | "tab" | "url">,
  ownId: string,
): Record<string, unknown> | undefined {
  if (message?.kind !== "graft.native.web-notification" || sender.id !== ownId) return undefined;
  const url = sender.tab?.url ?? sender.url ?? "";
  if (!/^https?:\/\//.test(url)) return undefined;
  return {
    url,
    via: message.via === "worker" ? "worker" : "page",
    title: typeof message.title === "string" ? message.title : "",
    body: typeof message.body === "string" ? message.body : "",
    tag: typeof message.tag === "string" ? message.tag : "",
  };
}

export function installWebNotifications(
  forward: (data: Record<string, unknown>) => Promise<unknown> = (data) =>
    askCore("notification", data),
): void {
  // Serialize registration changes and use the latest saved value, including after worker restart.
  let syncing = Promise.resolve();
  const sync = () => {
    syncing = syncing
      .then(async () => syncNotificationScripts(await readAgentFlag(NOTIFICATION_EVENTS_KEY)))
      .catch(() => undefined);
  };
  sync();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[NOTIFICATION_EVENTS_KEY]) sync();
  });
  chrome.runtime.onMessage.addListener((message: NotificationMessage | null, sender) => {
    const data = notificationData(message, sender, chrome.runtime.id);
    // Unregister prevents future injection, not messages from scripts in already-open tabs.
    // The worker still gates each delivery, including after opt-out and worker restart.
    if (data)
      void readAgentFlag(NOTIFICATION_EVENTS_KEY)
        .then((on) => (on ? forward(data) : undefined))
        .catch(() => undefined);
    return false;
  });
}
