import { ENGINE_PROTOCOL_VERSION } from "@browserkit/protocol";
import { cdpFailures } from "./cdp/send.js";
import { siteHealthSnapshot, type SiteHealthCounter } from "./site-health.js";

export interface EngineHealth {
  nonce: string;
  protocolVersion: { major: number; minor: number };
  cdpFailures: { label: string; count: number }[];
  siteHealth: SiteHealthCounter[];
}

/**
 * Answers on a later event-loop turn. A blocked extension never looks healthy: the daemon's
 * budget expires before this timer can run.
 */
export function healthTurn(message: Record<string, unknown>): Promise<EngineHealth> {
  const nonce = typeof message.nonce === "string" ? message.nonce : "";
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve({
        nonce,
        protocolVersion: {
          major: ENGINE_PROTOCOL_VERSION.major,
          minor: ENGINE_PROTOCOL_VERSION.minor,
        },
        cdpFailures: cdpFailures(),
        siteHealth: siteHealthSnapshot(),
      });
    }, 0);
  });
}
