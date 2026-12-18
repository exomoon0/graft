import type { GraftClient } from "./client.js";

// `graft settings`: read or change Graft's agent settings in the connected Chrome. Screen recorders
// (Graft Recorder) switch these on for a recording and restore them after; keep the names.
const FLAGS = [
  "agentInFront",
  "hideAgentCursor",
  "recordAgentTabs",
  "humanLikeInput",
  "passwordManagerAutofill",
  "webAuthenticationProxy",
];
const VIEWS = ["auto", "split", "thumbnails"];
const TAB_MODES = ["shared-group", "per-agent-group", "separate-window"];
type Setting = boolean | string;

export const settingsUsage = `  settings [get]                the agent settings in the connected Chrome
   settings set key=value ...    agentInFront=true|false hideAgentCursor=true|false
                                 recordAgentTabs=true|false
                                 humanLikeInput=true|false
                                 passwordManagerAutofill=true|false
                                 webAuthenticationProxy=true|false
                                 agentTabView=auto|split|thumbnails
                                 tabMode=shared-group|per-agent-group|separate-window
tabMode is shared-group by default: new agent tabs open inactive in your existing window in the one shared Graft tab group. per-agent-group gives each session its own group in that window; separate-window puts new tabs in their own unfocused window.
humanLikeInput is off by default (faster). Set it true, or GRAFT_HUMAN_INPUT=1, for a stealth run.
passwordManagerAutofill lets Graft click the first suggestion in your own password-manager menu on a sign-in form and suppresses Chrome's own dropdown while doing so, when Chrome lets Graft attach while the menu is open; if the menu blocks attach, click it yourself or use Chrome's saved logins. Off unless you turn it on.
webAuthenticationProxy opts in to relaying remote WebAuthn/passkey requests to a connected local Graft client via Chrome's WebAuthn proxy. Off unless you turn it on.`;

export async function settingsCommand(client: GraftClient, rest: string[]): Promise<number> {
  const [action = "get", ...pairs] = rest;
  if (action !== "get" && action !== "set") throw new Error(settingsUsage);
  const set = action === "set" ? parsePairs(pairs) : {};
  return (await sendExtension(client, set)) ? 0 : 1;
}

async function sendExtension(
  client: GraftClient,
  extension: Record<string, Setting>,
): Promise<boolean> {
  const browsers = await client.settings(Object.keys(extension).length ? extension : undefined);
  if (!browsers.length) {
    process.stderr.write("No connected Chrome has Graft loaded.\n");
    return false;
  }
  process.stdout.write(JSON.stringify(browsers.length === 1 ? browsers[0] : browsers, null, 2));
  process.stdout.write("\n");
  return true;
}

function parsePairs(pairs: string[]): Record<string, Setting> {
  if (!pairs.length) throw new Error(settingsUsage);
  const set: Record<string, Setting> = {};
  for (const pair of pairs) {
    const [key = "", value = ""] = pair.split("=");
    const parsed = parsePair(key, value, pair);
    if (parsed !== undefined) set[key] = parsed;
  }
  return set;
}

function parsePair(key: string, value: string, pair: string): Setting | undefined {
  if (FLAGS.includes(key) && (value === "true" || value === "false")) return value === "true";
  if (key === "agentTabView" && VIEWS.includes(value)) return value;
  if (key === "tabMode") {
    if (TAB_MODES.includes(value)) return value;
    throw new Error(
      `Unknown tabMode ${value}: tabMode takes one of ${TAB_MODES.join(", ")}\n${settingsUsage}`,
    );
  }
  throw new Error(`Unknown setting ${pair}\n${settingsUsage}`);
}
