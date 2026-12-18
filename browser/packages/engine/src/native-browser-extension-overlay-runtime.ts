// The chrome.debugger half of the closed-shadow / extension-overlay surface. All protocol work
// is in native-browser-extension-overlay.ts; this file only wires a tab to it: one port over
// chrome.debugger (the tab's root session or an attached extension session), root-viewport
// points through the frame-owner chain, and the engine's background-safe input helpers.

import { send } from "./cdp/send.js";
import { onEngineInstall } from "./native-engine-install.js";
import { rootFramePoint } from "./native-browser-frames.js";
import { overlayBackendIds } from "./native-browser-overlay.js";
import { withBrowserDebugger, withFocusEmulation } from "./native-browser-session.js";
import {
  clickAutofillOverlayChoiceWith,
  clickExtensionOverlayWith,
  detectAutofillOverlayWith,
  discoverOverlayFrames,
  evictAutofillOverlayWith,
  listAutofillOverlayChoicesWith,
  type OverlaySessionHint,
} from "./native-browser-extension-overlay.js";
import type {
  ClickOverlayResult,
  EvictionResult,
  OverlayDetection,
  OverlayFrame,
  OverlayRuntime,
  OverlayTargetSpec,
} from "./native-browser-overlay-shadow.js";

/** Extension sessions Chrome announced per tab, so a scan does not attach the same frame twice. */
const attached = new Map<number, Map<string, OverlaySessionHint>>();

onEngineInstall(() => {
  chrome.debugger.onEvent.addListener((source, method, raw) => {
    if (source.tabId === undefined) return;
    const params = raw as {
      sessionId?: string;
      targetInfo?: { targetId?: string; url?: string };
    };
    if (method === "Target.attachedToTarget" && params.sessionId && params.targetInfo?.targetId) {
      if (!/^chrome-extension:\/\//i.test(params.targetInfo.url ?? "")) return;
      const map = attached.get(source.tabId) ?? new Map<string, OverlaySessionHint>();
      map.set(params.targetInfo.targetId, {
        targetId: params.targetInfo.targetId,
        sessionId: params.sessionId,
        ...(params.targetInfo.url ? { url: params.targetInfo.url } : {}),
      });
      attached.set(source.tabId, map);
      return;
    }
    if (method === "Target.detachedFromTarget" && params.sessionId)
      for (const map of attached.values())
        for (const [targetId, hint] of map)
          if (hint.sessionId === params.sessionId) map.delete(targetId);
  });
  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId !== undefined) attached.delete(source.tabId);
  });
  chrome.tabs?.onRemoved?.addListener((tabId) => attached.delete(tabId));
});

/** Everything the injected port and click need, for one attached tab. */
export function overlayRuntime(tabId: number, debuggee: chrome.debugger.Debuggee): OverlayRuntime {
  return {
    port: {
      send: <T>(sessionId: string | undefined, method: string, params?: object): Promise<T> =>
        send<T>(sessionId ? { ...debuggee, sessionId } : debuggee, method, params, {
          label: "extensionOverlay",
        }),
    },
    rootPoint: async (frameId, _sessionId, point) => {
      const moved = await rootFramePoint(debuggee, frameId, point).catch(() => undefined);
      return moved ?? point;
    },
    click: (point) =>
      withFocusEmulation(tabId, async () => {
        const x = Math.round(point.x);
        const y = Math.round(point.y);
        await send(
          debuggee,
          "Input.dispatchMouseEvent",
          { type: "mouseMoved", x, y },
          { label: "overlayClick" },
        );
        await send(
          debuggee,
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 },
          { label: "overlayClick" },
        );
        await send(
          debuggee,
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 },
          { label: "overlayClick" },
        );
      }),
    escape: async () => {
      for (const type of ["rawKeyDown", "keyUp"] as const)
        await send(
          debuggee,
          "Input.dispatchKeyEvent",
          {
            type,
            key: "Escape",
            code: "Escape",
            windowsVirtualKeyCode: 27,
            nativeVirtualKeyCode: 27,
          },
          { label: "overlayEscape" },
        );
    },
    blur: async () => {
      const document = await send<{ root?: { backendNodeId?: number; children?: unknown[] } }>(
        debuggee,
        "DOM.getDocument",
        { depth: 2 },
        { label: "overlayBlur" },
      );
      const body = bodyBackendId(document?.root);
      if (body !== undefined)
        await send(debuggee, "DOM.focus", { backendNodeId: body }, { label: "overlayBlur" }).catch(
          () => undefined,
        );
      await send(
        debuggee,
        "Runtime.evaluate",
        {
          expression:
            "(() => { const el = document.activeElement; if (el && el.blur) el.blur(); return true; })()",
          returnByValue: true,
        },
        { label: "overlayBlur", ms: 2_000 },
      ).catch(() => undefined);
    },
  };
}

