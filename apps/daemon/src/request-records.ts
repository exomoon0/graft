// Creates one durable remote-view request record per attention entry, keyed by the same stable
// id, so approvals links, NDJSON and one-tap remote-view all open the exact profile+tab.
import type { AttentionEntry } from "./attention-queue.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import { REMOTE_REQUEST_ID } from "./remote-session-token.js";
import { RemoteViewStore } from "./remote-view-store.js";

export function wireRequestRecords(directory: string, waiting: AttentionRuntime | undefined): void {
  if (!waiting) return;
  const store = new RemoteViewStore(directory);
  const add = (entry: AttentionEntry) => {
    if (!REMOTE_REQUEST_ID.test(entry.id)) return;
    void store.create(entry, entry.id, new Date(), 3600).catch(() => undefined);
  };
  for (const entry of waiting.queue.list()) add(entry);
  waiting.queue.onRequested(add);
}
