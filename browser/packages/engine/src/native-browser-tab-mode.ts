// Where a new agent tab goes, as one user-facing choice (the tabMode setting):
// "shared-group" (the default) opens it inactive in the user's existing window, in the one
// shared "Graft" tab group; "per-agent-group" opens it in that same window but in a group of
// its own per chat; "separate-window" opens it in the session's own unfocused window;
// "ungrouped" opens it in the user's window with no agent tab groups (the same as
// tabGroups="off"). This leaf module owns the storage keys and the resolution so placement,
// grouping and the CLI settings surface all read the same answer; the older tabPlacement and
// tab-group-mode keys stay written alongside it for the settings pages that still read them.
export type TabMode = "shared-group" | "per-agent-group" | "separate-window" | "ungrouped";
export const TAB_MODES: readonly TabMode[] = [
  "shared-group",
  "per-agent-group",
  "separate-window",
  "ungrouped",
];
export const DEFAULT_TAB_MODE: TabMode = "shared-group";
export const TAB_MODE_KEY = "browserkit-tab-mode";
export const TAB_PLACEMENT_KEY = "browserkit-tab-placement";
export const TAB_GROUP_MODE_KEY = "browserkit-agent-tab-group-mode";
/** The engine setting `browser.settings` tabGroups writes; off is the same as tabMode ungrouped. */
export const TAB_GROUPS_ENABLED_KEY = "browserkit-agent-tab-groups";

export function isTabMode(value: unknown): value is TabMode {
  return (
    value === "shared-group" ||
    value === "per-agent-group" ||
    value === "separate-window" ||
    value === "ungrouped"
  );
}

/** The space a mode opens tabs in: the user's existing window, or a window of its own. */
export function tabModeSpace(mode: TabMode): "window" | "tabs" {
  return mode === "separate-window" ? "window" : "tabs";
}

async function savedKeys(): Promise<Record<string, unknown>> {
  return (await chrome.storage.local
    .get([TAB_MODE_KEY, TAB_PLACEMENT_KEY, TAB_GROUP_MODE_KEY, TAB_GROUPS_ENABLED_KEY])
    .catch(() => ({}))) as Record<string, unknown>;
}

/**
 * The mode a stored choice resolves onto, or undefined when nothing was ever chosen. The
 * older placement and group-mode keys count as choices too, so a profile that already picked
 * "background-window" or per-chat groups keeps that choice until tabMode is set. Grouping
 * turned off through tabGroups is reported as ungrouped.
 */
export async function storedTabMode(): Promise<TabMode | undefined> {
  const saved = await savedKeys();
  if (saved[TAB_GROUPS_ENABLED_KEY] === false) return "ungrouped";
  const storedMode = saved[TAB_MODE_KEY];
  if (isTabMode(storedMode) && storedMode !== "ungrouped") return storedMode;
  if (saved[TAB_PLACEMENT_KEY] === "background-window") return "separate-window";
  if (saved[TAB_PLACEMENT_KEY] === "current-window-group")
    return saved[TAB_GROUP_MODE_KEY] === "chat" ? "per-agent-group" : "shared-group";
  if (saved[TAB_GROUP_MODE_KEY] === "chat") return "per-agent-group";
  if (saved[TAB_GROUP_MODE_KEY] === "shared") return "shared-group";
  return undefined;
}

/**
 * The mode in force: the stored choice, or "shared-group" on an untouched profile, so reads
 * (settings get) always name a mode instead of an absent key.
 */
export async function tabMode(): Promise<TabMode> {
  return (await storedTabMode()) ?? DEFAULT_TAB_MODE;
}

/** Writes the mode and the older keys it maps onto, so every reader sees one choice. */
export async function writeTabMode(mode: TabMode): Promise<void> {
  await chrome.storage.local.set({
    [TAB_MODE_KEY]: mode,
    [TAB_PLACEMENT_KEY]: mode === "separate-window" ? "background-window" : "current-window-group",
    [TAB_GROUP_MODE_KEY]: mode === "per-agent-group" ? "chat" : "shared",
    [TAB_GROUPS_ENABLED_KEY]: mode !== "ungrouped",
  });
}
