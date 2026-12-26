import {
  BrowserInventoryDeltaMessageSchema,
  BrowserInventoryFullSchema,
  type BrowserInventoryDeltaMessage,
  type BrowserInventoryFull,
  type BrowserTab,
  type BrowserTargetKey,
  type BrowserWindow,
} from "@graft/protocol";

interface Snapshot {
  browserRunId: string;
  generation: number;
  lastSequence: number;
  capabilities: Set<string>;
  windows: Map<number, BrowserWindow>;
  tabs: Map<number, BrowserTab>;
}

export class BrowserInventoryRegistry {
  private readonly clients = new Map<string, Snapshot>();

  applyFull(candidate: unknown): BrowserInventoryFull | "duplicate" | undefined {
    const parsed = BrowserInventoryFullSchema.safeParse(candidate);
    if (!parsed.success || !validFull(parsed.data)) return undefined;
    const next = parsed.data;
    const current = this.clients.get(next.clientInstanceId);
    // A second full snapshot of the same run (a reconnect that lost the generation race, or the
    // same socket sending the snapshot twice) is not a new inventory. Rejecting it used to close
    // the live socket, so a named browser vanished between parallel pins.
    if (current?.browserRunId === next.browserRunId && current.generation >= next.generation)
      return "duplicate";
    this.clients.set(next.clientInstanceId, {
      browserRunId: next.browserRunId,
      generation: next.generation,
      lastSequence: 0,
      capabilities: new Set(next.capabilities ?? []),
      windows: new Map(next.windows.map((item) => [item.windowId, item])),
      tabs: new Map(next.tabs.map((item) => [item.target.tabId, item])),
    });
    return next;
  }

  applyDelta(candidate: unknown): { applied: boolean; expectedSequence: number } | undefined {
    const parsed = BrowserInventoryDeltaMessageSchema.safeParse(candidate);
    if (!parsed.success) return undefined;
    const message = parsed.data;
    const current = this.clients.get(message.clientInstanceId);
    if (!current || current.browserRunId !== message.browserRunId) return undefined;
    if (current.generation !== message.generation)
      return { applied: false, expectedSequence: current.lastSequence + 1 };
    if (message.sequence !== current.lastSequence + 1)
      return { applied: false, expectedSequence: current.lastSequence + 1 };
    if (!validDelta(message, current)) return undefined;
    applyToSnapshot(message, current);
    current.lastSequence = message.sequence;
    return { applied: true, expectedSequence: current.lastSequence + 1 };
  }

  get(clientInstanceId: string): BrowserInventoryFull | undefined {
    const current = this.clients.get(clientInstanceId);
    if (!current) return undefined;
    return {
      kind: "browser.inventory.full",
      clientInstanceId,
      browserRunId: current.browserRunId,
      generation: current.generation,
      ...(current.capabilities.size ? { capabilities: [...current.capabilities] as never } : {}),
      windows: [...current.windows.values()],
      tabs: [...current.tabs.values()],
    };
  }

  /** Whether any connected browser inventory reported the named capability. */
  supportsCapability(capability: string): boolean {
    for (const snapshot of this.clients.values())
      if (snapshot.capabilities.has(capability)) return true;
    return false;
  }

  /**
   * Drops a tab known to be gone: only the exact target (same incarnation). A tab id the
   * browser has already replaced under a new incarnation is live and stays. A later upsert
   * from the browser brings an evicted tab back if it lives.
   */
  evict(target: BrowserTargetKey): boolean {
    const tabs = this.clients.get(target.clientInstanceId)?.tabs;
    const tab = tabs?.get(target.tabId);
    if (!tabs || !tab || !sameKey(tab.target, target)) return false;
    return tabs.delete(target.tabId);
  }

  /** Drops a disconnected browser's cached inventory so its stale tabs cannot be routed to. */
  drop(clientInstanceId: string): boolean {
    return this.clients.delete(clientInstanceId);
  }

  /** The one browser currently showing `tabId`, or undefined when none — or several — do. */
  findClientForTab(tabId: number): string | undefined {
    let found: string | undefined;
    for (const [clientInstanceId, snapshot] of this.clients) {
      if (!snapshot.tabs.has(tabId)) continue;
      if (found !== undefined && found !== clientInstanceId) return undefined;
      found = clientInstanceId;
    }
    return found;
  }

  findTarget(target: BrowserTargetKey): BrowserTab | undefined {
    const tab = this.clients.get(target.clientInstanceId)?.tabs.get(target.tabId);
    return tab && sameKey(tab.target, target) ? tab : undefined;
  }
}

function validFull(inventory: BrowserInventoryFull): boolean {
  const windows = new Set(inventory.windows.map((item) => item.windowId));
  if (windows.size !== inventory.windows.length) return false;
  const tabIds = new Set<number>();
  for (const tab of inventory.tabs) {
    if (
      tab.target.clientInstanceId !== inventory.clientInstanceId ||
      tab.target.browserRunId !== inventory.browserRunId ||
      !windows.has(tab.windowId) ||
      tabIds.has(tab.target.tabId)
    )
      return false;
    tabIds.add(tab.target.tabId);
  }
  return true;
}

function validDelta(message: BrowserInventoryDeltaMessage, current: Snapshot): boolean {
  const { delta } = message;
  if (delta.kind === "tab.upsert") {
    if (!keyMatches(delta.tab.target, message) || !current.windows.has(delta.tab.windowId))
      return false;
    const previous = current.tabs.get(delta.tab.target.tabId);
    return (
      !previous ||
      !sameKey(previous.target, delta.tab.target) ||
      delta.tab.documentEpoch >= previous.documentEpoch
    );
  }
  if (delta.kind === "tab.remove") return keyMatches(delta.target, message);
  return true;
}

function keyMatches(key: BrowserTargetKey, message: BrowserInventoryDeltaMessage): boolean {
  return (
    key.clientInstanceId === message.clientInstanceId && key.browserRunId === message.browserRunId
  );
}

function applyToSnapshot(message: BrowserInventoryDeltaMessage, current: Snapshot): void {
  const { delta } = message;
  if (delta.kind === "tab.upsert") current.tabs.set(delta.tab.target.tabId, delta.tab);
  else if (delta.kind === "tab.remove") {
    const tab = current.tabs.get(delta.target.tabId);
    if (tab && sameKey(tab.target, delta.target)) current.tabs.delete(delta.target.tabId);
  } else if (delta.kind === "window.upsert")
    current.windows.set(delta.window.windowId, delta.window);
  else if (delta.kind === "window.remove") {
    current.windows.delete(delta.windowId);
    for (const [tabId, tab] of current.tabs)
      if (tab.windowId === delta.windowId) current.tabs.delete(tabId);
  }
}

function sameKey(left: BrowserTargetKey, right: BrowserTargetKey): boolean {
  return (
    left.clientInstanceId === right.clientInstanceId &&
    left.browserRunId === right.browserRunId &&
    left.tabId === right.tabId &&
    left.tabIncarnation === right.tabIncarnation
  );
}
