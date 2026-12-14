import type { DaemonHost } from "./host.js";
import { readCell } from "./read-cmd.js";

// The first-run proof at the end of `graft setup`: one real read of a tiny page in a hidden
// background tab (browser.read opens it and closes it itself, so nothing is left open and no
// window comes forward), timed honestly. It is a check, not a gate: every failure -- including
// "no browser connected yet" -- is a warning line and never fails setup. --no-smoke skips it.

export const SMOKE_URL = "https://example.com/";
const SMOKE_TIMEOUT_MS = 5_000;
const CONNECT_WAIT_MS = 1_500;

export interface SmokeDeps {
  run: (code: string, options: { session: string; timeoutMs: number }) => Promise<unknown>;
  /** Whether a browser is paired; the smoke says so plainly instead of faking an ok. */
  connected: () => Promise<boolean>;
  say: (line: string) => void;
  now?: () => number;
}

export interface SmokeResult {
  ok: boolean;
  skipped: boolean;
  ms: number;
}

/** Copy-paste MCP registration for the common clients, printed at the end of setup. */
export function mcpRegistrationLines(): string[] {
  return [
    "Add Graft to another agent (copy-paste):",
    "  Claude Code: claude mcp add graft -- graft mcp",
    "  Codex:       codex mcp add graft -- graft mcp",
    "  Gemini CLI:  gemini mcp add graft graft mcp",
    '  Cursor / VS Code / Claude Desktop (mcpServers): "graft": { "command": "graft", "args": ["mcp"] }',
  ];
}

function readableText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const result = value as { markdown?: unknown; text?: unknown };
  const markdown = typeof result.markdown === "string" ? result.markdown : "";
  const text = typeof result.text === "string" ? result.text : "";
  return (markdown || text).trim();
}

/**
 * One background-tab read of example.com, timed. Success needs readable text back; an empty page,
 * a thrown cell and no connected browser each get their own honest warning, never a fake ok.
 */
export async function runFirstRunSmoke(deps: SmokeDeps): Promise<SmokeResult> {
  const now = deps.now ?? Date.now;
  if (!(await deps.connected().catch(() => false))) {
    deps.say(
      "First-run check skipped: no browser is connected yet, so there was nothing to read. " +
        "Load Graft at chrome://extensions, then try `graft read https://example.com`.",
    );
    return { ok: false, skipped: true, ms: 0 };
  }
  const started = now();
  try {
    const value = await deps.run(
      readCell({
        url: SMOKE_URL,
        json: false,
        static: false,
        max: 2_000,
        timeoutMs: SMOKE_TIMEOUT_MS,
        quiet: true,
        help: false,
      }),
      { session: "cli-setup-smoke", timeoutMs: SMOKE_TIMEOUT_MS + 3_000 },
    );
    const ms = now() - started;
    if (!readableText(value)) {
      deps.say(
        `First-run check warning: the background read of example.com returned no readable text (${seconds(ms)}). Setup still finished; try \`graft read https://example.com\` yourself.`,
      );
      return { ok: false, skipped: false, ms };
    }
    deps.say(
      `First-run check: read example.com in your Chrome in ${seconds(ms)} (background tab, closed when done).`,
    );
    return { ok: true, skipped: false, ms };
  } catch (error) {
    const ms = now() - started;
    const detail = error instanceof Error ? error.message : String(error);
    deps.say(
      `First-run check warning: could not read example.com (${detail}; ${seconds(ms)}). Setup still finished.`,
    );
    return { ok: false, skipped: false, ms };
  }
}

function seconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

async function browserConnected(host: DaemonHost): Promise<boolean> {
  const { waitForBrowser } = await import("./browser-wait.js");
  const browsers = await waitForBrowser(async () => {
    try {
      const reply = await host.browsers();
      return Array.isArray(reply.browsers) ? reply.browsers : [];
    } catch {
      return [];
    }
  }, CONNECT_WAIT_MS);
  return browsers.length > 0;
}

/** The live smoke against the user's Chrome; never throws, whatever the browser path does. */
export async function firstRunSmoke(
  host: DaemonHost,
  say: (line: string) => void,
): Promise<SmokeResult> {
  return runFirstRunSmoke({
    run: (code, options) => host.runInBrowser(code, options),
    connected: () => browserConnected(host),
    say,
  });
}
