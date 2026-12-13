import { useEffect, useState, type ReactElement } from "react";
import { SwitchRow } from "./settings-list.js";

// Manage → Browser & Privacy → Site customizations: the opt-in "Handle with Graft" pill on
// Gmail, Slack and X. Off by default; switching it off removes the pill from every open tab at
// once. The row has no group of its own; the caller groups it (Site customizations).

export const REMIX_SETTING_KEY = "graftRemixSites";

function readRemix(): boolean {
  try {
    return localStorage.getItem(REMIX_SETTING_KEY) === "true";
  } catch {
    return false;
  }
}

function writeRemix(on: boolean): void {
  try {
    localStorage.setItem(REMIX_SETTING_KEY, String(on));
  } catch {
    /* Storage may be refused in a private window; the choice lasts this page. */
  }
  const storage = (
    globalThis as {
      chrome?: { storage?: { local?: { set?(items: Record<string, unknown>): Promise<void> } } };
    }
  ).chrome?.storage?.local;
  void Promise.resolve(storage?.set?.({ [REMIX_SETTING_KEY]: on })).catch(() => undefined);
}

export function RemixSettings(): ReactElement {
  const [on, setOn] = useState(readRemix);
  useEffect(() => {
    const sync = (): void => setOn(readRemix());
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  return (
    <SwitchRow
      label="Show “Handle with Graft” on Gmail, Slack and X"
      detail="Adds a small pill that starts a chat about the page you are on. Nothing is read until you click it."
      checked={on}
      onChange={(next) => {
        setOn(next);
        writeRemix(next);
      }}
    />
  );
}
