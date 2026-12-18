// The bridge's loopback CDP fallback for its own Chrome profile. The browser endpoint is either
// an explicitly configured loopback BROWSERKIT_BROWSER_WS_URL or the DevToolsActivePort of the
// bridge's own profile when that Chrome was launched with a debugging port. A configured
// endpoint that is not loopback refuses the fallback outright (it never dials out), and a stock
// Chrome with no debugging port reports unavailable so the engine hands the step to the user.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createLoopbackCdpHandler,
  loopbackHostname,
  type LoopbackCdpHandler,
} from "@browserkit/cdp";
import { dataDirectory } from "./paths.js";

function portOfUrl(raw: string): number | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== "ws:") return undefined;
    if (!loopbackHostname(url.hostname)) return undefined;
    const port = Number(url.port);
    return Number.isSafeInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
  } catch {
    return undefined;
  }
}

/** The bridge Chrome's loopback debugging port, or undefined when it has none. */
export async function bridgeLoopbackPort(): Promise<number | undefined> {
  const fromEnv = process.env.BROWSERKIT_BROWSER_WS_URL?.trim();
  if (fromEnv) return portOfUrl(fromEnv);
  try {
    const active = await readFile(join(dataDirectory(), "profile", "DevToolsActivePort"), "utf8");
    const port = Number(active.split("\n")[0]);
    return Number.isSafeInteger(port) && port > 0 && port <= 65_535 ? port : undefined;
  } catch {
    return undefined;
  }
}

export function createBridgeLoopbackHandler(): LoopbackCdpHandler {
  return createLoopbackCdpHandler({ resolvePort: bridgeLoopbackPort });
}
