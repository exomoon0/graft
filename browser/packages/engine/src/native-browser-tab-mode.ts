// Where a new agent tab goes, as one user-facing choice (the tabMode setting):
// "shared-group" (the default) opens it inactive in the user's existing window, in the one
// shared "Graft" tab group; "per-agent-group" opens it in that same window but in a group of
// its own per chat; "separate-window" opens it in the session's own unfocused window. This
// leaf module owns the storage keys and the resolution so placement, grouping and the CLI
// settings surface all read the same answer; the older tabPlacement and tab-group-mode keys
// stay written alongside it for the settings pages that still read them.
export type TabMode = "shared-group" | "per-agent-group" | "separate-window";
export const TAB_MODES: readonly TabMode[] = ["shared-group", "per-agent-group", "separate-window"];
export const DEFAULT_TAB_MODE: TabMode = "shared-group";
export const TAB_MODE_KEY = "browserkit-tab-mode";
export const TAB_PLACEMENT_KEY = "browserkit-tab-placement";
export const TAB_GROUP_MODE_KEY = "browserkit-agent-tab-group-mode";

export function isTabMode(value: unknown): value is TabMode {
  return value === "shared-group" || value === "per-agent-group" || value === "separate-window";
}

/** The space a mode opens tabs in: the user's existing window, or a window of its own. */
export function tabModeSpace(mode: TabMode): "window" | "tabs" {
  return mode === "separate-window" ? "window" : "tabs";
}

/**
 * The mode in force. An unset profile is "shared-group"; the older placement and group-mode
 * keys still in storage resolve onto the mode they meant, so a profile that already chose
 * "background-window" or per-chat groups keeps that choice until tabMode is set.
 */
export async function tabMode(): Promise<TabMode> {
  const saved = (await chrome.storage.local
    .get([TAB_MODE_KEY, TAB_PLACEMENT_KEY, TAB_GROUP_MODE_KEY])
    .catch(() => ({}))) as Record<string, unknown>;
  if (isTabMode(saved[TAB_MODE_KEY])) return saved[TAB_MODE_KEY];
  if (saved[TAB_PLACEMENT_KEY] === "background-window") return "separate-window";
  if (saved[TAB_GROUP_MODE_KEY] === "chat") return "per-agent-group";
  return DEFAULT_TAB_MODE;
}

/** Writes the mode and the older keys it maps onto, so every reader sees one choice. */
export async function writeTabMode(mode: TabMode): Promise<void> {
  await chrome.storage.local.set({
    [TAB_MODE_KEY]: mode,
    [TAB_PLACEMENT_KEY]: mode === "separate-window" ? "background-window" : "current-window-group",
    [TAB_GROUP_MODE_KEY]: mode === "per-agent-group" ? "chat" : "shared",
  });
}
