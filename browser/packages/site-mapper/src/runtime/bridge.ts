import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir } from "@graft/location";

// The connection to the user's browser: browserkit's local bridge. Each call
// runs a small piece of browser code in a named session; tabs and variables persist per session.

export function bridgeDataDirectory(): string {
  const home = process.env.BROWSERKIT_HOME ?? process.env.BROWSER_USE_EXTENSION_HOME;
  if (home) return home;
  if (process.platform === "win32" && process.env.LOCALAPPDATA)
    return join(process.env.LOCALAPPDATA, "browserkit");
  if (process.platform === "darwin")
    return join(homedir(), "Library", "Application Support", "browserkit");
  return join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "browserkit");
}

export interface CellResult {
  value?: unknown;
  output?: string;
  error?: string;
}

export class BrowserNotConnected extends Error {
  constructor(detail: string) {
    super(
      `${detail} Open Chrome with the Graft extension loaded (run \`graft setup\` from your Graft checkout if it is not installed), then try again.`,
    );
    this.name = "BrowserNotConnected";
  }
}

type Waiter = {
  resolve(value: Record<string, unknown>): void;
  onEvent?: (event: Record<string, unknown>) => void;
};

/** What the runtime needs from a browser connection; anything that can run browser code fits. */
export interface Bridge {
  /** Runs browser code in a named session (tabs and variables persist per session). */
  run(
    code: string,
    options?: { session?: string; timeoutMs?: number; browser?: string },
  ): Promise<unknown>;
  status(): Promise<{ browsers: number }>;
  close(): void;
}

/** The browserkit bridge, over its local WebSocket. */
export class BridgeClient implements Bridge {
  private sequence = 0;
  private readonly waiting = new Map<number, Waiter>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as Record<string, unknown>;
      const waiter = this.waiting.get(Number(message.id));
      if (!waiter) return;
      if (message.event) waiter.onEvent?.(message);
      else {
        this.waiting.delete(Number(message.id));
        waiter.resolve(message);
      }
    });
    socket.addEventListener("close", () => {
      for (const waiter of this.waiting.values())
        waiter.resolve({ error: "The browser bridge disconnected." });
      this.waiting.clear();
    });
  }

  static async connect(): Promise<BridgeClient> {
    const home = bridgeDataDirectory();
    await ensurePrivateDir(home, {
      create: false,
      fix: "Set BROWSERKIT_HOME to a directory you own with mode 700.",
    });
    let state: { port: number; token: string };
    try {
      state = JSON.parse(await readFile(join(home, "bridge.json"), "utf8")) as typeof state;
    } catch {
      throw new BrowserNotConnected("The browser bridge has never run on this machine.");
    }
    const socket = new WebSocket(`ws://127.0.0.1:${state.port}/client`);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new BrowserNotConnected("The browser bridge did not answer.")),
        5000,
      );
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new BrowserNotConnected("The browser bridge is not running."));
      });
      socket.addEventListener("open", () =>
        socket.send(JSON.stringify({ kind: "hello", token: state.token })),
      );
      socket.addEventListener(
        "message",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    return new BridgeClient(socket);
  }

  private request(
    kind: string,
    body: Record<string, unknown> = {},
    onEvent?: Waiter["onEvent"],
  ): Promise<Record<string, unknown>> {
    const id = ++this.sequence;
    return new Promise((resolve) => {
      this.waiting.set(id, { resolve, ...(onEvent ? { onEvent } : {}) });
      this.socket.send(JSON.stringify({ id, kind, ...body }));
    });
  }

  async status(): Promise<{ browsers: number }> {
    const reply = await this.request("status");
    return { browsers: Number(reply.browsers ?? 0) };
  }

  /** Runs browser code; throws with the cell's error so callers see what the page said. */
  async run(
    code: string,
    options: { session?: string; timeoutMs?: number; browser?: string } = {},
  ): Promise<unknown> {
    const reply = (await this.request("run", {
      code,
      session: options.session ?? "site-to-api",
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.browser ? { browser: options.browser } : {}),
    })) as CellResult;
    if (reply.error) {
      if (/BROWSER_OFFLINE|no browser/i.test(reply.error))
        throw new BrowserNotConnected("No browser is connected to the bridge.");
      throw new Error(reply.error);
    }
    return reply.value;
  }

  close(): void {
    this.socket.close();
  }
}

/** One shared connection per process, opened on first use. */
let shared: Promise<Bridge> | undefined;
let custom: Bridge | undefined;

/** Routes every browser call through another connection (an app that runs browser code itself). */
export function useBrowser(bridge: Bridge | undefined): void {
  custom = bridge;
  shared = undefined;
}

export function sharedBridge(): Promise<Bridge> {
  if (custom) return Promise.resolve(custom);
  shared ??= BridgeClient.connect().catch((error: unknown) => {
    shared = undefined;
    throw error;
  });
  return shared;
}

export async function closeSharedBridge(): Promise<void> {
  const current = shared;
  shared = undefined;
  if (current) (await current.catch(() => undefined))?.close();
}
