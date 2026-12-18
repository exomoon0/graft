import { WebSocket } from "ws";
import { BrowserControlService } from "./browser-control-service.js";

// Chrome offers its own "Save password?" on every submitted password. Graft keeps no passwords of
// its own, so the moment a profile connects Graft hands Chrome back the user's own setting: their
// own logins keep Chrome's prompt. The engine switches the offer off just before a submit of a
// password the agent typed itself.

/** Tells one connected browser to use the user's own Chrome password-saving setting. */
export async function syncPasswordSaving(
  _dataRoot: string,
  _browserId: string,
  socket: WebSocket,
): Promise<void> {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ kind: "native.password-saving", managed: false }));
}

/** The daemon's browser control: tidies on startup and syncs password saving on each connect. */
export function browserControlFor(dataRoot: string): BrowserControlService {
  const browserControl = new BrowserControlService(dataRoot);
  browserControl.enableStartupTidy();
  browserControl.onBrowserConnected(
    (id, socket) => void syncPasswordSaving(dataRoot, id, socket).catch(() => undefined),
  );
  return browserControl;
}
