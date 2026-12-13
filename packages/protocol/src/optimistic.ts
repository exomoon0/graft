// Zero-flicker optimistic commits (p2 `optimistic-ui` pattern, adapted to Graft's surfaces):
// a reversible change is applied locally BEFORE its RPC resolves, reconciled with the server
// value on success, and rolled back on error; a confirm/irreversible change is NEVER applied
// optimistically — it lands only after the RPC (and any user confirmation) succeeds.
// Per surface: chat pin/archive/rename and sidebar pin are `reversible`; chat/sidebar delete,
// permission-mode changes and MCP irreversible writes stay confirm-gated and non-optimistic.

export type OptimisticChangeKind = "reversible" | "confirm" | "irreversible";

export interface OptimisticCommit<T> {
  kind: OptimisticChangeKind;
  /** Show the new value now. Called before `commit` only for reversible changes. */
  applyOptimistic: () => void | Promise<void>;
  /** Send the RPC and return the server's value (throwing on failure). */
  commit: () => Promise<T>;
  /** Undo `applyOptimistic`. Reversible changes only; called once on commit failure. */
  rollback?: () => void | Promise<void>;
  /** Reconcile with the server value after a successful commit (e.g. refetch). */
  reconcile?: (serverValue: T) => void | Promise<void>;
  /** Apply the confirmed server value. Non-reversible changes only; defaults to applyOptimistic. */
  applyConfirmed?: (serverValue: T) => void | Promise<void>;
}

/**
 * Runs one change under the optimistic rules above and returns the server value. Rollback and
 * reconcile errors never mask the commit outcome: a failed rollback leaves the caller's local
 * state to its next refetch, and a failed reconcile does not turn a committed change into an
 * error the caller might retry (and double-apply).
 */
export async function commitOptimistic<T>(change: OptimisticCommit<T>): Promise<T> {
  if (change.kind !== "reversible") {
    const serverValue = await change.commit();
    if (change.applyConfirmed) await change.applyConfirmed(serverValue);
    else await change.applyOptimistic();
    return serverValue;
  }
  await change.applyOptimistic();
  let serverValue: T;
  try {
    serverValue = await change.commit();
  } catch (error) {
    await swallow(() => change.rollback?.());
    throw error;
  }
  await swallow(() => change.reconcile?.(serverValue));
  return serverValue;
}

async function swallow(run: () => void | Promise<void>): Promise<void> {
  try {
    await run();
  } catch {
    // A rollback/reconcile failure must not mask the original commit result.
  }
}
