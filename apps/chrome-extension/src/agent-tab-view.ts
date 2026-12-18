// The Agent tabs settings live in page localStorage (where the settings UI keeps its choices);
// the worker cannot read that, so extension pages mirror them into chrome.storage.local.
// On/off agent settings, off by default. Screen recorders (Graft Recorder) rely on them; keep them.
export const AGENT_IN_FRONT_KEY = "graftAgentInFront";
export const HIDE_AGENT_CURSOR_KEY = "graftHideAgentCursor";
// Record every tab a chat drives, for screen recorders (Graft Recorder) that build takes; keep it.
export const RECORD_AGENT_TABS_KEY = "graftRecordAgentTabs";
/** Same key the engine reads. Off until Settings or `graft settings` stores true. */
export const HUMAN_LIKE_INPUT_KEY = "graftHumanLikeInput";
/** Web notifications into Graft's event log (`graft events`, `on: notification` routines). */
export const NOTIFICATION_EVENTS_KEY = "graftNotificationEvents";
/** Background mode (Settings default-on): normal runs never steal focus. Same key the engine reads. */
export const BACKGROUND_MODE_KEY = "graftBackgroundMode";
/** Edge glow while an agent drives a tab (default-on). Same key the engine reads. */
export const AGENT_GLOW_KEY = "graftAgentGlow";
/** Password-manager autofill opt-in. Same key the engine reads; off until Settings turns it on. */
export const PASSWORD_MANAGER_AUTOFILL_KEY = "graft-allow-password-manager-autofill";
const FLAGS = [
  NOTIFICATION_EVENTS_KEY,
  AGENT_IN_FRONT_KEY,
  HIDE_AGENT_CURSOR_KEY,
  RECORD_AGENT_TABS_KEY,
  HUMAN_LIKE_INPUT_KEY,
  BACKGROUND_MODE_KEY,
  AGENT_GLOW_KEY,
  PASSWORD_MANAGER_AUTOFILL_KEY,
];
/** Flags whose untouched default is on, so mirroring a fresh page must not store them off. */
const DEFAULT_ON_FLAGS = new Set([BACKGROUND_MODE_KEY, AGENT_GLOW_KEY]);

// The Blocked sites setting: a JSON list in page localStorage, read by the browser engine from
// chrome.storage.local under "blocked-sites".
const BLOCKED_SITES_KEY = "graftBlockedSites";
const ENGINE_BLOCKED_SITES_KEY = "blocked-sites";

function mirrorBlockedSites(): void {
  const push = () => {
    let sites: unknown = [];
    try {
      sites = JSON.parse(localStorage.getItem(BLOCKED_SITES_KEY) ?? "[]");
    } catch {
      /* Storage may be unavailable. */
    }
    if (Array.isArray(sites))
      void chrome.storage.local
        .set({ [ENGINE_BLOCKED_SITES_KEY]: sites.map(String) })
        .catch(() => undefined);
  };
  void chrome.storage.local.get(ENGINE_BLOCKED_SITES_KEY).then((stored) => {
    const value = stored[ENGINE_BLOCKED_SITES_KEY];
    try {
      // One list after the move to browserkit's site-rules.json: keep what either side had.
      const local = JSON.parse(localStorage.getItem(BLOCKED_SITES_KEY) ?? "[]") as unknown;
      const merged = [
        ...new Set([
          ...(Array.isArray(value) ? value.map(String) : []),
          ...(Array.isArray(local) ? local.map(String) : []),
        ]),
      ].sort();
      localStorage.setItem(BLOCKED_SITES_KEY, JSON.stringify(merged));
      window.dispatchEvent(new Event(BLOCKED_SITES_KEY));
    } catch {
      /* Storage may be unavailable. */
    }
    push();
  }, push);
  window.addEventListener("storage", (event) => {
    if (event.key === BLOCKED_SITES_KEY) push();
  });
  window.addEventListener(BLOCKED_SITES_KEY, push);
  // `graft block|unblock` changes the list in chrome.storage from the worker: show it in settings.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || changes[ENGINE_BLOCKED_SITES_KEY] === undefined) return;
    const value = changes[ENGINE_BLOCKED_SITES_KEY].newValue;
    if (!Array.isArray(value)) return;
    const text = JSON.stringify(value.map(String));
    try {
      if (localStorage.getItem(BLOCKED_SITES_KEY) === text) return;
      localStorage.setItem(BLOCKED_SITES_KEY, text);
      window.dispatchEvent(new Event(BLOCKED_SITES_KEY));
    } catch {
      /* Storage may be unavailable. */
    }
  });
}

export function mirrorAgentTabView(): void {
  mirrorBlockedSites();
  const push = () => {
    const flags: Record<string, boolean> = {};
    for (const key of FLAGS) {
      try {
        const stored = localStorage.getItem(key);
        flags[key] = stored === null ? DEFAULT_ON_FLAGS.has(key) : stored === "on";
      } catch {
        flags[key] = DEFAULT_ON_FLAGS.has(key);
      }
    }
    void chrome.storage.local.set(flags).catch(() => undefined);
  };
  // Settings changed outside this page (`graft settings` from the CLI) win over the page's copy.
  void adoptStored().then(push, push);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local") adopt(changes);
  });
  window.addEventListener("storage", push);
  for (const key of FLAGS) window.addEventListener(key, push);
}

async function adoptStored(): Promise<void> {
  const stored = await chrome.storage.local.get(FLAGS);
  adopt(Object.fromEntries(Object.entries(stored).map(([key, newValue]) => [key, { newValue }])));
}

function adopt(changes: Record<string, { newValue?: unknown }>): void {
  // Store every changed value before announcing any: each announcement pushes the page's whole
  // copy back, which would undo a change not stored yet.
  const changed: string[] = [];
  for (const key of FLAGS) {
    const value = changes[key]?.newValue;
    if (value === undefined) continue;
    const text = typeof value === "boolean" ? (value ? "on" : "off") : String(value);
    try {
      if (localStorage.getItem(key) === text) continue;
      localStorage.setItem(key, text);
      changed.push(key);
    } catch {
      /* Storage may be unavailable. */
    }
  }
  for (const key of changed) window.dispatchEvent(new Event(key));
}

export async function readAgentFlag(key: string): Promise<boolean> {
  const stored = await chrome.storage.local.get(key);
  return stored[key] === true;
}

/** Reads a boolean flag whose untouched default is `fallback` (default-on settings). */
export async function readAgentFlagOr(key: string, fallback: boolean): Promise<boolean> {
  const stored = await chrome.storage.local.get(key).catch(() => ({}));
  const value = (stored as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : fallback;
}
