import type { BrowserStep } from "@browserkit/protocol";
import { addNote } from "./code-runtime-cell.js";
import type { Cell } from "./code-runtime-host.js";
import {
  LOOP_HANDOFF,
  LOOP_NUDGE,
  LoopGuard,
  WALL_CLOCK_HANDOFF,
  createWallClockCap,
  signatureOf,
} from "./native-browser-loop-guard.js";

/**
 * After a completed step: the stuck-loop detector hashes the action and the state it landed
 * on (hash only — a step can carry a typed secret). One nudge rides the result; a stuck run
 * or an expired wall clock pauses into the hand-off and then resumes with fresh counters. In
 * quiet mode the hand-off returns a structured blocker instead of waiting, and the affected
 * operation pauses while other jobs continue.
 */
export async function opsGuardAfterStep(
  cell: Cell,
  step: BrowserStep,
  result: unknown,
  handoff: (cell: Cell, request: object) => Promise<unknown>,
): Promise<void> {
  cell.opsGuard ??= new LoopGuard();
  cell.opsClock ??= createWallClockCap();
  const seen = result as { kind?: unknown; tab?: { url?: unknown; target?: { tabId?: unknown } } };
  const verdict = cell.opsGuard.observe(
    signatureOf({
      action: step,
      state: { kind: seen?.kind ?? null, url: seen?.tab?.url ?? null },
    }),
  );
  if (verdict.verdict === "nudged") addNote(result, LOOP_NUDGE);
  const tabId =
    "target" in step && typeof step.target.tabId === "number"
      ? step.target.tabId
      : typeof seen?.tab?.target?.tabId === "number"
        ? seen.tab.target.tabId
        : undefined;
  if (tabId === undefined) return;
  const expired = cell.opsClock.check().expired;
  if (verdict.verdict !== "stuck" && !expired) return;
  const paused = await handoff(cell, {
    target: { tabId },
    message: verdict.verdict === "stuck" ? LOOP_HANDOFF : WALL_CLOCK_HANDOFF,
  }).catch(() => undefined);
  if (paused && typeof paused === "object" && "blocked" in paused)
    addNote(
      result,
      `HANDOFF_BLOCKED: ${(paused as { category?: string }).category ?? "handoff"} needs the user; the affected operation is paused and other jobs continue`,
    );
  cell.opsGuard.reset();
  cell.opsClock.reset();
}
