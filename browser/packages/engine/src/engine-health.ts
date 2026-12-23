import { settleWithin } from "./settle-within.js";
import { ENGINE_PROTOCOL_VERSION } from "@browserkit/protocol";
import { cdpFailures } from "./cdp/send.js";
import { siteHealthSnapshot, type SiteHealthCounter } from "./site-health.js";
import { adBlockTelemetrySnapshot, type AdBlockTelemetry } from "./native-browser-adblock.js";

export interface EngineHealth {
  nonce: string;
  userScripts?: boolean;
  siteAccess?: boolean;
  protocolVersion: { major: number; minor: number };
  cdpFailures: { label: string; count: number }[];
  siteHealth: SiteHealthCounter[];
  adBlock: AdBlockTelemetry;
}

/**
 * Answers on a later event-loop turn. A blocked extension never looks healthy: the daemon's
 * budget expires before this timer can run.
 */
export function healthTurn(message: Record<string, unknown>): Promise<EngineHealth> {
  const nonce = typeof message.nonce === "string" ? message.nonce : "";
  const access = settleWithin(accessSnapshot(), 200);
  return new Promise((resolve) => {
    setTimeout(async () => {
      const snapshot = await access;
      resolve({
        ...(snapshot === "pending" ? {} : snapshot),
        nonce,
        protocolVersion: {
          major: ENGINE_PROTOCOL_VERSION.major,
          minor: ENGINE_PROTOCOL_VERSION.minor,
        },
        cdpFailures: cdpFailures(),
        siteHealth: siteHealthSnapshot(),
        adBlock: adBlockTelemetrySnapshot(),
      });
    }, 0);
  });
}

async function accessSnapshot() {
  if (typeof chrome === "undefined") return {};
  const siteAccess = await chrome.permissions
    ?.contains({ origins: ["http://*/*", "https://*/*"] })
    .catch(() => undefined);
  let userScripts = false;
  try {
    await chrome.userScripts.getScripts();
    userScripts = true;
  } catch {
    // Chrome can expose the namespace but reject calls until Allow User Scripts is enabled.
  }
  return { userScripts, ...(siteAccess === undefined ? {} : { siteAccess }) };
}