function bodyBackendId(root: unknown): number | undefined {
  const node = root as { children?: { nodeName?: string; backendNodeId?: number }[] } | undefined;
  return node?.children?.find((child) => child.nodeName === "BODY")?.backendNodeId;
}

async function framesFor(
  debuggee: chrome.debugger.Debuggee,
  tabId: number,
): Promise<OverlayFrame[]> {
  const runtime = overlayRuntime(tabId, debuggee);
  const hints = [...(attached.get(tabId)?.values() ?? [])];
  return discoverOverlayFrames(runtime.port, hints);
}

/** browser.clickExtensionOverlay: a real CDP click on a target inside the overlay. */
export async function clickExtensionOverlayInTab(
  tabId: number,
  spec: OverlayTargetSpec,
): Promise<ClickOverlayResult> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const frames = await framesFor(debuggee, tabId);
    const own = await overlayBackendIds(debuggee).catch(() => new Set<number>());
    return clickExtensionOverlayWith(overlayRuntime(tabId, debuggee), frames, spec, own);
  });
}

/** The autofill surface a sign-in is fighting: type, element and frame, all protocol-read. */
export async function detectAutofillOverlayInTab(tabId: number): Promise<OverlayDetection> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const frames = await framesFor(debuggee, tabId);
    const own = await overlayBackendIds(debuggee).catch(() => new Set<number>());
    return (await detectAutofillOverlayWith(overlayRuntime(tabId, debuggee), frames, own))
      .detection;
  });
}

/**
 * Evicts an autofill overlay from a closed shadow root or extension frame so the field under it
 * is usable. Wired into the sign-in flow; also callable on its own.
 */
export async function evictAutofillOverlayInTab(tabId: number): Promise<EvictionResult> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const frames = await framesFor(debuggee, tabId);
    const own = await overlayBackendIds(debuggee).catch(() => new Set<number>());
    return evictAutofillOverlayWith(overlayRuntime(tabId, debuggee), frames, own);
  });
}

/** The visible suggestion labels in the password manager's open menu, read via protocol only. */
export async function autofillChoicesInTab(
  tabId: number,
): Promise<{ present: boolean; provider?: string; choices: string[] }> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const frames = await framesFor(debuggee, tabId);
    const own = await overlayBackendIds(debuggee).catch(() => new Set<number>());
    const listed = await listAutofillOverlayChoicesWith(
      overlayRuntime(tabId, debuggee),
      frames,
      own,
    );
    return {
      present: listed.detection.present,
      ...(listed.detection.provider ? { provider: listed.detection.provider } : {}),
      choices: listed.choices,
    };
  });
}

/** Clicks the named suggestion in the password manager's open menu, never the page underneath. */
export async function clickAutofillChoiceInTab(
  tabId: number,
  choice: string,
): Promise<ClickOverlayResult> {
  return withBrowserDebugger(tabId, async (debuggee) => {
    const frames = await framesFor(debuggee, tabId);
    const own = await overlayBackendIds(debuggee).catch(() => new Set<number>());
    return clickAutofillOverlayChoiceWith(overlayRuntime(tabId, debuggee), frames, choice, own);
  });
}
