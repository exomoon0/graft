// Managed profile naming and deterministic debugging-port range.

export const PORT_BASE = 21_000;
export const PORT_SPAN = 6_000;

/** A profile name is one safe directory segment: letters, digits, dash, underscore. */
export function validateProfileName(name: string | undefined): string {
  const checked = String(name ?? "")
    .trim()
    .toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(checked))
    throw new Error(
      "Usage: graft browsers <create|launch|stop> <name> (a-z, 0-9, - and _, up to 32 characters).",
    );
  return checked;
}

/** The deterministic first-choice debugging port for a name; launch probes forward from it. */
export function preferredPort(name: string): number {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return PORT_BASE + (hash % PORT_SPAN);
}
