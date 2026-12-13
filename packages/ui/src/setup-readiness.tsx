import { useState, type ReactElement, type ReactNode } from "react";
import { chromeFlagsFor, chromePlatform, chromeRelaunchCommand } from "@graft/protocol";
import { copyTextToClipboard } from "./clipboard.js";
import { backgroundModeKey, passwordManagerAutofillKey, useAgentFlag } from "./agent-tab-view.js";
import { ActionRow, SettingsGroup, SwitchRow, ValueRow } from "./settings-list.js";

// Settings → Setup & Chrome Readiness: every one-time Chrome choice as a live status card with
// the honest cost of skipping it. Permanent here; first install opens Settings on it once.

export type ReadinessCardKey = "silent-debugger" | "password-manager" | "background" | "daemon";

export interface ReadinessCard {
  key: ReadinessCardKey;
  title: string;
  ready: boolean;
  detail: string;
  /** The plain tradeoff, shown on the card itself: "If you skip this, …". */
  skipText: string;
  /** Copy-command cards (debugger flag, daemon): the command the button copies. */
  command?: string;
  /** Switch cards: which stored setting the switch writes. */
  switchKey?: "passwordManagerAutofill" | "backgroundMode";
}

const SILENT_DEBUGGER_FLAG = "--silent-debugger-extension-api";

export function setupReadinessCards(input: {
  connected: boolean;
  missingChromeFlags?: readonly string[] | undefined;
  platform: string;
  passwordManagerAutofill: boolean;
  backgroundMode: boolean;
}): ReadinessCard[] {
  return [
    silentDebuggerCard(input),
    passwordManagerCard(input.passwordManagerAutofill),
    backgroundCard(input.backgroundMode),
    daemonCard(input.connected),
  ];
}

function silentDebuggerCard(input: {
  missingChromeFlags?: readonly string[] | undefined;
  platform: string;
}): ReadinessCard {
  const applicable = new Set(chromeFlagsFor(input.platform));
  const missing = (input.missingChromeFlags ?? []).filter((flag) => applicable.has(flag));
  const ready = !missing.includes(SILENT_DEBUGGER_FLAG);
  return {
    key: "silent-debugger",
    title: "Hide Chrome's debugger banner",
    ready,
    detail: ready
      ? "Chrome is running with the silent debugger flag."
      : "Quit Chrome, then relaunch it with Graft's flag (the copyable command below).",
    skipText:
      "If you skip this, Chrome displays the 'Graft started debugging this browser' banner on controlled tabs.",
    ...(ready ? {} : { command: chromeRelaunchCommand(input.platform, missing) }),
  };
}

function passwordManagerCard(on: boolean): ReadinessCard {
  return {
    key: "password-manager",
    title: "Use your password manager, not Chrome's autofill",
    ready: on,
    detail: on
      ? "Graft can pick your manager's first suggestion and keeps Chrome's dropdown out of the way."
      : "Turn this on to let Graft use Proton Pass, 1Password or Bitwarden suggestions on sign-in forms.",
    skipText:
      "If you skip this, Chrome's built-in password/address autofill dropdown can cover your password manager popup during automated logins.",
    switchKey: "passwordManagerAutofill",
  };
}

function backgroundCard(on: boolean): ReadinessCard {
  return {
    key: "background",
    title: "Run in the background without stealing focus",
    ready: on,
    detail: on
      ? "Normal runs stay in background tabs and do not pull Chrome to the front."
      : "Turn this on so normal work does not yank Chrome to the front on macOS or Windows.",
    skipText:
      "If you skip this, a background run may yank Chrome to the front while you work in another app.",
    switchKey: "backgroundMode",
  };
}

function daemonCard(connected: boolean): ReadinessCard {
  return {
    key: "daemon",
    title: "Local helper (daemon) connection",
    ready: connected,
    detail: connected
      ? "The local helper answers."
      : "Run `graft doctor` in a terminal, or `graft setup --again` if Graft was never set up.",
    skipText:
      "If you skip this, chats cannot reach your models or your saved site knowledge until the helper answers.",
    ...(connected ? {} : { command: "graft doctor" }),
  };
}

function ReadinessStatus({ ready }: { ready: boolean }): ReactElement {
  return (
    <span className="setup-readiness-status" data-ready={String(ready)}>
      <span className="setup-readiness-dot" aria-hidden="true" />
      {ready ? "Ready" : "Needs attention"}
    </span>
  );
}

