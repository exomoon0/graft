// Pure browser-code target selection and unavailable-browser error text, split out of
// BrowserControlService so the service stays below the source line limit.
import type { BrowserTargetKey } from "@graft/protocol";

export function pickCodeClient(input: { associated: BrowserTargetKey[]; available: string[] }): {
  clientInstanceId?: string;
  available: string[];
} {
  const preferred = input.associated
    .map((target) => target.clientInstanceId)
    .find((id) => input.available.includes(id));
  return {
    available: input.available,
    ...(preferred
      ? { clientInstanceId: preferred }
      : input.available.length === 1
        ? { clientInstanceId: input.available[0] }
        : {}),
  };
}

export function codeUnavailable(available: string[]): string {
  return JSON.stringify({
    error: available.length ? "AMBIGUOUS_BROWSER" : "BROWSER_OFFLINE",
    detail: available.length
      ? "Several browsers are connected: pick one (graft tool/repl --browser <name>, names from graft browsers), or attach a tab from the intended browser first."
      : "Chrome is not connected to Graft. Open Chrome with the Graft extension loaded (graft setup installs it), or reload Graft in chrome://extensions, then try again.",
  });
}

/** Wait briefly for a reconnecting browser; with none, fail in seconds not a minute. */
export async function waitForCodeClient(
  pick: () => { clientInstanceId?: string; available: string[] },
  signal: AbortSignal | undefined,
  deadline: number,
): Promise<{ clientInstanceId?: string; available: string[] }> {
  let picked = pick();
  while (
    !picked.clientInstanceId &&
    !picked.available.length &&
    !signal?.aborted &&
    Date.now() < deadline
  ) {
    await new Promise((done) => setTimeout(done, 250));
    picked = pick();
  }
  return picked;
}
