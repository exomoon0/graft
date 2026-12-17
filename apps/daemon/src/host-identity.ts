// Generic host identity for cross-device live tab references. Uses GRAFT_HOST_NAME when set,
// otherwise the machine hostname; never a personal domain or fixed path. Requests bound to a
// different host name fail closed instead of driving a tab on another machine.
import { hostname } from "node:os";
import { scrubSecretText } from "@graft/protocol";

export function hostIdentity(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.GRAFT_HOST_NAME ?? "").trim() || hostname();
  const clean = scrubSecretText(raw)
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .slice(0, 120);
  return clean || "graft-host";
}
