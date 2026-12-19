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

export function handoffViewerCookies(req: {
  headers: { cookie?: string | string[] | undefined };
}): string[] {
  const raw = Array.isArray(req.headers.cookie)
    ? req.headers.cookie.join("; ")
    : (req.headers.cookie ?? "");
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    if (part.slice(0, index).trim() !== HANDOFF_VIEWER_COOKIE) continue;
    const value = part.slice(index + 1).trim();
    if (value && !out.includes(value)) out.push(value);
  }
  return out;
}

export function handoffViewerCookie(req: {
  headers: { cookie?: string | string[] | undefined };
}): string {
  return handoffViewerCookies(req)[0] ?? "";
}

/** Scope each viewer credential to its own hand-off link path, never the whole host. */
export function handoffViewerCookiePath(token: string, publicUrl?: string): string {
  let prefix = "";
  if (publicUrl) {
    try {
      prefix = new URL(publicUrl).pathname.replace(/\/+$/, "");
    } catch {
      prefix = "";
    }
  }
  return `${prefix}/handoff/${token}`;
}

export function handoffViewerSetCookie(
  token: string,
  maxAgeSeconds: number,
  secure: boolean,
  path = "/",
): string {
  const cookiePath = path.startsWith("/") ? path : "/";
  return (
    `${HANDOFF_VIEWER_COOKIE}=${token}; Path=${cookiePath}; HttpOnly; SameSite=Strict; ` +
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
