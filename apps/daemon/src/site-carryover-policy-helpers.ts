// Small pure exclusion helpers shared by the daemon policy reader and scope builder.
import { isCarryoverProtectedHost } from "@graft/protocol";
import { CarryoverError } from "./carryover-errors.js";

function hostFromUrl(value: string): string | undefined {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    return url.hostname;
  } catch {
    return undefined;
  }
}

function hostFromBare(value: string): string {
  return value.split("/")[0]?.split(":")[0] ?? value;
}

function validHost(host: string): string | undefined {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 253 || /\s/.test(normalized) || normalized.includes(".."))
    return undefined;
  return normalized;
}

/** Normalizes one exclusion hostname; returns undefined instead of throwing for policy parsing. */
export function normalizeExclusionSiteSafe(raw: string): string | undefined {
  const value = String(raw ?? "")
    .trim()
    .replace(/^\*\./, "");
  if (!value) return undefined;
  const fromUrl = hostFromUrl(value);
  if (fromUrl === undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return undefined;
  return validHost(fromUrl ?? hostFromBare(value));
}

export function isSiteExcluded(host: string, excludedSites: readonly string[]): boolean {
  const target = host.trim().toLowerCase().replace(/\.$/, "");
  if (isCarryoverProtectedHost(target)) return true;
  for (const raw of excludedSites) {
    const excluded = normalizeExclusionSiteSafe(raw);
    if (!excluded) continue;
    if (target === excluded || target.endsWith(`.${excluded}`)) return true;
  }
  return false;
}

export function requireExclusionSite(raw: string): string {
  const normalized = normalizeExclusionSiteSafe(raw);
  if (!normalized) throw new CarryoverError("SITE_EXCLUDED", "exclusion is not a valid hostname");
  return normalized;
}
