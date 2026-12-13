import { useState, type ReactElement } from "react";
import { useMessageSendMode } from "./message-send-mode.js";
import {
  agentInFrontKey,
  agentTabPlacement,
  agentTabPlacementWrite,
  backgroundModeKey,
  passwordManagerAutofillKey,
  showThinkingKey,
  useAgentFlag,
  type AgentTabPlacement,
} from "./agent-tab-view.js";
import type { ManagementSurfaceProps } from "./management-surface-props.js";
import type { PrivacySettingsProps } from "./privacy-settings.js";
import { ORB_SOUNDS_KEY } from "./orb-prefs.js";
import { PrivacySettings } from "./privacy-settings.js";
import { PermissionModeSettings } from "./permission-mode-control.js";
import { MacLauncherCard } from "./first-run-setup.js";
import { SetupReadinessSettings, setupReadinessCards } from "./setup-readiness.js";
import { RemixSettings } from "./remix-settings.js";
import { platformName } from "./platform.js";
import { ActionRow, MenuRow, SettingsGroup, SwitchRow, ValueRow } from "./settings-list.js";

// Two of Manage's four tabs live here. Browser & Privacy is everything about how Graft runs in
// this browser (appearance, agent tabs, site customizations, permissions, privacy). Setup /
// Health is setup readiness and the helper, collapsed to one status row while healthy. Provider
// sign-ins and API keys have their own top-level tab (ModelAccounts), and My Details folds into
// Browser & Privacy in home-surface. Pruned from this surface: the "Record agent tabs" switch
// (`graft settings set recordAgentTabs=true` or `graft record --tabs`; the flag stays), the
// "Hide Graft's cursor" switch (`graft settings set hideAgentCursor=true`; the flag stays), the
// "Reduce motion" switch (the orb follows the OS setting), and the welcome re-show action.

type Theme = "dark" | "midnight" | "light" | "system";
// The engine's tab-placement storage key (browserkit native-browser-placement.ts).
const TAB_PLACEMENT_KEY = "browserkit-tab-placement";

export function BrowserPrivacySettings(props: ManagementSurfaceProps): ReactElement {
  return (
    <div className="settings-groups">
      <AppearanceSettings {...props} />
      <SettingsGroup
        title="Agent permissions"
        footer="Read-only is enforced: Graft can read, navigate and answer, but nothing it does can click, type or submit. Guard asks before anything consequential you did not ask for."
      >
        <PermissionModeSettings />
      </SettingsGroup>
      <ChatSettings />
      <AgentTabSettings privacy={props.privacy} />
      <SiteCustomizationsSettings />
      {props.privacy && <PrivacySettings {...props.privacy} />}
    </div>
  );
}

export function SetupHealthSettings(props: ManagementSurfaceProps): ReactElement {
  const connected = /^connected/i.test(props.connectionLabel);
  const [passwordManagerAutofill] = useAgentFlag(passwordManagerAutofillKey);
  const [backgroundMode] = useAgentFlag(backgroundModeKey, true);
  const healthy = setupReadinessCards({
    connected,
    missingChromeFlags: props.missingChromeFlags,
    platform: platformName,
    passwordManagerAutofill,
    backgroundMode,
  }).every((card) => card.ready);
  const [showDetails, setShowDetails] = useState(false);
  if (!healthy || showDetails)
    return (
      <div className="settings-groups">
        {healthy && (
          <SettingsGroup title="Setup / Health">
            <ActionRow
              label="Connected"
              detail="Everything Graft needs is set up."
              action="Hide"
              onClick={() => setShowDetails(false)}
            />
          </SettingsGroup>
        )}
        <SetupReadinessSettings
          connected={connected}
          missingChromeFlags={props.missingChromeFlags}
          platform={platformName}
          {...(props.onRelaunchChrome ? { onRelaunchChrome: props.onRelaunchChrome } : {})}
          {...(props.onVerifyChromeFlags ? { onVerifyChromeFlags: props.onVerifyChromeFlags } : {})}
        />
        <HelperSettings connectionLabel={props.connectionLabel} />
        <MacLauncherCard platform={platformName} />
      </div>
    );
  return (
    <div className="settings-groups">
      <SettingsGroup title="Setup / Health">
        <ActionRow
          label={
            <>
              Connected{" "}
              <span className="setup-readiness-status" data-ready="true">
                <span className="setup-readiness-dot" aria-hidden="true" />
                Ready
              </span>
            </>
          }
          detail="Everything Graft needs is set up."
          action="Details"
          onClick={() => setShowDetails(true)}
        />
      </SettingsGroup>
    </div>
  );
}

