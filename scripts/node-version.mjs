// The one Node.js minimum for every way Graft is installed. Root and browser package.json
// `engines` fields, install.sh, install.ps1, scripts/setup.mjs and the staged npm package
// manifest all derive their "too old" decision from this value, so a user on Node 22.5 gets
// the same answer everywhere instead of a late build failure after the clone installer said
// yes. The value is the workspace engines floor (>=22.19.0), pinned by CI, not merely major 22.
export const MIN_NODE_VERSION = Object.freeze({ major: 22, minor: 19, patch: 0 });

/** `v22.19.0` (or `22.19`, `v24.1.2-nightly...`) to parts, or undefined when not a version. */
export function parseNodeVersion(text) {
  const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text ?? "").trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
  };
}

/** True when `text` (a version string or parsed parts) is at or above the minimum. */
export function meetsMinimumNodeVersion(text, minimum = MIN_NODE_VERSION) {
  const parsed = typeof text === "string" ? parseNodeVersion(text) : text;
  if (!parsed) return false;
  for (const part of ["major", "minor", "patch"]) {
    if (parsed[part] > minimum[part]) return true;
    if (parsed[part] < minimum[part]) return false;
  }
  return true;
}

/** `22.19.0` for a parts object (the minimum by default). */
export function nodeVersionLabel(version = MIN_NODE_VERSION) {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** The one-line explanation every installer and setup prints for an old Node. */
export function nodeTooOldMessage(found, minimum = MIN_NODE_VERSION) {
  return (
    `Graft needs Node.js ${nodeVersionLabel(minimum)} or newer (found ${found}). ` +
    `Install Node.js ${nodeVersionLabel(minimum)} or newer, then run this again.`
  );
}
