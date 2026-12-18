// HTML pages for the local OAuth consent screen and OAuth errors. Every dynamic value is escaped;
// the page sets a strict CSP and refuses framing. No tokens or secrets appear in the page.

export interface ConsentPageInput {
  requestId: string;
  csrf: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  resource: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const PAGE_HEADERS: Record<string, string> = {
  "cache-control": "no-store",
  pragma: "no-cache",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  // Same-origin, not no-referrer: real Chrome submits a no-referrer page's form with `Origin: null`.
  "referrer-policy": "same-origin",
};

const PAGE_STYLE =
  "body{font-family:system-ui,-apple-system,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem;line-height:1.5}" +
  "code{overflow-wrap:anywhere}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}" +
  ".actions{margin-top:1.5rem}";

// The consent form posts to this server and is answered with a 302 to the client's registered
// redirect_uri. Chrome enforces form-action on that redirect too, so the CSP must name the
// validated redirect origin next to 'self' or the approval click is silently blocked.
export function consentFormAction(redirectUri: string): string {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return "'self'";
  }
  if (url.protocol === "http:" || url.protocol === "https:") return `'self' ${url.origin}`;
  return `'self' ${url.protocol}`;
}

export function htmlHeaders(
  cors: Record<string, string> = {},
  formAction?: string,
): Record<string, string> {
  const directive = formAction ? ` form-action ${formAction};` : "";
  return {
    ...PAGE_HEADERS,
    "content-security-policy":
      `default-src 'none'; style-src 'unsafe-inline';${directive} frame-ancestors 'none'; base-uri 'none'`,
    ...cors,
  };
}

export function renderConsentPage(input: ConsentPageInput): string {
  const name = escapeHtml(input.clientName);
  const redirect = escapeHtml(input.redirectUri);
  const scope = escapeHtml(input.scope);
  const resource = escapeHtml(input.resource);
  const requestId = escapeHtml(input.requestId);
  const csrf = escapeHtml(input.csrf);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${name} — Graft MCP</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<h1>Authorize ${name}</h1>
<p><strong>${name}</strong> wants to connect to your local Graft MCP server.</p>
<p>It will be able to call the tools this server exposes. On the default surface that includes
<code>browser_code</code>, which runs JavaScript in your signed-in Chrome tabs. Only approve if
you started this connection and trust the client.</p>
<p>Scope: <code>${scope}</code><br>Resource: <code>${resource}</code><br>
Redirect: <code>${redirect}</code></p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="request_id" value="${requestId}">
<input type="hidden" name="csrf" value="${csrf}">
<div class="actions">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Deny</button>
</div>
</form>
</body>
</html>
`;
}

export function renderErrorPage(title: string, detail: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Graft MCP</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(detail)}</p>
</body>
</html>
`;
}
