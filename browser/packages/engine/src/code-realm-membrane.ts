// The host-object membrane for browser_code realms (Tier 1 #6): a cell must never reach
// a host object — walking from `process`-adjacent constructors, mutating a shared host
// prototype, or finding Node's modules (`process`, `fs`, `child_process`, `net`, `vm`)
// on the realm global. `fetch` is deliberately NOT denied here: the realm installs its
// own `fetch` shim (code-api-helpers) that routes through the host `browser.fetch`
// effect, so no raw host fetch ever enters the realm; the raw host `fetch` is denied
// by never being placed in the sandbox and by the post-install audit below.

/** Global names that must never be reachable inside a realm (raw host forms). */
export const HOST_DENYLIST = [
  "process",
  "require",
  "module",
  "exports",
  "Buffer",
  "__dirname",
  "__filename",
  "global",
  "child_process",
  "fs",
  "net",
  "vm",
] as const;

/** Denylist names present (and not undefined) on a scope object: membrane leaks. */
export function findHostLeaks(scope: Record<string, unknown>): string[] {
  return HOST_DENYLIST.filter((name) => scope[name] !== undefined);
}

/** Throws when a realm scope was handed a host object by name. */
export function assertRealmMembrane(scope: Record<string, unknown>): void {
  const leaks = findHostLeaks(scope);
  if (leaks.length)
    throw new Error(
      `UNSUPPORTED: host objects leaked into the browser_code realm: ${leaks.join(", ")}`,
    );
}

/**
 * Freezes one host object and (for constructors) its prototype, best-effort: a cell
 * writing `URL.prototype.x = 1` must not mutate the host process's shared intrinsics.
 * Accessors keep working — freeze only stops new/changed properties.
 */
export function freezeHostSurface(value: unknown): void {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return;
  const target = value as Record<string, unknown>;
  try {
    Object.freeze(target);
  } catch {
    // A non-extensible host object is already sealed enough.
  }
  const proto = (target as { prototype?: unknown }).prototype;
  if (proto !== null && typeof proto === "object") {
    try {
      Object.freeze(proto);
    } catch {
      // Same best-effort rule as above.
    }
  }
}
