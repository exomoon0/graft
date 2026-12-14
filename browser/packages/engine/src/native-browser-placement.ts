// Where a new tab goes when the caller did not say (its space, a sized window, or beside
// another tab): the tabMode setting decides — inactive in the user's existing window, in the
// agent tab group ("shared-group" by default, or one group per chat), or in the session's own
// unfocused window ("separate-window"). A tab the user already has open is always worked in
// place. Placement here never activates a tab or focuses a window: a new tab in the user's
// window opens inactive, and a session window opens unfocused behind the user's window.
import { registerSetting } from "./native-browser-settings.js";
import {
  TAB_MODES,
  isTabMode,
  storedTabMode,
  tabMode,
  tabModeSpace,
  writeTabMode,
} from "./native-browser-tab-mode.js";

export { TAB_PLACEMENT_KEY } from "./native-browser-tab-mode.js";
export type { TabMode } from "./native-browser-tab-mode.js";
export { TAB_MODES, tabMode, writeTabMode } from "./native-browser-tab-mode.js";

export type TabPlacement = "background-window" | "current-window-group";
export const TAB_PLACEMENTS: readonly TabPlacement[] = [
  "background-window",
  "current-window-group",
];

/** The older placement words, derived from the mode in force so the two never disagree. */
export async function tabPlacement(): Promise<TabPlacement> {
  return (await tabMode()) === "separate-window" ? "background-window" : "current-window-group";
}

/**
 * The space a new tab opens in: an explicit space wins, then a stored tabMode choice. With
 * nothing stored, a background tab takes this window's agent group (the historical
 * tabPlacement default, shared-group's space) and any other tab takes the host's fallback —
 * Graft's host leaves that at "tabs", so its untouched default is the existing window and the
 * shared group; a host that configured its own default space keeps it until the user stores
 * a mode.
 */
export async function placementSpace(
  step: { space?: "window" | "tabs" | undefined; background?: boolean | undefined },
  fallback: () => "window" | "tabs",
): Promise<"window" | "tabs"> {
  if (step.space) return step.space;
  const stored = await storedTabMode().catch(() => undefined);
  if (stored !== undefined) return tabModeSpace(stored);
  return step.background ? "tabs" : fallback();
}

registerSetting("tabPlacement", {
  about:
    "Where new background tabs an agent opens go: in this window's agent tab group (shared-group, the default), one group per chat (per-agent-group), or its own unfocused window (separate-window); see the tabMode setting",
  values: [...TAB_PLACEMENTS],
  read: tabPlacement,
  write: async (value) =>
    writeTabMode(value === "background-window" ? "separate-window" : "shared-group"),
});

registerSetting("tabMode", {
  about:
    "Where new tabs an agent opens go: shared-group opens them inactive in this window in the one shared Graft tab group (the default), per-agent-group gives each chat its own group in this window, and separate-window puts them in the session's own unfocused window",
  values: [...TAB_MODES],
  read: tabMode,
  write: async (value) => {
    if (!isTabMode(value))
      throw new Error(`INVALID_SETTING: tabMode takes ${TAB_MODES.join(" | ")}`);
    await writeTabMode(value);
  },
});
