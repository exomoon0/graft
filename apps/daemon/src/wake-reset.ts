import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";

/** Terminate every browser/extension socket so the extension reconnects on the fresh network. */
export function resetBrowserConnections(browser: BrowserControlService): number {
  let closed = 0;
  for (const socket of browser.executorSockets()) {
    if (socket.readyState === WebSocket.CLOSED || socket.readyState === WebSocket.CLOSING) continue;
    socket.terminate();
    closed += 1;
  }
  return closed;
}

/** Reset browser/extension and core transport sockets in one call for a wake guard reset. */
export function resetDaemonConnections(
  runtime: { browserControl: BrowserControlService } | undefined,
  core: { resetConnections(): number } | undefined,
): number {
  const browserClosed = runtime ? resetBrowserConnections(runtime.browserControl) : 0;
  return browserClosed + (core?.resetConnections() ?? 0);
}
