/** Optional Boost scripting permission is independent of browser attachment. */
export function browserAccess(
  report?: { extension?: unknown; engine?: unknown; siteAccess?: unknown },
  connected = false,
): "attached" | "grant_required" | "available" | "endpoint_required" {
  if (report?.siteAccess === false) return "grant_required";
  if (report?.engine === true) return "attached";
  if (report?.extension === true || connected) return "available";
  return "endpoint_required";
}