function cardLabel(card: ReadinessCard): ReactNode {
  return (
    <>
      {card.title} <ReadinessStatus ready={card.ready} />
    </>
  );
}

function cardDetail(card: ReadinessCard): ReactNode {
  return (
    <>
      {card.detail} <span className="setup-readiness-skip">{card.skipText}</span>
    </>
  );
}

/** What the daemon's relaunch reports back to this row. */
export type ChromeRelaunchOutcome = "relaunched" | "already-running";

/** The one-line guidance shown after a successful relaunch, per platform. */
export function relaunchGuidanceText(platform: string): string {
  const os = chromePlatform(platform);
  if (os === "darwin")
    return "Unpin the old Chrome from your Dock and pin this one (Right-click -> Options -> Keep in Dock), then click Verify.";
  if (os === "win32")
    return "Unpin old Chrome from Taskbar and pin this window, then click Verify.";
  return "Keep using the updated entry in your app list, then click Verify.";
}

interface RelaunchRowState {
  busy: boolean;
  verifyBusy: boolean;
  guidanceShown: boolean;
  verified: boolean | null;
  error: string | null;
}

const INITIAL_RELAUNCH_STATE: RelaunchRowState = {
  busy: false,
  verifyBusy: false,
  guidanceShown: false,
  verified: null,
  error: null,
};

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

/** Relaunch, then Verify: one guarded async action at a time, errors inline in the row. */
function useChromeRelaunch(
  onRelaunchChrome: (() => Promise<ChromeRelaunchOutcome>) | undefined,
  onVerifyChromeFlags: (() => Promise<boolean>) | undefined,
): { state: RelaunchRowState; relaunch(): void; verify(): void } {
  const [state, setState] = useState(INITIAL_RELAUNCH_STATE);
  const relaunch = (): void => {
    if (!onRelaunchChrome || state.busy) return;
    setState((current) => ({ ...current, busy: true, error: null }));
    void onRelaunchChrome()
      .then((outcome) =>
        setState((current) => ({
          ...current,
          busy: false,
          guidanceShown: outcome === "relaunched" ? true : current.guidanceShown,
          verified: outcome === "relaunched" ? null : current.verified,
          error: outcome === "already-running" ? "A relaunch is already running." : current.error,
        })),
      )
      .catch((error: unknown) =>
        setState((current) => ({
          ...current,
          busy: false,
          error: errorText(error, "Chrome could not be relaunched."),
        })),
      );
  };
  const verify = (): void => {
    if (!onVerifyChromeFlags || state.verifyBusy) return;
    setState((current) => ({ ...current, verifyBusy: true, error: null }));
    void onVerifyChromeFlags()
      .then((verified) => setState((current) => ({ ...current, verifyBusy: false, verified })))
      .catch((error: unknown) =>
        setState((current) => ({
          ...current,
          verifyBusy: false,
          error: errorText(error, "Chrome's flags could not be checked."),
        })),
      );
  };
  return { state, relaunch, verify };
}

function verifyStatusText(verified: boolean | null): string {
  return verified === false
    ? "Not verified yet. Chrome is still missing a flag; open the pinned copy, then verify again."
    : "Waiting for the new Chrome. Click Verify once it is open.";
}

function relaunchActionLabel(state: RelaunchRowState | undefined, verifying: boolean): string {
  if (state?.busy) return "Relaunching\u2026";
  if (state?.verifyBusy) return "Checking\u2026";
  return verifying ? "Verify" : "Relaunch Chrome";
}

function relaunchRowDetail(
  card: ReadinessCard,
  state: RelaunchRowState | undefined,
  platform: string,
): ReactNode {
  return (
    <>
      Relaunch Chrome with Graft's flags, then pin the copy it leaves behind.{" "}
      <span className="setup-readiness-skip">{card.skipText}</span>
      {state?.error && (
        <span className="setup-readiness-skip" role="alert">
          {state.error}
        </span>
      )}
      {state?.guidanceShown && (
        <span className="setup-readiness-skip" role="status">
          {relaunchGuidanceText(platform)}
        </span>
      )}
      {state?.guidanceShown &&
        (state.verified === true ? (
          <span className="setup-readiness-status" data-ready="true" role="status">
            Verified
          </span>
        ) : (
          <span className="setup-readiness-skip" role="status">
            {verifyStatusText(state.verified)}
          </span>
        ))}
    </>
  );
}

