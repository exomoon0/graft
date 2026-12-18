// One honest hand-off when another extension's chrome-extension:// frame blocks the debugger and
// there is no loopback CDP endpoint to work around it (a stock everyday Chrome, or an ambiguous
// manager with several visible frames / no anchored suggestion). The single card says what the
// person can actually do; it never claims a menu opened or a click landed.

import { engineDebug } from "./native-debug-log.js";
import type { HandoffOutcome } from "./native-browser-handoff.js";
import { BrowserActionError } from "./native-browser-common.js";
import { attachBlockHint } from "./native-browser-attach-block.js";
import {
  recordExtensionFrameOutcome,
  type ExtensionFrameKind,
} from "./native-browser-extension-frame-diagnosis.js";
import { engineConfig } from "./engine-config.js";

export const PASSWORD_MANAGER_HANDOFF_MESSAGE =
  "Sign in with your password manager, then return control";

const runs = new Map<number, Promise<HandoffOutcome>>();

/** Shows at most one password-manager hand-off card per tab at a time. */
export async function requestPasswordManagerHandoff(tabId: number): Promise<HandoffOutcome> {
  const existing = runs.get(tabId);
  if (existing) return existing;
  const run = (async (): Promise<HandoffOutcome> => {
    try {
      const { handOffToUser } = await import("./native-browser-handoff.js");
      return await handOffToUser(tabId, PASSWORD_MANAGER_HANDOFF_MESSAGE, () => true, undefined, {
        kind: "auth",
      });
    } catch (error) {
      engineDebug("handoff", "password-manager-failed", { tab: tabId, error: String(error) });
      return "cancelled";
    }
  })();
  runs.set(tabId, run);
  try {
    return await run;
  } finally {
    runs.delete(tabId);
  }
}

/** The honest, inspection-backed failure for an extension-frame attach block with no way around it. */
export async function honestAttachBlock(
  tabId: number,
  error: unknown,
  kind: ExtensionFrameKind | undefined,
): Promise<Error> {
  const outcome =
    kind === "popup_confirmed" || kind === "extension_frame_suspected" ? kind : undefined;
  if (outcome) {
    recordExtensionFrameOutcome(tabId, outcome);
    // Pause cleanly with one honest hand-off card (deduped per tab): the step fails with what
    // the inspection actually saw, and the person signs in with their manager, then returns
    // control. Never awaited here, so the failing step still reports at once.
    void requestPasswordManagerHandoff(tabId).catch(() => "cancelled");
  }
  const autofillOn = await engineConfig
    .allowPasswordManagerAutofill()
    .then((value) => value === true)
    .catch(() => false);
  const cause = error instanceof BrowserActionError ? error.detail : String(error);
  return new BrowserActionError(
    "DEBUGGER_DETACHED",
    `Tab ${tabId} is blocked by another extension (${attachBlockHint("extension-frame", autofillOn, outcome)}); it stays yours and the next step retries. Cause: ${cause.slice(0, 300)}`,
  );
}
