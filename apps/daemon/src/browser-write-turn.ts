// Per-target write turns: two chats sharing a tab (or parallel writes in one chat) take turns
// instead of colliding with CLAIM_CONFLICT. A waiter that exceeds its step budget gets "busy".
export class WriteTurnQueue {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(
    key: string,
    timeoutMs: number,
    work: (remainingMs: number) => Promise<T>,
  ): Promise<T | "busy"> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tail = previous.catch(() => undefined).then(() => gate);
    this.tails.set(key, tail);
    const deadline = Date.now() + timeoutMs;
    try {
      const waited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
        timer.unref?.();
        const done = () => {
          clearTimeout(timer);
          resolve(true);
        };
        previous.then(done, done);
      });
      if (!waited) return "busy";
      return await work(Math.max(1, deadline - Date.now()));
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}
