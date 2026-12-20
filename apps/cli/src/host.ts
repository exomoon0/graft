import { readFile } from "node:fs/promises";
// Types only at load: the site-to-api module costs most of a second to import, and lean commands
// like `graft status` never need it.
import type { Bridge, ModelLike } from "@browserkit/tools/site-to-api";
import { configureCliHost } from "browserkit/dist/host.js";
import { GraftClient } from "./client.js";
import { cellErrorMessage, journalPath, offline, runCellOn, type BrowserCell } from "./cell-run.js";
import type { ResolvedRemoteTarget } from "./remotes.js";
import { adBlockEnvValue, adBlockOptedOutByEnv } from "@browserkit/engine/adblock-filter";
import { ExecutionBrowser, type BrowserDispatch } from "./browser-selection.js";

// What browserkit's commands need from Graft: the browser is the user's Chrome, reached through
// the daemon's executor (the same runtime browser_code uses). There is no Graft model any more:
// model() returns undefined, so model-dependent legacy commands refuse clearly. The browser
// connects only when a command actually needs it, so `graft sites`, `graft call --transport direct`
// and plain-HTTP reads work with Graft closed, exactly like browserkit's own command line.

type Json = Record<string, unknown>;
export type { BrowserCell } from "./cell-run.js";

export class DaemonHost {
  private client: GraftClient | undefined;
  private connecting: Promise<GraftClient> | undefined;
  private browserUsed = false;
  private readonly executionBrowser = new ExecutionBrowser();
  /** `--browser <name>` on any command: every cell it runs goes to that Chrome profile. */
  private pinnedBrowser: string | undefined;
  /** `--host <name|url>` or `--browser <profile>@<remote>`: which daemon this command talks to. */
  private target: ResolvedRemoteTarget | undefined;
  /** `--no-ad-block` / GRAFT_AD_BLOCK=0: omit to use the extension's stored adBlock setting. */
  private adBlockValue: boolean | undefined = adBlockOptedOutByEnv(adBlockEnvValue())
    ? false
    : undefined;

  /** Sends cells without their own `browser` to the named profile (a name from graft browsers). */
  pinBrowser(name: string | undefined): void {
    this.pinnedBrowser = name || undefined;
  }

  get browser(): string | undefined {
    return this.pinnedBrowser;
  }

  setTarget(target: ResolvedRemoteTarget | undefined): void {
    this.target = target;
  }

  /** Sets the per-run ad/tracker blocker override (false = --no-ad-block, undefined = setting). */
  setAdBlock(value: boolean | undefined): void {
    this.adBlockValue = value;
  }

  /** The active CLI ad-block override, if any. */
  adBlock(): boolean | undefined {
    return this.adBlockValue;
  }

  /** The selected remote's name (or endpoint), or undefined for the local daemon. */
  get remoteLabel(): string | undefined {
    return this.target ? (this.target.name ?? this.target.endpoint) : undefined;
  }

  hasRemoteTarget(): boolean {
    return this.target !== undefined;
  }

  connect(): Promise<GraftClient> {
    if (this.client) return Promise.resolve(this.client);
    const target = this.target;
    this.connecting ??= GraftClient.connect(
      target ? { endpoint: target.endpoint, token: target.token, invite: target.invite } : {},
    ).then(
      (client) => {
        this.client = client;
        return client;
      },
      (error: unknown) => {
        this.connecting = undefined;
        throw error;
      },
    );
    return this.connecting;
  }

  /** Runs browser code; throws with the cell's error so commands see what the page said. */
  async runInBrowser(
    code: string,
    options: { session?: string; timeoutMs?: number; browser?: string; adBlock?: boolean } = {},
  ): Promise<unknown> {
    return (await this.runCell(code, options)).value;
  }

