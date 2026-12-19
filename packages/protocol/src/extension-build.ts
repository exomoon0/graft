// Shared extension/daemon build-stamp comparison. The extension compiles the exact
// build-info.json text it was built with into its worker and reports it on heartbeat; the
// daemon reads the build-info.json beside its installed extension. A known mismatch fails fast
// with one actionable line instead of waiting out a stalled cell.

export const EXTENSION_BUILD_MISMATCH_MESSAGE =
  "Extension build mismatch — reload Graft in chrome://extensions";

/**
 * True when the running extension's reported build differs from the daemon's installed build.
 * `reported` undefined means no heartbeat has reported yet (unknown, not a mismatch); null means
 * the extension answered without a build (legacy build that predates the field).
 */
export function extensionBuildMismatch(
  reported: string | null | undefined,
  installed: string | undefined,
): boolean {
  if (!installed || reported === undefined) return false;
  return reported !== installed;
}

/** The exact user-facing error line for a build mismatch, or undefined when they match. */
export function extensionBuildMismatchMessage(
  reported: string | null | undefined,
  installed: string | undefined,
): string | undefined {
  return extensionBuildMismatch(reported, installed) ? EXTENSION_BUILD_MISMATCH_MESSAGE : undefined;
}
