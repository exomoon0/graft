// Per top-level target. An epoch identifies a stable interval, not a count of URLs.
export class NavigationEpoch {
  nav_epoch = 0;
  navigating = 0;
  dialog = false;
  private frame: string | undefined;
  private readonly waiting = new Set<() => void>();

  change(loading?: boolean): void {
    if (loading !== undefined) this.navigating = loading ? Date.now() : 0;
    this.nav_epoch++;
    for (const wake of this.waiting) wake();
  }

  event(method: string, raw: unknown, mainFrame?: string, context?: number): void {
    const data = (raw ?? {}) as {
      frameId?: string;
      frame?: { id?: string; parentId?: string };
      executionContextId?: number;
    };
    const frame = this.frame ?? mainFrame;
    if (frame && data.frameId && data.frameId !== frame) return;
    switch (method) {
      case "Page.frameRequestedNavigation":
      case "Page.frameStartedLoading":
        return this.change(true);
      case "Page.frameNavigated":
        if (data.frame?.parentId) return;
        this.frame = data.frame?.id;
        return this.change(true);
      case "Page.frameStoppedLoading":
      case "Page.loadEventFired":
        return this.change(false);
      case "Runtime.executionContextDestroyed":
        if (context !== undefined && data.executionContextId !== context) return;
        return this.change();
      case "Target.detachedFromTarget":
        // A child target disappeared. Invalidate a pending observation, not the main load.
        return this.change();
      case "Page.javascriptDialogOpening":
      case "Page.javascriptDialogClosed":
        this.dialog = method === "Page.javascriptDialogOpening";
        return this.change();
    }
  }

  // The event, deadline and optional in-flight probe share one disposable waiter.
  wait<T = void>(epoch: number, ms: number, work?: Promise<T>): Promise<T | undefined> {
    if (epoch !== this.nav_epoch || ms <= 0) {
      void work?.catch(() => undefined);
      return Promise.resolve(undefined);
    }
    return new Promise((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        this.waiting.delete(wake);
      };
      const wake = () => {
        clear();
        resolve(undefined);
      };
      const timer = setTimeout(wake, ms);
      this.waiting.add(wake);
      work?.then(
        (value) => {
          clear();
          resolve(value);
        },
        (error) => {
          clear();
          reject(error);
        },
      );
    });
  }
}
