// The approvals inbox URL (with its per-daemon token fragment), registered by the core
// transport when the inbox starts so the extension's toolbar popup can ask the daemon for it
// over the executor socket and open it. The token never leaves the loopback link.

let current: string | undefined;

export function registerApprovalsUrl(url: string | undefined): void {
  current = url;
}

export function approvalsUrl(): string | undefined {
  return current;
}

/** Exact clickable /approvals link (with its token fragment) for human-approval errors. */
export function carryoverApprovalRequiredMessage(
  detail = "human approval is required in /approvals for this exact carryover scope",
): string {
  const url = approvalsUrl();
  return url
    ? `${detail}; open ${url}, approve the carryover request, then retry`
    : `${detail}; open /approvals, approve the carryover request, then retry`;
}
