// Server-side profile authorization for the opt-in remote Core listener. When the operator
// configures authorized profiles, every execution path must name one of them (or be the single
// authorized profile) and any mismatch fails closed with REMOTE_PROFILE_DENIED / REQUIRED.
export function profileMatchesAllowed(allowed: readonly string[], requested: string): boolean {
  return allowed.some((entry) => entry === requested || requested.startsWith(entry));
}

export function profileAuthorizationError(
  allowed: readonly string[] | undefined,
  requested: string | undefined,
): string | undefined {
  if (!allowed?.length) return undefined;
  if (!requested)
    return (
      `REMOTE_PROFILE_REQUIRED: this host authorizes only specific profiles (${allowed.join(", ")}); ` +
      "name one explicitly."
    );
  if (!profileMatchesAllowed(allowed, requested))
    return (
      `REMOTE_PROFILE_DENIED: profile "${requested}" is not authorized on this host ` +
      `(authorized: ${allowed.join(", ")}).`
    );
  return undefined;
}
