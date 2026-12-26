// Per-chat tab associations: which tabs a chat was given, whether it opened or borrowed them,
// and how they are pruned when Chrome no longer lists them.
import type { BrowserTargetKey } from "@graft/protocol";
import type { BrowserInventoryRegistry } from "./browser-inventory-registry.js";

export type Ownership = "borrowed" | "agent-created";
export type AcquisitionSource = "user-context" | "user-picker" | "agent-open";
export interface Association {
  target: BrowserTargetKey;
  ownership: Ownership;
  source: AcquisitionSource;
}

function identity(target: BrowserTargetKey): string {
  return `${target.clientInstanceId}/${target.browserRunId}/${target.tabId}/${target.tabIncarnation}`;
}

export function recordAssociation(
  associations: Map<string, Map<string, Association>>,
  chatId: string,
  target: BrowserTargetKey,
  ownership: Ownership,
  source: AcquisitionSource,
): void {
  let byTarget = associations.get(chatId);
  if (!byTarget) associations.set(chatId, (byTarget = new Map()));
  const key = identity(target);
  const previous = byTarget.get(key);
  // Explicit attachTab can only add a borrower; a chat's own agent-created claim is never
  // weakened to borrowed by attaching its own tab again.
  const kept = previous?.ownership === "agent-created";
  byTarget.set(key, {
    target,
    ownership: kept ? "agent-created" : ownership,
    source: kept ? previous.source : source,
  });
}

/**
 * The chat's tabs that still exist, newest last, at most the protocol's 64. Closed tabs are
 * forgotten here: a long session must never fill the list with tabs that are gone.
 */
export function liveAssociationTargets(
  associations: Map<string, Map<string, Association>>,
  chatId: string,
  inventories: BrowserInventoryRegistry | undefined,
): BrowserTargetKey[] {
  const byTarget = associations.get(chatId);
  if (!byTarget) return [];
  if (inventories)
    for (const [key, { target }] of byTarget)
      if (inventories.get(target.clientInstanceId) && !inventories.findTarget(target))
        byTarget.delete(key);
  return [...byTarget.values()].map((item) => item.target).slice(-64);
}
