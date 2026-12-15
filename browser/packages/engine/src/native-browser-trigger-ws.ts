// The ws half of instant triggers: while the daemon says a ws trigger exists, this tap starts
// the streams recorder on every web tab (existing and new) and hands each received WebSocket
// frame to the extension's trigger forwarder. Off by default and lazy: with no ws trigger there
// is no debugger attach and no Network domain beyond what a tab already runs for its own work.
// Tabs a cell started streaming itself are observed but never stopped by the tap.
import { onEngineInstall } from "./native-engine-install.js";
import {
  onStreamFrame,
  streamsActive,
  streamsCall,
  stopStreams,
  type StreamFrame,
} from "./native-browser-streams.js";

type FrameListener = (tabId: number, frame: StreamFrame) => void;

let active = false;
let subscribed = false;
const startedByTap = new Set<number>();
const listeners = new Set<FrameListener>();

/** Received ws frames while the tap is active (the extension forwards them to the daemon). */
export function onTriggerWsFrame(listener: FrameListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function wsTriggerActive(): boolean {
  return active;
}

function isWebPage(url: string | undefined): boolean {
  return !!url && /^https?:\/\//.test(url);
}

async function ensureStreaming(tabId: number): Promise<void> {
  if (streamsActive(tabId)) return;
  try {
    await streamsCall(tabId, "start", {});
    startedByTap.add(tabId);
  } catch {
    // The tab went away or is not drivable; the next update retries while the tap is active.
  }
}

/** Turns the tap on (start streams everywhere) or off (stop only the taps this tap started). */
export function setWsTriggerActive(on: boolean): void {
  if (on === active) return;
  active = on;
  if (!on) {
    for (const tabId of [...startedByTap]) {
      startedByTap.delete(tabId);
      void stopStreams(tabId).catch(() => undefined);
    }
    return;
  }
  if (!subscribed) {
    subscribed = true;
    onStreamFrame((tabId, frame) => {
      if (!active || frame.kind !== "ws" || frame.direction !== "received") return;
      for (const listener of listeners) listener(tabId, frame);
    });
  }
  void chrome.tabs
    .query({})
    .then((tabs) => {
      for (const tab of tabs)
        if (tab.id !== undefined && isWebPage(tab.url)) void ensureStreaming(tab.id);
    })
    .catch(() => undefined);
}

onEngineInstall(() => {
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    if (active && info.status === "complete" && isWebPage(tab.url)) void ensureStreaming(tabId);
  });
  chrome.tabs.onCreated.addListener((tab) => {
    if (active && tab.id !== undefined && isWebPage(tab.url)) void ensureStreaming(tab.id);
  });
  chrome.tabs.onRemoved.addListener((tabId) => {
    startedByTap.delete(tabId);
  });
});