  /** The whole cell: its value and what it logged. A failed cell throws with its log attached. */
  async runCell(
    code: string,
    options: { session?: string; timeoutMs?: number; browser?: string; adBlock?: boolean } = {},
  ): Promise<BrowserCell> {
    // A plain-HTTP read closes the crawler's tab when it is done; there is no tab and no reason
    // to reach the daemon for it. Only the crawler's own cleanup code looks like this.
    if (!this.browserUsed && code.startsWith("if (globalThis.__crawlTab)")) return { value: true };
    this.browserUsed = true;
    const client = await this.connect();
    const dispatch = await this.resolveExecutionBrowser(options.browser);
    const adBlock = options.adBlock ?? this.adBlockValue;
    const result = await runCellOn(client, code, {
      ...options,
      ...dispatch,
      ...(adBlock !== undefined ? { adBlock } : {}),
    });
    if (result.error) throw Object.assign(await browserError(result), { output: result.output });
    return result;
  }

  resolveExecutionBrowser(requested?: string): Promise<BrowserDispatch> {
    return this.executionBrowser.resolve({
      selector: this.pinnedBrowser,
      requested,
      remote: Boolean(this.target),
      browsers: async () => (await this.connect()).browsers(),
    });
  }

  /** No embedded model: model-dependent legacy commands are quarantined and refuse clearly. */
  model(): ModelLike | undefined {
    return undefined;
  }

  async blocked(
    action: "read" | "add" | "remove",
    site?: string,
  ): Promise<{ sites: string[]; error?: string }> {
    const client = await this.connect();
    const reply = await client.blocked({ action, ...(site ? { site } : {}) });
    return {
      sites: (reply.sites as string[] | undefined) ?? [],
      ...(reply.error ? { error: String(reply.error) } : {}),
    };
  }

  async waiting(body: {
    action: "list" | "resolve";
    id?: string;
    answer?: "done" | "cancelled";
  }): Promise<Json> {
    return (await this.connect()).attentionQueue(body);
  }

  async film(action: "arm" | "disarm" | "read" | "clear"): Promise<Json> {
    return (await this.connect()).film(action);
  }

  async browsers(rename?: { browser: string; name: string }): Promise<Json> {
    return (await this.connect()).browsers(rename);
  }

  close(): void {
    // A connection still opening when the command ends would keep the process alive.
    if (!this.client)
      void this.connecting?.then(
        (client) => client.close(),
        () => undefined,
      );
    this.client?.close();
    this.client = undefined;
    this.connecting = undefined;
  }
}

async function browserError(result: BrowserCell): Promise<Error> {
  const message = cellErrorMessage(result);
  if (!offline(result)) return new Error(message);
  const { BrowserNotConnected } = await import("@browserkit/tools/site-to-api");
  // The site-to-api class carries the browser-offline exit code; the message says how Graft recovers.
  const error = new BrowserNotConnected(message);
  error.message = message;
  return error;
}

/** The bridge site-to-api and browser-crawl use for their browser calls. */
export function daemonBridge(host: DaemonHost): Bridge {
  return {
    run: (code, options) => host.runInBrowser(code, options ?? {}),
    status: async () => {
      try {
        const reply = await host.browsers();
        const list = Array.isArray(reply.browsers) ? reply.browsers : [];
        return { browsers: list.length };
      } catch {
        return { browsers: 0 };
      }
    },
    close: () => undefined,
  };
}

/** Routes every browser call in this process through Graft, and installs the CLI host. */
export async function installGraftCliHost(host: DaemonHost): Promise<void> {
  const { useBrowser } = await import("@browserkit/tools/site-to-api");
  useBrowser(daemonBridge(host));
  installCliHostOnly(host);
}

/** The CLI host alone, for commands that never reach site-to-api or the crawler. */
export function installCliHostOnly(host: DaemonHost): void {
  configureCliHost({
    runInBrowser: (code, options) => host.runInBrowser(code, options ?? {}),
    browsers: () => host.browsers(),
    model: async () => host.model(),
  });
}

export { journalPath };

export async function readJournal(
  session: string | undefined,
  limit: number,
): Promise<Record<string, unknown>[]> {
  const text = await readFile(journalPath(), "utf8").catch(() => undefined);
  if (text === undefined) return [];
  return text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as Json;
      } catch {
        return undefined;
      }
    })
    .filter((entry): entry is Json => !!entry)
    .filter((entry) => !session || entry.session === session)
    .slice(-limit);
}
