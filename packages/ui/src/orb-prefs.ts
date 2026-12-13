// Orb settings, kept in the extension's localStorage ("on"/"off") so the settings page and
// orb.html (same origin) read the same values. Use with useAgentFlag. Reduced motion has no key:
// the orb follows the OS `prefers-reduced-motion` setting directly (orb-page.ts sendPrefs).
export const ORB_SOUNDS_KEY = "graftOrbSounds";

export function orbFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "on";
  } catch {
    return false;
  }
}
