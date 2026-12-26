// The vault half of a browser-code cell: keeping a typed password so the run can tell whether
// Chrome or the user's password manager saved it, hiding it from the trace, and asking the
// user to unlock or hand over when neither did. Extracted from code-runtime-host.ts unchanged
// in behaviour; the host passes its cell-scoped calls (Core requests, hand-offs, started
// hand-offs) in as hooks.
import type { HandoffMeta } from "@browserkit/protocol";
import type { HandoffOutcome } from "./native-browser-handoff.js";
import { addNote } from "./code-runtime-cell.js";
import type { Cell } from "./code-runtime-host.js";
import { engineDebug } from "./native-debug-log.js";
import { agentTypedIn } from "./native-browser-password-lock.js";
import { settleWithin } from "./settle-within.js";
import {
  SAVE_IN_CHROME,
  UNSAVED_LOGIN_NOTE,
  UNSAVED_LOGIN_SAVED,
  VAULT_PENDING,
  VAULT_SAVED,
  captureTypedPassword,
  finishVaultCapture,
  vaultCandidate,
} from "./native-browser-vault.js";

/** A hand-off started ahead of its cell (see code-runtime-host.ts), as the vault reads it. */
export interface StartedHandoff {
  token: object;
  run: Promise<HandoffOutcome>;
  cellId: string;
  protect: { meta: HandoffMeta; field?: unknown };
}

/** The host's cell-scoped calls the vault save flow needs. */
export interface VaultHooks {
  callCore(cell: Cell, request: unknown): Promise<unknown>;
  handoff(cell: Cell, request: object): Promise<unknown>;
  startedHandoffs: Map<number, StartedHandoff>;
}

/** Keeps a password a person typed, so the run can tell whether Chrome saved it. */
export async function beforeSubmit(_cell: Cell, tabId: number): Promise<void> {
  // Probing attaches the debugger, which costs a click its popup: skip tabs the agent typed nothing
  // in (a person's login during a hand-off is caught by the hand-off itself).
  if (agentTypedIn(tabId) && !vaultCandidate(tabId))
    await captureTypedPassword(tabId).catch(() => undefined);
  // Keyboard typing carries the value in its step; the trace never keeps a password.
  hideTypedPassword(_cell, tabId);
}

/**
 * Replaces the password a step typed (fill, keyboard.type, pressSequentially, paste) with a marker
 * in the trace. The value is learned when the submit probes the form, so this runs over the steps
 * already recorded, not only the current one.
 */
export function hideTypedPassword(cell: Cell, tabId: number): void {
  if (!vaultCandidate(tabId)) return;
  // A password form was involved: redact input payloads without comparing or retaining the secret.
  for (const entry of cell.steps) {
    const action = entry.action as Record<string, unknown> | undefined;
    if ((action?.target as { tabId?: number } | undefined)?.tabId !== tabId) continue;
    if (!action || entry.disposition === "running") continue;
    for (const field of ["value", "keys", "text"])
      if (typeof action[field] === "string") action[field] = "[hidden password-form input]";
  }
}

/**
 * Saves a login the agent typed once its form went through. The capture waits for the page's own
 * answer (a form that stays a few seconds before it moves still counts), because the host call
 * that saves belongs to this cell: returning first and saving later lost slow successes when the
 * cell was already gone. When no password manager took it, only Chrome's own "Save password?"
 * prompt can keep it, and agent code cannot click browser UI, so the kernel asks the user itself
 * and no model can skip it. With no manager set up the answer is instant: the click waits for the
 * user and its note says how it went.
 */
export async function vaultAfterSubmit(
  cell: Cell,
  target: { tabId: number },
  result: unknown,
  hooks: VaultHooks,
): Promise<void> {
  if (!vaultCandidate(target.tabId)) return;
  const outcome = await finishVaultCapture(target.tabId, (request) =>
    hooks.callCore(cell, request),
  ).catch(() => undefined);
  engineDebug("vault", "after-submit-outcome", { tab: target.tabId, outcome });
  if (outcome === "saved") return addNote(result, VAULT_SAVED);
  if (outcome === "pending") return addNote(result, VAULT_PENDING);
  if (outcome !== "unsaved") return;
  // Wait at most 20s for Chrome's save prompt so an away user does not hold the run until timeout.
  await hooks
    .handoff(cell, { target, message: SAVE_IN_CHROME, start: true })
    .catch(() => undefined);
  const run = hooks.startedHandoffs.get(target.tabId)?.run;
  const asked = run ? await settleWithin(run, SAVE_PROMPT_WAIT_MS) : "failed";
  if (asked !== "done") hooks.startedHandoffs.delete(target.tabId);
  addNote(result, asked === "done" ? UNSAVED_LOGIN_SAVED : UNSAVED_LOGIN_NOTE);
}
const SAVE_PROMPT_WAIT_MS = 20_000;
