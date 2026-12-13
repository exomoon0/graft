import type { ReactElement } from "react";
import {
  humanLikeInputKey,
  notificationEventsKey,
  useAgentFlag,
  useDeveloperMode,
} from "./agent-tab-view.js";
import { SettingsGroup, SwitchRow } from "./settings-list.js";

// Advanced: the one place for internals — events, the single Developer mode switch, human-like
// input, and whether other agents may see this computer's open tabs. Rendered at the foot of
// Setup / Health (home-surface).

export function AdvancedSettings(props: {
  outsideContext?: boolean;
  onOutsideContext?(enabled: boolean): void;
}): ReactElement {
  const [developer, setDeveloper] = useDeveloperMode();
  const [notifications, setNotifications] = useAgentFlag(notificationEventsKey);
  const [humanLike, setHumanLike] = useAgentFlag(humanLikeInputKey);
  return (
    <div className="settings-groups">
      <SettingsGroup
        title="Events"
        footer="Stays on this computer. Routines that listen for notifications wake the moment one arrives, with no polling."
      >
        <SwitchRow
          label="Notification events"
          detail="Send the notifications web pages show (mail, chat, alerts) to graft events --stream."
          checked={notifications}
          onChange={setNotifications}
        />
      </SettingsGroup>
      <SettingsGroup title="Developer">
        <SwitchRow
          label="Developer mode"
          detail="Shows Pi's tools and / commands and the context ring in the composers."
          checked={developer}
          onChange={setDeveloper}
        />
        <SwitchRow
          label="Human-like mouse and typing"
          detail="Curved pointer and real keystrokes. Off keeps every action fast."
          checked={humanLike}
          onChange={setHumanLike}
        />
      </SettingsGroup>
      <SettingsGroup
        title="Other agents"
        footer={
          <>
            Titles and addresses only, never page contents. Coding agents read them with{" "}
            <code>graft context</code>.
          </>
        }
      >
        <SwitchRow
          label="Let other agents see my open tabs"
          checked={props.outsideContext === true}
          onChange={(enabled) => props.onOutsideContext?.(enabled)}
        />
      </SettingsGroup>
      <p className="settings-footnote">
        The <code>graft</code> command does everything Manage does, from a terminal or another agent
        — <code>graft settings set hideAgentCursor=true</code> hides Graft&apos;s cursor.
      </p>
    </div>
  );
}