function AppearanceSettings(props: ManagementSurfaceProps): ReactElement {
  const [sounds, setSounds] = useAgentFlag(ORB_SOUNDS_KEY);
  return (
    <SettingsGroup title="Appearance" footer="Motion follows your system setting.">
      <MenuRow<Theme>
        label="Theme"
        value={props.theme}
        options={[
          ["system", "Match system"],
          ["light", "Light"],
          ["dark", "Dark"],
          ["midnight", "Midnight"],
        ]}
        onChange={props.onTheme}
      />
      <SwitchRow
        label="Sounds"
        detail="A soft tone when a run starts, needs you, and finishes."
        checked={sounds}
        onChange={setSounds}
      />
    </SettingsGroup>
  );
}

function ChatSettings(): ReactElement {
  const [mode, setMode] = useMessageSendMode();
  const [thinking, setThinking] = useAgentFlag(showThinkingKey, true);
  return (
    <SettingsGroup title="Chats">
      <SwitchRow
        label="Show thinking between steps"
        detail="Graft's reasoning sits between its tool calls in a finished answer's work."
        checked={thinking}
        onChange={setThinking}
      />
      <MenuRow<"followUp" | "steer">
        label="Messages sent while Graft answers"
        value={mode}
        options={[
          ["followUp", "Wait their turn"],
          ["steer", "Steer the answer"],
        ]}
        onChange={setMode}
      />
    </SettingsGroup>
  );
}

/**
 * One menu for where the agent's own tabs go, replacing the two switches it used to take:
 * "Work in front" (`graftAgentInFront`) and "Open background tabs in a separate window"
 * (`browserkit-tab-placement`). See agentTabPlacement for the exact legacy mapping.
 */
function AgentTabSettings(props: { privacy?: PrivacySettingsProps | undefined }): ReactElement {
  const [inFront, setInFront] = useAgentFlag(agentInFrontKey);
  const privacy = props.privacy;
  const value = agentTabPlacement(inFront, privacy?.state.tabPlacement);
  return (
    <SettingsGroup
      title="Agent tabs"
      footer="Background tabs never take over the tab you are on. In front opens each new tab where you can watch it."
    >
      <MenuRow<AgentTabPlacement>
        label="Agent tabs"
        value={value}
        options={[
          ["background", "Background in this window"],
          ["separate", "Separate window"],
          ["front", "In front"],
        ]}
        onChange={(next) => {
          const write = agentTabPlacementWrite(next);
          setInFront(write.inFront);
          if (!write.placement) return;
          if (privacy?.onTabPlacement) privacy.onTabPlacement(write.placement);
          else writeTabPlacement(write.placement);
        }}
      />
    </SettingsGroup>
  );
}

/** The placement key's only writer left when the privacy props are absent (same storage). */
function writeTabPlacement(placement: "background-window" | "current-window-group"): void {
  const storage = (
    globalThis as {
      chrome?: { storage?: { local?: { set?(items: Record<string, unknown>): Promise<void> } } };
    }
  ).chrome?.storage?.local;
  void Promise.resolve(storage?.set?.({ [TAB_PLACEMENT_KEY]: placement })).catch(() => undefined);
}

function SiteCustomizationsSettings(): ReactElement {
  return (
    <SettingsGroup title="Site customizations">
      <ActionRow
        label="Site customizations"
        detail="Scripts and styles Graft adds to sites, and their permissions."
        action="Open"
        onClick={() => window.open("site-scripts.html", "_blank", "noopener")}
      />
      <RemixSettings />
    </SettingsGroup>
  );
}

function HelperSettings({ connectionLabel }: { connectionLabel: string }): ReactElement {
  const connected = /^connected/i.test(connectionLabel);
  return (
    <SettingsGroup
      title="This computer"
      footer="Graft's helper app runs its agent and keeps your chats on this computer."
    >
      <ValueRow
        label="Helper app"
        value={connected ? "Connected" : "Not connected"}
        tone={connected ? "ok" : "needs"}
        {...(connected ? {} : { detail: "Run Graft's setup again to repair it." })}
      />
    </SettingsGroup>
  );
}
