import type { PageProbe, PageSettle } from "./native-browser-navigation.js";
import type { NavigationEpoch } from "./navigation-epoch.js";

export async function settleEpoch(
  nav: NavigationEpoch,
  probe: () => Promise<PageProbe | undefined>,
  network: () => { pending: number; quiet: boolean; active: boolean; navigating: boolean },
  capMs: number,
  since: number,
  minQuietMs: number,
  scrollQuietMs: number,
): Promise<PageSettle> {
  const start = Date.now();
  let limit = capMs,
    pending = 0,
    state: PageProbe | undefined;
  const scrollRecord = () =>
    state?.scrollIdle === undefined
      ? {}
      : {
          scrollIdleMs: Math.round(state.scrollIdle),
          scrollQuiet: state.scrollIdle >= scrollQuietMs,
        };
  while (Date.now() - start < limit) {
    const epoch = nav.nav_epoch;
    if (nav.dialog || network().navigating) {
      state = undefined;
      limit = Math.max(capMs, 3000);
      await nav.wait(
        epoch,
        Math.min(
          limit - (Date.now() - start),
          nav.dialog ? limit : Math.max(1, 3000 - (Date.now() - nav.navigating)),
        ),
      );
      continue;
    }
    try {
      state = await nav.wait(epoch, Math.max(1, limit - (Date.now() - start)), probe());
      if (epoch !== nav.nav_epoch) {
        state = undefined;
        continue;
      }
      const net = network();
      const scrolling = state?.scrollIdle !== undefined && state.scrollIdle < scrollQuietMs;
      if (state?.ready === "loading" || net.navigating || scrolling) limit = Math.max(capMs, 3000);
      pending = net.pending;
      if (isQuiet(state, net, since, minQuietMs, scrollQuietMs))
        return {
          why: "quiet",
          ms: Date.now() - start,
          pending,
          network: net.active,
          ...scrollRecord(),
          probe: state,
        };
    } catch (error) {
      if (!/context|navigat|frame/i.test(String(error)))
        return { why: "error", ms: Date.now() - start, pending };
    }
    // DOM and scroll idle have no CDP completion event. Recheck at their quiet boundary.
    const remaining = limit - (Date.now() - start);
    const delay = Math.max(
      20,
      minQuietMs - (state?.idle ?? 0),
      scrollQuietMs - (state?.scrollIdle ?? scrollQuietMs),
    );
    await nav.wait(epoch, Math.min(remaining, delay));
    if (epoch !== nav.nav_epoch) state = undefined;
  }
  return {
    why: "cap",
    ms: Date.now() - start,
    pending,
    network: network().active,
    ...scrollRecord(),
    ...(state ? { probe: state } : {}),
  };
}
function isQuiet(
  state: PageProbe | undefined,
  net: { pending: number; quiet: boolean; navigating?: boolean },
  since: number,
  minQuietMs: number,
  scrollQuietMs = 150,
): state is PageProbe {
  return (
    !!state &&
    state.ready !== "loading" &&
    !net.navigating &&
    Math.min(state.idle, Date.now() - since) >= minQuietMs &&
    (state.scrollIdle === undefined || state.scrollIdle >= scrollQuietMs) &&
    !net.pending &&
    net.quiet
  );
}
