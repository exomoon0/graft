// One-click Stop from the toolbar popup for a tab the agent controls: abort the active cell
// (its realm gets the same interrupt the chat's Stop sends), cancel any pending hand-off, clear
// the visible control state and release the tab's ownership/debugger. Nothing heavy is drawn in
// the page; the cursor/glow leave immediately and the tab stays open for the user.

import {
  browserSessionTabs,
  releaseBrowserTab,
  restoreBrowserSessionOwners,
} from "./native-browser-session.js";
import { activeCellTabIds, cancelCellForTab, dropStartedHandoff } from "./code-runtime-host.js";
import { handoffFor } from "./native-browser-handoff-state.js";
import { handleHandoffAnswer } from "./native-browser-handoff.js";
import { forgetControl, giveBack } from "./native-browser-control.js";
import { forgetAgentTab } from "./native-browser-tab-cleanup.js";
import { forgetApprovedOrder } from "./native-browser-order-guard.js";

export interface StopResult {
  tabId: number;
  /** True when any active control (cell, job, hand-off or tab ownership) was stopped. */
  stopped: boolean;
  cell: boolean;
  handoff: boolean;
  released: boolean;
}

/** Tabs currently under agent control, across active cells/jobs and owned sessions. */
export async function controlledTabIds(): Promise<number[]> {
  await restoreBrowserSessionOwners().catch(() => undefined);
  return [...new Set([...browserSessionTabs(), ...activeCellTabIds()])].sort((a, b) => a - b);
}

/** Stops agent control on one tab cleanly and leaves the page open for the user. */
export async function stopTabControl(tabId: number): Promise<StopResult> {
  if (!Number.isSafeInteger(tabId) || tabId < 0)
    throw new Error(
      `INVALID_TARGET: tabId must be a non-negative integer, not ${JSON.stringify(tabId)}`,
    );
  const cell = cancelCellForTab(tabId);
  const handoff = Boolean(handoffFor(tabId));
  if (handoff)
    handleHandoffAnswer({ kind: "browser.code.handoff-answer", tabId, answer: "cancelled" });
  dropStartedHandoff(tabId);
  giveBack(tabId);
  forgetControl(tabId);
  forgetApprovedOrder(tabId);
  forgetAgentTab(tabId);
  const released = await releaseBrowserTab(tabId);
  return { tabId, stopped: cell || handoff || released, cell, handoff, released };
}
