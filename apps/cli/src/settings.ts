import type { GraftClient } from "./client.js";
import { readUseClientModel, writeUseClientModel } from "./mcp-sampling.js";

// `graft settings`: read or change Graft's agent settings in the connected Chrome. Screen recorders
// (Graft Recorder) switch these on for a recording and restore them after; keep the names.
const FLAGS = [
  "agentInFront",
  "hideAgentCursor",
  "recordAgentTabs",
  "humanLikeInput",
  "passwordManagerAutofill",
];
const VIEWS = ["auto", "split", "thumbnails"];
const TAB_MODES = ["shared-group", "per-agent-group", "separate-window"];
// mcpUseClientModel is Graft's own setting, stored next to its data (no Chrome needed).
const LOCAL_FLAGS = ["mcpUseClientModel"];
type Setting = boolean | string;

export const settingsUsage = `  settings [get]                the agent settings in the connected Chrome
   settings set key=value ...    agentInFront=true|false hideAgentCursor=true|false
                                 recordAgentTabs=true|false
                                 humanLikeInput=true|false
                                 passwordManagerAutofill=true|false
                                 agentTabView=auto|split|thumbnails
                                 tabMode=shared-group|per-agent-group|separate-window
                                 mcpUseClientModel=true|false
tabMode is shared-group by default: new agent tabs open inactive in your existing window in the one shared Graft tab group. per-agent-group gives each chat its own group in that window; separate-window puts new tabs in their own unfocused window.
humanLikeInput is off by default (faster). Set it true, or GRAFT_HUMAN_INPUT=1, for a stealth run.
passwordManagerAutofill lets Graft click the first suggestion in your own password-manager menu on a sign-in form and suppresses Chrome's own dropdown while doing so, when Chrome lets Graft attach while the menu is open; if the menu blocks attach, click it yourself or use Chrome's saved logins. Off unless you turn it on.
mcpUseClientModel prefers the calling agent's model for Graft's own calls over MCP.`;

export async function settingsCommand(client: GraftClient, rest: string[]): Promise<number> {
  const [action = "get", ...pairs] = rest;
  if (action !== "get" && action !== "set") throw new Error(settingsUsage);
  const set = action === "set" ? parsePairs(pairs) : {};
  const local = filter(set, (key) => LOCAL_FLAGS.includes(key));
  const extension = filter(set, (key) => !LOCAL_FLAGS.includes(key));
  await storeLocal(local);
  if (
    (action === "get" || Object.keys(extension).length) &&
    !(await sendExtension(client, extension))
  )
    return 1;
  await reportLocal(action, local);
  return 0;
}

function filter(
  set: Record<string, Setting>,
  keep: (key: string) => boolean,
): Record<string, Setting> {
  return Object.fromEntries(Object.entries(set).filter(([key]) => keep(key)));
}

async function storeLocal(local: Record<string, Setting>): Promise<void> {
  for (const value of Object.values(local)) await writeUseClientModel(value === true);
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

async function reportLocal(action: string, local: Record<string, Setting>): Promise<void> {
  if (action !== "set" || !Object.keys(local).length) return;
  process.stdout.write(
    `${JSON.stringify({ ...local, mcpUseClientModel: await readUseClientModel() })}\n`,
  );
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
  if ([...FLAGS, ...LOCAL_FLAGS].includes(key) && (value === "true" || value === "false"))
    return value === "true";
  if (key === "agentTabView" && VIEWS.includes(value)) return value;
  if (key === "tabMode") {
    if (TAB_MODES.includes(value)) return value;
    throw new Error(
      `Unknown tabMode ${value}: tabMode takes one of ${TAB_MODES.join(", ")}\n${settingsUsage}`,
    );
  }
  throw new Error(`Unknown setting ${pair}\n${settingsUsage}`);
}