/** The debugger-banner card with a daemon: one button, guidance after the run, then Verify. */
function DebuggerRelaunchRow(props: {
  card: ReadinessCard;
  platform: string;
  state: RelaunchRowState | undefined;
  verifying: boolean;
  onRelaunch(): void;
  onVerify(): void;
}): ReactElement {
  const { card, state } = props;
  return (
    <ActionRow
      label={cardLabel(card)}
      detail={relaunchRowDetail(card, state, props.platform)}
      action={relaunchActionLabel(state, props.verifying)}
      tone="needs"
      disabled={Boolean(state?.busy || state?.verifyBusy)}
      onClick={() => (props.verifying ? props.onVerify() : props.onRelaunch())}
    />
  );
}

function copyCommandRow(card: ReadinessCard): ReactElement {
  return (
    <ActionRow
      label={cardLabel(card)}
      detail={cardDetail(card)}
      action="Copy command"
      tone="needs"
      onClick={() => void copyTextToClipboard(card.command as string).catch(() => undefined)}
    />
  );
}

function ReadinessRow(props: {
  card: ReadinessCard;
  passwordManagerAutofill: boolean;
  backgroundMode: boolean;
  onPasswordManager(on: boolean): void;
  onBackground(on: boolean): void;
  /** The daemon owns the permanent relaunch; absent on surfaces with no daemon link. */
  onRelaunchChrome?: (() => Promise<ChromeRelaunchOutcome>) | undefined;
  onVerifyChromeFlags?: (() => Promise<boolean>) | undefined;
  platform: string;
  relaunchState?: RelaunchRowState | undefined;
  onRelaunch(): void;
  onVerify(): void;
}): ReactElement {
  const { card } = props;
  if (card.switchKey === "passwordManagerAutofill")
    return (
      <SwitchRow
        label={cardLabel(card)}
        detail={cardDetail(card)}
        checked={props.passwordManagerAutofill}
        onChange={props.onPasswordManager}
      />
    );
  if (card.switchKey === "backgroundMode")
    return (
      <SwitchRow
        label={cardLabel(card)}
        detail={cardDetail(card)}
        checked={props.backgroundMode}
        onChange={props.onBackground}
      />
    );
  if (card.command && card.key === "silent-debugger" && props.onRelaunchChrome)
    return (
      <DebuggerRelaunchRow
        card={card}
        platform={props.platform}
        state={props.relaunchState}
        verifying={Boolean(props.relaunchState?.guidanceShown && props.onVerifyChromeFlags)}
        onRelaunch={props.onRelaunch}
        onVerify={props.onVerify}
      />
    );
  if (card.command) return copyCommandRow(card);
  return (
    <ValueRow
      label={card.title}
      value={<ReadinessStatus ready={card.ready} />}
      detail={cardDetail(card)}
      tone="ok"
    />
  );
}

export function SetupReadinessSettings(props: {
  connected: boolean;
  missingChromeFlags?: readonly string[] | undefined;
  platform: string;
  /** The daemon's permanent relaunch; when absent the card keeps its copy-command fallback. */
  onRelaunchChrome?: (() => Promise<ChromeRelaunchOutcome>) | undefined;
  onVerifyChromeFlags?: (() => Promise<boolean>) | undefined;
}): ReactElement {
  const [passwordManagerAutofill, setPasswordManagerAutofill] = useAgentFlag(
    passwordManagerAutofillKey,
  );
  const [backgroundMode, setBackgroundMode] = useAgentFlag(backgroundModeKey, true);
  const {
    state: relaunchState,
    relaunch: runRelaunch,
    verify: runVerify,
  } = useChromeRelaunch(props.onRelaunchChrome, props.onVerifyChromeFlags);
  const cards = setupReadinessCards({
    connected: props.connected,
    missingChromeFlags: props.missingChromeFlags,
    platform: props.platform,
    passwordManagerAutofill,
    backgroundMode,
  });

  return (
    <SettingsGroup title="Setup & Chrome Readiness">
      {cards.map((card) => (
        <ReadinessRow
          key={card.key}
          card={card}
          passwordManagerAutofill={passwordManagerAutofill}
          backgroundMode={backgroundMode}
          onPasswordManager={setPasswordManagerAutofill}
          onBackground={setBackgroundMode}
          {...(props.onRelaunchChrome ? { onRelaunchChrome: props.onRelaunchChrome } : {})}
          {...(props.onVerifyChromeFlags ? { onVerifyChromeFlags: props.onVerifyChromeFlags } : {})}
          platform={props.platform}
          relaunchState={relaunchState}
          onRelaunch={runRelaunch}
          onVerify={runVerify}
        />
      ))}
    </SettingsGroup>
  );
}
