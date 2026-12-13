import type { DaemonUiResponse, ChatViewSnapshotDto } from "@graft/protocol";
const key = "graft-tab-status-" + crypto.randomUUID();
let activeChatId = "";
let status: "idle" | "working" = "idle";
window.addEventListener(
  "pagehide",
  () => {
    void chrome.storage.session.remove(key);
  },
  { once: true },
);
export function observeChatTabStatus(
  client: { subscribe(listener: (message: DaemonUiResponse) => void): () => void },
  chatId: string,
): void {
  activeChatId = chatId;
  const acknowledge = () => {
    const visible = document.visibilityState === "visible" && document.hasFocus();
    void chrome.storage.session
      .get("graft-completion-id-" + chatId)
      .then((values) =>
        chrome.runtime.sendMessage({
          kind: "core.attention.read",
          chatId,
          completionId: values["graft-completion-id-" + chatId] ?? null,
          viewId: key.slice("graft-tab-status-".length),
          visible,
        }),
      )
      .catch(() => undefined);
  };
  window.addEventListener("focus", acknowledge);
  window.addEventListener("blur", acknowledge);
  document.addEventListener("visibilitychange", acknowledge);
  const presence = window.setInterval(acknowledge, 10000);
  window.addEventListener("pagehide", () => clearInterval(presence), { once: true });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "session" && changes["graft-completion-id-" + chatId]) acknowledge();
  });
  acknowledge();
  client.subscribe((message) => {
    if (message.kind === "chat.snapshot" && message.snapshot.chat.chatId === chatId) {
      applyState(message.snapshot.runState);
    } else if (message.kind === "command.started" && message.chatId === chatId) publish("working");
    else if (message.kind === "command.settled" && message.chatId === chatId)
      applyState(message.runState);
    else if (message.kind === "chat.event" && message.chatId === chatId) {
      const event = message.event.event;
      if (event.kind === "run-state") applyState(event.state);
      if (event.kind === "view-replaced") applyState(event.runState);
    }
  });
}
function applyState(state: ChatViewSnapshotDto["runState"]): void {
  publish(state === "running-unconfirmed" || state === "needs_attention" ? "working" : "idle");
}
function publish(next: typeof status): void {
  if (status === next) return;
  status = next;
  void chrome.storage.session.set({ [key]: next, ["graft-chat-working-" + activeChatId]: next });
}

const trackedStatuses = new Map<string, string>();
function statusChatId(key: string): string | undefined {
  for (const prefix of ["graft-chat-working-", "piper-unread-"])
    if (key.startsWith(prefix)) return key.slice(prefix.length);
  return undefined;
}
function publishChatStatus(chatId: string): void {
  window.dispatchEvent(
    new CustomEvent("graft.chat-status", {
      detail: {
        chatId,
        working: trackedStatuses.get("graft-chat-working-" + chatId) === "working",
        unread: trackedStatuses.get("piper-unread-" + chatId) === "done",
      },
    }),
  );
}
/** Mirrors session-storage chat status to sidebar listeners as graft.chat-status events. */
export function installChatStatusPublisher(): void {
  const tracked = (key: string): boolean =>
    key.startsWith("graft-tab-status-") || statusChatId(key) !== undefined;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "session") return;
    for (const [key, change] of Object.entries(changes)) {
      if (!tracked(key)) continue;
      if (typeof change.newValue === "string") trackedStatuses.set(key, change.newValue);
      else trackedStatuses.delete(key);
      const chatId = statusChatId(key);
      if (chatId) publishChatStatus(chatId);
    }
  });
  void chrome.storage.session
    .get(null)
    .then((values) => {
      for (const [key, value] of Object.entries(values))
        if (tracked(key) && typeof value === "string") trackedStatuses.set(key, value);
      for (const key of trackedStatuses.keys()) {
        const chatId = statusChatId(key);
        if (chatId) publishChatStatus(chatId);
      }
    })
    .catch(() => undefined);
  window.addEventListener("graft.chat-status-request", (event) => {
    const chatId = (event as CustomEvent).detail?.chatId;
    if (typeof chatId === "string") publishChatStatus(chatId);
  });
}
