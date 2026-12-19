// Browser-facing daemon surfaces mounted beside the Core transport: the /approvals inbox and
// the remote-view server (live tab viewer + one-tap request links). Binding follows the shared
// Tailscale opt-in or named private P2P bind instead of staying 127.0.0.1-only.
import { writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserControlService } from "./browser-control-service.js";
import type { AttentionRuntime } from "./attention-runtime.js";
import type { ApprovalsServer } from "./approvals.js";
import { startApprovalsInbox } from "./approvals-mount.js";
import { registerApprovalsUrl } from "./approvals-url.js";
import type { CoreDeps } from "./core-transport.js";
import { approvalCoreDeps, approvalsViewerFor, type CoreRouteExtras } from "./core-support.js";
import { startRemoteViewServer, type RemoteViewServer } from "./remote-view-server.js";
import { recordAuthHandback } from "./routine-events.js";
import { observeTabFacts } from "./site-account-observer.js";

export async function mountApprovals(
  browser: BrowserControlService,
  waiting: AttentionRuntime | undefined,
  directory: string,
  hostName: string,
  tailnetBind: string | undefined,
  remoteView: RemoteViewServer | undefined,
  extras: CoreRouteExtras,
): Promise<ApprovalsServer | undefined> {
  const viewer = approvalsViewerFor(remoteView);
  const approvals = await startApprovalsInbox(
    directory,
    browser,
    waiting,
    viewer,
    hostName,
    tailnetBind,
  );
  if (waiting)
    extras.approvals = approvalCoreDeps({
      browser,
      waiting,
      directory,
      hostName,
      viewer,
      remoteView,
      ...(approvals?.url ? { approvalsUrl: approvals.url } : {}),
    });
  registerApprovalsUrl(approvals?.url);
  return approvals;
}

export function wireRemoteView(
  remoteView: RemoteViewServer,
  browser: BrowserControlService,
): () => void {
  return browser.remoteViewLink().onBrowserPresence((clientId, connected) => {
    if (connected) remoteView.hub.browserReconnected(clientId);
    else remoteView.hub.browserDisconnected(clientId);
  });
}

/**
 * The interactive remote-view route: loopback-only by default, gated by a scoped bearer token
 * (from the remote config environment or generated per daemon) exchanged for short-lived signed
 * session tokens. Its link and primary token are left in an owner-only connection file.
 */
export async function startRemoteViewMount(
  directory: string,
  browser: BrowserControlService,
  hostName: string,
  deps: CoreDeps,
  bind?: string,
): Promise<RemoteViewServer | undefined> {
  const link = browser.remoteViewLink();
  const remoteView = await startRemoteViewServer({
    cdp: link.remoteViewChannel(),
    resolveTarget: (tabId, browserId) => link.resolveRemoteViewTab(tabId, browserId),
    listTabs: (browserId) => link.remoteViewTabs(browserId),
    gate: browser.tabHandoffs().gate,
    directory,
    hostName,
    ...(bind ? { bind } : {}),
    onAuthHandback: (event) => {
      const entry = deps.waiting?.queue.get(event.requestId);
      const owner =
        entry?.ownerPrincipal && entry.clientInstanceId === event.browser
          ? {
              ownerPrincipal: entry.ownerPrincipal,
              ...(entry.routineId ? { routineId: entry.routineId } : {}),
            }
          : undefined;
      void recordAuthHandback(directory, event, owner).catch(() => undefined);
    },
    observe: (session, lease) =>
      observeTabFacts(browser, directory, {
        tabId: lease.tabId,
        profile: lease.clientInstanceId,
      }),
  }).catch(() => undefined);
  if (!remoteView) return undefined;
  const connectionPath = join(directory, "remote-view-connection.json");
  await writeFile(
    connectionPath + ".tmp",
    JSON.stringify({
      url: remoteView.url,
      origin: remoteView.origin,
      port: remoteView.port,
      token: remoteView.bearerTokens[0] ?? "",
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(connectionPath + ".tmp", connectionPath))
    .catch(() => undefined);
  return remoteView;
}
