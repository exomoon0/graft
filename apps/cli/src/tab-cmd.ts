import { randomUUID } from "node:crypto";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import { GraftClient, RemoteRefusalError, dataDirectory } from "./client.js";
import type { DaemonHost } from "./host.js";
import { resolveHostTarget } from "./remotes.js";
import { appendRemoteTaskEvent } from "./remote-task-journal.js";
import {
  buildTabSendBody,
  collectLocalTabs,
  collectSiteCapabilities,
  selectTabs,
  tabSendPreview,
} from "./tab-send.js";

// `graft tab send --to <remote>`: hand a local tab or tab group (plus the public site abilities
// and notes for its domains) to another Graft browser. Nothing secret leaves the machine: see
// tab-send.ts for the strict filtering and remote-tab-send.ts for the receiver's checks. The
// source tab is never closed here; it stays in local Chrome before and after the remote receipt.

export const TAB_SEND_HELP = `Usage: graft tab send --to <remote> [--tab <id>] [--group <id|title>] [--preview] [--json]

Sends the active tab (default), the tab with --tab <id>, or every tab in a group (--group <id or
title>) to a named remote Graft browser: http(s) URLs, titles and tab-group names plus the public
abilities and site notes for those domains. URLs are sanitized before preview/send: user name,
password, fragment, auth params and signed-URL query params are stripped. Forms, browser storage,
permissions and auto-run scripts are never read or sent; secret-named fields are dropped and
credential-looking text is redacted. --preview prints the sanitized tabs and abilities without
connecting to the remote. The local source tab stays open; success is reported only after the
remote daemon confirms receipt. Configure remotes with graft remote add <name> <url> [--token-env ENV]
or in remotes.json in Graft's data folder. The remote daemon opens the tabs in its Chrome and
saves the ability/note bundle in remote-inbox/.
See docs/remote-host.md for the always-on host templates and notification setup.`;

type Json = Record<string, unknown>;

async function sendTabs(host: DaemonHost, args: Args): Promise<number> {
  const to = flag(args, "to");
  if (!to) {
    process.stderr.write(TAB_SEND_HELP + "\n");
    return 2;
  }
  const collected = await collectLocalTabs(host);
  const tabId = flag(args, "tab");
  const group = flag(args, "group");
  const tabs = selectTabs(collected.tabs, collected.groups, {
    ...(tabId !== undefined ? { tab: tabId } : {}),
    ...(group !== undefined ? { group } : {}),
  });
  const sites = await collectSiteCapabilities(tabs);
  const from = process.env.HOSTNAME || "graft-cli";
  if (has(args, "preview")) {
    printPreview(args, to, tabSendPreview({ from, tabs, sites }));
    return 0;
  }
  const target = await resolveHostTarget(to, { dataDir: dataDirectory() });
  const body = buildTabSendBody({ from, tabs, sites });
  const requestId = randomUUID();
  const taskId = randomUUID();
  const remoteName = target.name ?? to;
  const summary = {
    tabs: tabs.length,
    abilities: sites.reduce((total, site) => total + site.abilities.length, 0),
    notes: sites.reduce((total, site) => total + site.notes.length, 0),
  };
  await appendRemoteTaskEvent({
    taskId,
    kind: "tab.send",
    phase: "intent",
    remote: remoteName,
    requestId,
    summary,
  });
  let remote: GraftClient | undefined;
  let sent = false;
  try {
    remote = await GraftClient.connect({
      endpoint: target.endpoint,
      token: target.token,
      invite: target.invite,
    });
    sent = true;
    // The remote receipt is required before reporting success; no source tab is closed here.
    const result = await remote.tabReceive({ ...body, requestId });
    await appendRemoteTaskEvent({
      taskId,
      kind: "tab.send",
      phase: "result",
      remote: remoteName,
      requestId,
      summary: {
        ...summary,
        ok: result.ok === true,
        opened: numeric(result.opened),
      },
    });
    reportSend(args, remoteName, tabs.length, result);
    return 0;
  } catch (error) {
    await recordTabSendFailure({ taskId, remoteName, requestId, summary, sent, error });
    throw error;
  } finally {
    remote?.close();
  }
}

function numeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

async function recordTabSendFailure(input: {
  taskId: string;
  remoteName: string;
  requestId: string;
  summary: Record<string, number>;
  sent: boolean;
  error: unknown;
}): Promise<void> {
  const definitive = !input.sent || input.error instanceof RemoteRefusalError;
  const errorText = definitive
    ? input.error instanceof Error
      ? input.error.message
      : String(input.error)
    : "No definitive remote receipt: the tabs may or may not have opened. " +
      "Check the remote browser and journal before retrying.";
  await appendRemoteTaskEvent({
    taskId: input.taskId,
    kind: "tab.send",
    phase: definitive ? "result" : "outcome-unknown",
    remote: input.remoteName,
    requestId: input.requestId,
    summary: { ...input.summary, ok: false },
    error: errorText,
  });
}

function printPreview(args: Args, to: string, preview: ReturnType<typeof tabSendPreview>): void {
  if (has(args, "json")) {
    process.stdout.write(JSON.stringify(preview, null, 2) + "\n");
    return;
  }
  process.stdout.write(
    `Preview for ${to}: ${preview.summary.tabs} tab(s), ${preview.summary.abilities} ` +
      `abilities, ${preview.summary.notes} notes.\n`,
  );
  for (const tab of preview.tabs) process.stdout.write(`- ${tab.url}\n`);
}

function reportSend(args: Args, remoteName: string, tabCount: number, result: Json): void {
  if (has(args, "json")) {
    process.stdout.write(JSON.stringify({ remote: remoteName, ...result }, null, 2) + "\n");
    return;
  }
  process.stdout.write(
    `Sent ${tabCount} tab(s) and ${String(result.abilities ?? 0)} abilities / ` +
      `${String(result.notes ?? 0)} notes to ${remoteName}; opened ${String(result.opened ?? 0)} tab(s).\n`,
  );
}

async function runTab(host: DaemonHost, args: Args): Promise<number> {
  if (args.positional[0] !== "send") {
    process.stderr.write(TAB_SEND_HELP + "\n");
    return 2;
  }
  return sendTabs(host, args);
}

export function tabCommand(host: DaemonHost): Command {
  return {
    name: "tab",
    group: "Browser",
    summary: "preview or send a tab or tab group to another Graft browser",
    help: TAB_SEND_HELP,
    run: (args) => runTab(host, args),
  };
}
