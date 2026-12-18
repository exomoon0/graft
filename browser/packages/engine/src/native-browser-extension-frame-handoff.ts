// One honest hand-off when another extension's chrome-extension:// frame blocks the debugger and
// there is no loopback CDP endpoint to work around it (a stock everyday Chrome, or an ambiguous
// manager with several visible frames / no anchored suggestion). The single card says what the
// person can actually do; it never claims a menu opened or a click landed.

import { engineDebug } from "./native-debug-log.js";

export const PASSWORD_MANAGER_HANDOFF_MESSAGE =
  "Sign in with your password manager, then return control";

const runs = new Map<number, Promise<"done" | "cancelled">>();

/** Shows at most one password-manager hand-off card per tab at a time. */
export async function requestPasswordManagerHandoff(tabId: number): Promise<"done" | "cancelled"> {
  const existing = runs.get(tabId);
  if (existing) return existing;
  const run = (async (): Promise<"done" | "cancelled"> => {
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
