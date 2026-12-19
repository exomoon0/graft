// An external tool's authenticated chat association, not a browser-provided principal.
const owners = new Map<string, string>();
const LIMIT = 4096;

export function rememberWatcherSession(chatId: string, principal: string): void {
  owners.delete(chatId);
  owners.set(chatId, principal);
  while (owners.size > LIMIT) {
    const oldest = owners.keys().next().value;
    if (oldest === undefined) break;
    owners.delete(oldest);
  }
}

export function watcherSessionOwner(chatId: string): string | undefined {
  return owners.get(chatId);
}
