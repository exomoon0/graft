// A one-use viewer URL does not own the pause. The tab's human lease survives URL rotation.
// A relay opened for a waiting auth request carries that request's kind and expected account
// into the durable lease, so handing back while still on /login or the wrong account never
// releases the auth gate.
import { join } from "node:path";
import type { BrowserTargetKey } from "@graft/protocol";
import { targetIdentity } from "./browser-control-values.js";
import { originOf } from "./remote-view-profile.js";
import {
  checkLeasePostcondition,
  handoffLeaseBook,
  RemoteViewLeaseStore,
  type LeaseObservedState,
} from "./remote-view-lease.js";
import type { HandoffPauseGate } from "./tab-handoff-state.js";
import type {
  HandoffRequestBinding,
  ResolvedHandoffTab,
  TabHandoffDeps,
} from "./tab-handoff-types.js";

export class TabRelayLeases {
  private readonly book: ReturnType<typeof handoffLeaseBook>;

  constructor(
    gate: HandoffPauseGate,
    private readonly resolve: TabHandoffDeps["resolveTarget"],
    private readonly observe?: (
      target: BrowserTargetKey,
    ) => Promise<LeaseObservedState | undefined>,
  ) {
    this.book = handoffLeaseBook(gate);
  }

  persistAt(directory: string): void {
    this.book.configure(new RemoteViewLeaseStore(join(directory, "remote-view-leases.json")));
  }

  requestFor(target: BrowserTargetKey): string | undefined {
    const lease = this.book.leases.get(targetIdentity(target));
    return lease?.surface === "relay" ? lease.sessionId : undefined;
  }

  reserve(id: string, target: BrowserTargetKey): boolean {
    return this.book.reserveViewer(targetIdentity(target), "relay:" + id);
  }

  detach(id: string, target: BrowserTargetKey): void {
    this.book.releaseViewer(targetIdentity(target), "relay:" + id);
  }

  acquire(
    id: string,
    tab: ResolvedHandoffTab,
    now: number,
    request?: HandoffRequestBinding,
  ): boolean {
    const key = targetIdentity(tab.target);
    if (this.requestFor(tab.target) === id) return true;
    const expectedOrigin = originOf(tab.url ?? "");
    return this.book.acquire({
      surface: "relay",
      requestId: request?.id ?? id,
      sessionId: id,
      targetKey: key,
      tabId: tab.target.tabId,
      clientInstanceId: tab.target.clientInstanceId,
      title: "",
      url: "",
      ...(request?.kind === "auth" ? { kind: "auth" } : {}),
      ...(request?.expectedAccount ? { expectedAccount: request.expectedAccount } : {}),
      ...(expectedOrigin ? { expectedOrigin } : {}),
      acquiredAt: now,
      pausedKeys: [key],
    });
  }

  async handback(
    id: string,
    target: BrowserTargetKey,
    stillCurrent: () => boolean,
  ): Promise<boolean> {
    const key = targetIdentity(target);
    const lease = this.book.leases.get(key);
    if (!lease || lease.surface !== "relay" || lease.sessionId !== id) return false;
    const observed = await this.resolve(target.tabId, target.clientInstanceId).catch(
      () => undefined,
    );
    if (!observed || !stillCurrent() || targetIdentity(observed.target) !== key) return false;
    // A real relay supplies an origin at acquisition. An absent URL cannot satisfy it.
    if (lease.expectedOrigin && !observed.url) return false;
    const facts = await this.observe?.(target).catch(() => undefined);
    if (
      !checkLeasePostcondition(lease, { ...(observed.url ? { url: observed.url } : {}), ...facts })
        .ok
    )
      return false;
    return this.book.release(lease);
  }
}
