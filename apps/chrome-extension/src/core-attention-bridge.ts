// Core attention bridge: mirrors each chat's working/unread/asking state from core snapshots
// into session storage, where chat tabs and the sidebar read it. Completing a chat surfaces as
// the sidebar's unread dot, not an OS popup (those are gone).

import { clearAgentCursors } from "@browserkit/engine/native-browser-cursor";
import { presentAsk } from "./orb/orb-worker.js";
import {
  CoreAttentionSnapshotSchema,
  CoreAttentionRequestSchema,
  type CoreAttentionRequest,
} from "@graft/protocol";
let send: ((request: CoreAttentionRequest) => void) | undefined;
let pending = Promise.resolve();
export function installCoreAttentionBridge(sender: (request: CoreAttentionRequest) => void): void {
  send = sender;
  sender({ kind: "core.attention.watch" });
}
export function handleCoreAttentionMessage(candidate: unknown): boolean {
  const snapshot = CoreAttentionSnapshotSchema.safeParse(candidate);
  if (snapshot.success) {
    pending = pending.then(() => mirror(snapshot.data)).catch(() => undefined);
    return true;
  }
  return false;
}
async function mirror(
  snapshot: ReturnType<typeof CoreAttentionSnapshotSchema.parse>,
): Promise<void> {
  const existing = await chrome.storage.session.get(null);
  const values: Record<string, string> = {};
  for (const chat of snapshot.chats) {
    if (chat.asking) {
      values["graft-asking-" + chat.chatId] = chat.asking;
      if (existing["graft-asking-" + chat.chatId] !== chat.asking) void presentAsk(chat.chatId);
    }
    // The turn is over: the agent cursor leaves its tabs.
    if (!chat.working && existing["graft-chat-working-" + chat.chatId] === "working")
      void clearAgentCursors(chat.chatId);
    values["graft-chat-working-" + chat.chatId] = chat.working ? "working" : "idle";
    if (chat.completionId) values["graft-completion-id-" + chat.chatId] = chat.completionId;
    if (chat.unread && chat.completionId) {
      values["piper-unread-" + chat.chatId] = "done";
    }
  }
  const stale = Object.keys(existing).filter(
    (key) =>
      ["graft-chat-working-", "piper-unread-", "graft-completion-id-", "graft-asking-"].some(
        (prefix) => key.startsWith(prefix),
      ) && !(key in values),
  );
  if (stale.length) await chrome.storage.session.remove(stale);
  await chrome.storage.session.set(values);
}
chrome.runtime.onMessage.addListener((request, sender) => {
  if (sender.id !== chrome.runtime.id) return;
  const parsed = CoreAttentionRequestSchema.safeParse(request);
  if (parsed.success && parsed.data.kind === "core.attention.read") send?.(parsed.data);
});
