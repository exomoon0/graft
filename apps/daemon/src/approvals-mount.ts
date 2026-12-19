// Mounts the loopback approvals inbox beside the core connection file (mode 0600) and wires its
// optional viewer link plus local tab focus fallback.
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startApprovalsServer, type ApprovalsServer, type ApprovalsViewer } from "./approvals.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import type { BrowserControlService } from "./browser-control-service.js";

export async function startApprovalsInbox(
  directory: string,
  browser: BrowserControlService,
  waiting: AttentionRuntime | undefined,
  viewer?: ApprovalsViewer,
  hostName?: string,
  bind?: string,
): Promise<ApprovalsServer | undefined> {
  if (!waiting) return undefined;
  const approvals = await startApprovalsServer({
    waiting,
    directory,
    ...(viewer ? { viewer } : {}),
    ...(hostName ? { hostName } : {}),
    ...(bind ? { bind } : {}),
    focus: (entry) => {
      const socket = browser.executorSocket(entry.clientInstanceId);
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify({ kind: "browser.code.handoff-focus", tabId: entry.tabId }));
      return true;
    },
  }).catch(() => undefined);
  if (!approvals) return undefined;
  const approvalsPath = join(directory, "approvals-connection.json");
  await writeFile(
    approvalsPath + ".tmp",
    JSON.stringify({
      url: approvals.url,
      origin: approvals.origin,
      port: approvals.port,
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(approvalsPath + ".tmp", approvalsPath))
    .catch(() => undefined);
  return approvals;
}
