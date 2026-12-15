import WebSocket from "ws";

// Chrome I/O helpers for managed profiles: reading JSON over the debugging port, asking
// Chrome to close itself gracefully, and reading the extension's client instance id.

const INSTANCE_KEY = "graft-client-instance-id";

/** Fetches and parses JSON from the debugging endpoint; throws on any non-2xx answer. */
export async function defaultFetchJson(url: string, init?: { method?: string }): Promise<unknown> {
  const reply = await fetch(url, init);
  if (!reply.ok) throw new Error(`HTTP ${reply.status}`);
  return reply.json();
}

/**
 * Asks Chrome to close itself (Browser.close over CDP): the clean shutdown a user gets from
 * quitting, flushing storage and cookies. False when the endpoint does not answer.
 */
export async function gracefulCloseChrome(port: number): Promise<boolean> {
  const version = (await defaultFetchJson(`http://127.0.0.1:${port}/json/version`)) as
    { webSocketDebuggerUrl?: string } | undefined;
  if (!version?.webSocketDebuggerUrl) return false;
  return new Promise((done) => {
    const socket = new WebSocket(version.webSocketDebuggerUrl as string);
    const timer = setTimeout(() => {
      socket.terminate();
      done(false);
    }, 3_000);
    socket.once("open", () => {
      socket.send(JSON.stringify({ id: 1, method: "Browser.close" }), () => {
        clearTimeout(timer);
        socket.close();
        done(true);
      });
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

/**
 * Reads the extension's persisted clientInstanceId over the debugging port's service-worker
 * target, so the launched profile can be named for --browser. Best-effort: bounded and silent.
 */
export async function readInstanceIdFromChrome(port: number): Promise<string | undefined> {
  const targets = (await defaultFetchJson(`http://127.0.0.1:${port}/json/list`)) as
    { type?: string; url?: string; webSocketDebuggerUrl?: string }[] | undefined;
  const worker = targets?.find(
    (item) =>
      item.webSocketDebuggerUrl &&
      (item.type === "service_worker" || item.url?.endsWith("/service-worker.js")),
  );
  if (!worker?.webSocketDebuggerUrl) return undefined;
  return new Promise((done) => {
    const socket = new WebSocket(worker.webSocketDebuggerUrl as string);
    const timer = setTimeout(() => {
      socket.terminate();
      done(undefined);
    }, 5_000);
    socket.once("open", () => {
      socket.send(
        JSON.stringify({
          id: 1,
          method: "Runtime.evaluate",
          params: {
            expression: `chrome.storage.local.get('${INSTANCE_KEY}').then(s => s['${INSTANCE_KEY}'] || '')`,
            awaitPromise: true,
            returnByValue: true,
          },
        }),
      );
    });
    socket.once("message", (raw) => {
      clearTimeout(timer);
      socket.close();
      try {
        const reply = JSON.parse(String(raw)) as { result?: { result?: { value?: unknown } } };
        const value = reply.result?.result?.value;
        done(typeof value === "string" && value ? value : undefined);
      } catch {
        done(undefined);
      }
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done(undefined);
    });
  });
}
