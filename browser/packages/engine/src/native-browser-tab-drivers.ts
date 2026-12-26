// Which chats currently drive or share a tab. A borrowed/shared tab keeps the opener's session
// claim while its drivers decide when detaching is safe.
export class TabDrivers {
  private readonly chats = new Map<number, Set<string>>();

  add(tabId: number, chatId: string): void {
    let list = this.chats.get(tabId);
    if (!list) this.chats.set(tabId, (list = new Set()));
    list.add(chatId);
  }

  has(tabId: number, chatId: string): boolean {
    return this.chats.get(tabId)?.has(chatId) ?? false;
  }

  delete(tabId: number): void {
    this.chats.delete(tabId);
  }

  removeChat(chatId: string): void {
    for (const [tabId, list] of this.chats) {
      list.delete(chatId);
      if (!list.size) this.chats.delete(tabId);
    }
  }

  clear(): void {
    this.chats.clear();
  }

  remaining(tabId: number): string[] {
    return [...(this.chats.get(tabId) ?? [])];
  }

  hasActive(tabId: number, runs: Map<string, number>): boolean {
    for (const chatId of this.chats.get(tabId) ?? []) if (runs.has(chatId)) return true;
    return false;
  }
}
