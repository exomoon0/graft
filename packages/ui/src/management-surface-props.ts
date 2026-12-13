import type { PrivacySettingsProps } from "./privacy-settings.js";
import type { ManagementSnapshotDto } from "@graft/protocol";
import type { ManagementActionName, ManagementSection } from "./management-types.js";

export interface ManagementSurfaceProps {
  section: ManagementSection;
  /** Shown inside another page (Browser & Privacy, Setup / Health): no heading of its own. */
  subsection?: boolean;
  snapshot: ManagementSnapshotDto | null;
  selectedChatId: string;
  loading: boolean;
  error: string;
  connectionLabel: string;
  theme: "dark" | "midnight" | "light" | "system";
  onRefresh(): void;
  onSelectChat(chatId: string): void;
  onOpenChat(chatId: string): void;
  onAction(chatId: string, action: ManagementActionName, input: Record<string, unknown>): void;
  onTheme(theme: "dark" | "midnight" | "light" | "system"): void;
  /** The shared blocked-sites list, loaded from the daemon. */
  blockedSites?: readonly string[];
  onBlockedSiteAdd?(site: string): void;
  onBlockedSiteRemove?(site: string): void;
  /** Outside agents may see the user's open tabs (opt-in, stored by the daemon). */
  outsideContext?: boolean;
  /** Chrome launch flags the daemon says this Chrome is missing (Setup & Chrome Readiness). */
  missingChromeFlags?: readonly string[] | undefined;
  /** Setup & Health: the daemon's permanent Chrome relaunch (absent without a daemon link). */
  onRelaunchChrome?: (() => Promise<"relaunched" | "already-running">) | undefined;
  /** Setup & Health: re-checks Chrome's flags through the daemon's probe. */
  onVerifyChromeFlags?: (() => Promise<boolean>) | undefined;
  /** Settings → Privacy. */
  privacy?: PrivacySettingsProps | undefined;
  onOutsideContext?(enabled: boolean): void;
  /** Settings → Other agents: new chats load the user's own Pi extensions (off by default). */
  /** Goes home with this example in the ask box (an empty page's one action). */
  onSuggest?(example: string): void;
  /** Opens the site and starts Teach there (the recording pill). */
  onTeachSite?(host: string): void;
}
