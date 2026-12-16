import { parkChatTab, parkIdleAgentTabs } from "./native-browser-tab-cleanup.js";

/** browser.parkTab: validate the target here, then park an owned background tab. */
export function parkTabCall(chatId: string, request: object): Promise<unknown> {
  const tabId = Number((request as { tabId?: unknown }).tabId);
  if (!Number.isSafeInteger(tabId) || tabId < 0)
    throw new Error("INVALID_TARGET: browser.parkTab needs a tab id");
  return parkChatTab(chatId, tabId);
}

/** browser.parkIdleTabs: run the same idle park the alarm runs, now. */
export function parkIdleCall(options: object): Promise<unknown> {
  const value = options as { minutes?: unknown };
  const minutes =
    typeof value.minutes === "number" && Number.isFinite(value.minutes) && value.minutes > 0
      ? value.minutes
      : undefined;
  return parkIdleAgentTabs(minutes === undefined ? {} : { minutes }).then((parked) => ({
    parkedTabIds: parked,
    count: parked.length,
  }));
}
