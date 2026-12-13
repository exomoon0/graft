import { useEffect, useState } from "react";
// On/off agent settings. The extension mirrors these keys into chrome.storage so its worker can
// read them. Both are off by default. Screen recorders
// (Graft Recorder) rely on them (the agent's work in the visible tab, no second cursor); keep them.
export const agentInFrontKey = "graftAgentInFront";
export const hideAgentCursorKey = "graftHideAgentCursor";
/** Record every tab a chat drives, for screen recorders (Graft Recorder); keep it. */
export const recordAgentTabsKey = "graftRecordAgentTabs";
/** Curved pointer and real keystrokes. Off by default; speed wins until the user turns it on. */
export const humanLikeInputKey = "graftHumanLikeInput";
/** Background mode: normal runs never steal focus. On by default (Settings mirrors it). */
export const backgroundModeKey = "graftBackgroundMode";
/** Same chrome.storage key the engine reads for password-manager autofill. Off by default. */
export const passwordManagerAutofillKey = "graft-allow-password-manager-autofill";
/** Manage → Advanced: shows Pi's tools and the context ring in the side panel. Off by default. */
export const developerModeKey = "graftDeveloperMode";
/** Web notifications pages show go to Graft's event log; mirrored to the worker. */
export const notificationEventsKey = "graftNotificationEvents";
/** Settings: thinking between a turn's steps. On by default. */
export const showThinkingKey = "graftShowThinking";
/** Legacy key for Pi's `/` slash commands; folded into Developer mode (kept so stored values migrate). */
export const piSlashCommandsKey = "graftPiSlashCommands";

/**
 * The one Developer mode switch (Advanced). Before: two switches, two keys — `graftDeveloperMode`
 * (context ring) and `graftPiSlashCommands` (Pi tools button, `/` palette). After: one setting.
 * Reading is the OR of both stored keys, so a value under either legacy key still turns it on;
 * writing sets both keys, so no reader is orphaned and stored values migrate in place.
 */
export function useDeveloperMode(): [boolean, (on: boolean) => void] {
  const [developer, setDeveloper] = useAgentFlag(developerModeKey);
  const [slash, setSlash] = useAgentFlag(piSlashCommandsKey);
  return [
    developer || slash,
    (on) => {
      setDeveloper(on);
      setSlash(on);
    },
  ];
}

/** Where the agent's own tabs go, as one menu (Browser & Privacy → Agent tabs). */
export type AgentTabPlacement = "background" | "separate" | "front";

/**
 * The menu value from the two legacy settings: `graftAgentInFront` (a boolean) and the engine's
 * `browserkit-tab-placement` (`background-window` | `current-window-group`, default the latter).
 * In-front wins when set (its placement is preserved but inactive); otherwise the placement
 * decides. Every legacy combination maps without orphaning a stored value; the default — neither
 * set — is "background" (a background tab in this window).
 */
export function agentTabPlacement(
  inFront: boolean,
  placement: "background-window" | "current-window-group" | undefined,
): AgentTabPlacement {
  if (inFront) return "front";
  return placement === "background-window" ? "separate" : "background";
}

/**
 * What choosing a menu value writes. "front" writes only the in-front flag, preserving any
 * separate-window placement for when the user picks background again; the other two clear
 * in-front and write the placement.
 */
export function agentTabPlacementWrite(value: AgentTabPlacement): {
  inFront: boolean;
  placement?: "background-window" | "current-window-group";
} {
  if (value === "front") return { inFront: true };
  return {
    inFront: false,
    placement: value === "separate" ? "background-window" : "current-window-group",
  };
}
/** A stored on/off flag; `fallback` is its value until the user sets it. */
export function useAgentFlag(key: string, fallback = false): [boolean, (on: boolean) => void] {
  const [on, setOn] = useState(fallback);
  useEffect(() => {
    const read = () => {
      try {
        const stored = localStorage.getItem(key);
        setOn(stored === null ? fallback : stored === "on");
      } catch {
        /* Storage may be unavailable in a preview. */
      }
    };
    read();
    window.addEventListener("storage", read);
    window.addEventListener(key, read);
    return () => {
      window.removeEventListener("storage", read);
      window.removeEventListener(key, read);
    };
  }, [key, fallback]);
  return [
    on,
    (value) => {
      localStorage.setItem(key, value ? "on" : "off");
      setOn(value);
      window.dispatchEvent(new Event(key));
    },
  ];
}
