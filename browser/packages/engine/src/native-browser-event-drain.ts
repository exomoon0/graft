// Event-subscription drains for the executor: polling or disposing a subscription only reads
// its buffer, so it skips the tab queue and the claim a step's work would take.
import type {
  BrowserExecutorRequest,
  BrowserExecutorResult,
  BrowserStep,
} from "@browserkit/protocol";
import { executeBrowserEvent } from "./native-browser-events.js";
import { refreshInventoryTab } from "./native-inventory-client.js";

export function isEventDrain(step: BrowserStep): boolean {
  return step.op === "event" && step.action !== "subscribe";
}

export async function drainEvents(request: BrowserExecutorRequest): Promise<BrowserExecutorResult> {
  const step = request.step as Extract<BrowserStep, { op: "event" }>;
  const data = await executeBrowserEvent({ ...request, step }, { tabId: step.target.tabId });
  const tab = await refreshInventoryTab(step.target.tabId);
  if (!tab) throw new Error("TARGET_LOST");
  return {
    kind: "page",
    source: "website",
    trust: "untrusted",
    target: tab.target,
    documentEpoch: tab.documentEpoch,
    url: tab.url,
    data,
  };
}
