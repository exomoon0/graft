// Daemon hand-off services wiring: public URL, shared Tailscale/P2P default bind, unified auth
// hand-off service with paired sources, live views and tab hand-off host handler.
import type { BrowserControlService } from "./browser-control-service.js";
import type { CoreRouteExtras } from "./core-support.js";
import { useLiveViews, useTabHandoffs } from "./host-requests.js";
import { liveViewCall } from "./live-view-route.js";
import type { PairingService } from "./pairing-service.js";
import { tabHandoffCall } from "./tab-handoff.js";
import { defaultTailnetBind } from "./tailnet-bind.js";
import { UnifiedHandoffService } from "./unified-handoff.js";
import { isTailnetAddress } from "./remote-bind.js";

export function installHandoffServices(
  browser: BrowserControlService,
  directory: string,
  hostName: string,
  extras: CoreRouteExtras,
  remoteHost: string | undefined,
  pairedSources: PairingService,
): string | undefined {
  browser
    .tabHandoffs()
    .setPublicUrl(process.env.GRAFT_HANDOFF_PUBLIC_URL ?? process.env.GRAFT_PUBLIC_URL);
  const tailnetBind =
    remoteHost && isTailnetAddress(remoteHost) ? remoteHost : defaultTailnetBind(process.env);
  browser.tabHandoffs().setDefaultBind(tailnetBind);
  const unifiedHandoff = new UnifiedHandoffService({
    browser,
    directory,
    hostName,
    env: process.env,
    pairedSources,
  });
  browser.tabHandoffs().setUnifiedHandler(unifiedHandoff);
  extras.unifiedHandoff = unifiedHandoff;
  useLiveViews(liveViewCall);
  useTabHandoffs((request) => tabHandoffCall(request, browser.tabHandoffs()));
  return tailnetBind;
}
