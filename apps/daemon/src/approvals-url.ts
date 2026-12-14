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
