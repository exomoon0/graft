// Viewer-cookie helpers for the hand-off relay. The URL token spends once; the cookie is the
// reconnect credential for page refresh, prefetch and a short WebSocket blip. Values are random
// per session and never logged.

export const HANDOFF_VIEWER_COOKIE = "graft_handoff_viewer";

export function parseCookieHeader(header: string | string[] | undefined): Record<string, string> {
  const raw = Array.isArray(header) ? header.join("; ") : (header ?? "");
  const out: Record<string, string> = {};
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name && !(name in out)) out[name] = value;
  }
  return out;
}

export function handoffViewerCookie(req: {
  headers: { cookie?: string | string[] | undefined };
}): string {
  return parseCookieHeader(req.headers.cookie)[HANDOFF_VIEWER_COOKIE] ?? "";
}

export function handoffViewerSetCookie(
  token: string,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  return (
    `${HANDOFF_VIEWER_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; ` +
    `Max-Age=${Math.max(0, Math.ceil(maxAgeSeconds))}${secure ? "; Secure" : ""}`
  );
}

export function safeEqualCookie(left: string, right: string): boolean {
  if (!left || !right) return false;
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1)
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  return diff === 0;
}
