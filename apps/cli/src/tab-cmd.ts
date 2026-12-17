import { randomUUID } from "node:crypto";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  CheckedActionReceiptSchema,
  ContinuationStepSchema,
  ContinuationUncertainSchema,
  type CheckedActionReceipt,
  type ContinuationStep,
  type ContinuationUncertain,
} from "@graft/protocol";
import {
  GraftClient,
  RemoteOutcomeUnknownError,
  RemoteRefusalError,
  dataDirectory,
} from "./client.js";
import type { DaemonHost } from "./host.js";
import { resolveHostTarget } from "./remotes.js";
import {
  appendRemoteTaskEvent,
  assertRemoteReplayAllowed,
  readRemoteTaskJournal,
} from "./remote-task-journal.js";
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

export const TAB_SEND_HELP = `Usage: graft tab send --to <remote> [--tab <id>] [--group <id|title>] [--request-id <uuid>] [--outcome-checked] [--preview] [--json]

Sends the active tab (default), the tab with --tab <id>, or every tab in a group (--group <id or
title>) to a named remote Graft browser: http(s) URLs, titles and tab-group names plus the public
abilities and site notes for those domains. URLs are sanitized before preview/send: user name,
password, fragment, auth params and signed-URL query params are stripped. Forms, browser storage,
permissions and auto-run scripts are never read or sent; secret-named fields are dropped and
credential-looking text is redacted. --preview prints the sanitized tabs and abilities without
connecting to the remote. The local source tab stays open; success is reported only after the
remote daemon confirms receipt. Configure remotes with graft remote add <name> <url> [--token-env ENV]
or in remotes.json in Graft's data folder. The remote daemon opens the tabs in its Chrome and
saves the ability/note bundle in remote-inbox/. A disconnect or pending receipt is recorded as
outcome-unknown in the task journal; inspect the remote browser or ask the human before retrying.
Reuse --request-id for an idempotent receipt replay, or pass --outcome-checked after inspecting.
See docs/remote-host.md for the always-on host templates and notification setup.`;

type Json = Record<string, unknown>;

function requestIdFlag(args: Args): string | undefined {
  if (!has(args, "request-id")) return undefined;
  const value = flag(args, "request-id");
  if (!value || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
    throw new Error("--request-id needs a UUID from a previous journal entry.");
  return value;
}

function journalDetails(source: Record<string, unknown>): {
  actionReceipt?: CheckedActionReceipt;
  lastVerifiedStep?: ContinuationStep;
  uncertain?: ContinuationUncertain;
} {
  const receipt = CheckedActionReceiptSchema.safeParse(source.actionReceipt);
  const step = ContinuationStepSchema.safeParse(source.lastVerifiedStep);
  const uncertain = ContinuationUncertainSchema.safeParse(source.uncertain);
  return {
    ...(receipt.success ? { actionReceipt: receipt.data } : {}),
    ...(step.success ? { lastVerifiedStep: step.data } : {}),
    ...(uncertain.success ? { uncertain: uncertain.data } : {}),
  };
}

function selectionOptions(args: Args): { tab?: string; group?: string } {
  const tabId = flag(args, "tab");
  const group = flag(args, "group");
  return {
    ...(tabId !== undefined ? { tab: tabId } : {}),
    ...(group !== undefined ? { group } : {}),
  };
}

function requestIdentity(
  args: Args,
  entries: Awaited<ReturnType<typeof readRemoteTaskJournal>>,
  remoteName: string,
): { requestId: string; taskId: string } {
  const supplied = requestIdFlag(args);
  const requestId = supplied ?? randomUUID();
  assertRemoteReplayAllowed({
    entries,
    remote: remoteName,
    ...(supplied ? { requestId: supplied } : {}),
    ...(has(args, "outcome-checked") ? { outcomeChecked: true } : {}),
  });
  const priorTask = entries.find((entry) => entry.requestId === requestId);
  return { requestId, taskId: priorTask?.taskId ?? randomUUID() };
}

async function recordSendResult(input: {
  taskId: string;
  remoteName: string;
  requestId: string;
  host: string;
  summary: Record<string, number>;
  result: Json;
}): Promise<void> {
  await appendRemoteTaskEvent({
    taskId: input.taskId,
    kind: "tab.send",
    phase: "result",
    remote: input.remoteName,
    requestId: input.requestId,
    host: input.host,
    summary: {
      ...input.summary,
      ok: input.result.ok === true,
      opened: numeric(input.result.opened),
    },
    ...journalDetails(input.result),
  });
}

async function sendTabs(host: DaemonHost, args: Args): Promise<number> {
  const to = flag(args, "to");
  if (!to) {
    process.stderr.write(TAB_SEND_HELP + "\n");
    return 2;
  }
  const collected = await collectLocalTabs(host);
  const tabs = selectTabs(collected.tabs, collected.groups, selectionOptions(args));
  const sites = await collectSiteCapabilities(tabs);
  const from = process.env.HOSTNAME || "graft-cli";
  if (has(args, "preview")) {
    printPreview(args, to, tabSendPreview({ from, tabs, sites }));
    return 0;
  }
  const target = await resolveHostTarget(to, { dataDir: dataDirectory() });
  const body = buildTabSendBody({ from, tabs, sites });
  const remoteName = target.name ?? to;
  const entries = await readRemoteTaskJournal(200, dataDirectory());
  const { requestId, taskId } = requestIdentity(args, entries, remoteName);
  const priorStep = [...entries]
    .reverse()
    .find((entry) => entry.taskId === taskId && entry.lastVerifiedStep)?.lastVerifiedStep;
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
    host: from,
    summary,
    ...(priorStep ? { lastVerifiedStep: priorStep } : {}),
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
    await recordSendResult({ taskId, remoteName, requestId, host: from, summary, result });
    reportSend(args, remoteName, tabs.length, result);
    return 0;
  } catch (error) {
    await recordTabSendFailure({
      taskId,
      remoteName,
      requestId,
      host: from,
      summary,
      sent,
      error,
      ...(priorStep ? { priorStep } : {}),
    });
    throw error;
  } finally {
    remote?.close();
  }
}

function numeric(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function failureDetails(error: unknown): {
  message: string;
  details: ReturnType<typeof journalDetails>;
  outcomeUnknown: boolean;
  definitive: boolean;
  errorText: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  const details =
    error instanceof RemoteOutcomeUnknownError
      ? journalDetails(error.details as Record<string, unknown>)
      : {};
  const outcomeUnknown =
    error instanceof RemoteOutcomeUnknownError || /OUTCOME_UNKNOWN/.test(message);
  const definitive = error instanceof RemoteRefusalError && !outcomeUnknown;
  const errorText = outcomeUnknown
    ? message
    : "No definitive remote receipt: the tabs may or may not have opened. " +
      "Inspect the remote browser or ask the human before retrying.";
  return { message, details, outcomeUnknown, definitive, errorText };
}

function failureUncertain(
  details: ReturnType<typeof journalDetails>,
  errorText: string,
): ContinuationUncertain {
  const postcondition = details.lastVerifiedStep?.postcondition;
  return {
    outcome: "outcome-unknown",
    stepId: details.lastVerifiedStep?.id ?? "open-tabs",
    reason: errorText.slice(0, 300),
    next: postcondition ? "inspect_postcondition" : "ask_human",
    at: new Date().toISOString(),
    ...(postcondition ? { postcondition } : {}),
  };
}

async function recordTabSendFailure(input: {
  taskId: string;
  remoteName: string;
  requestId: string;
  host: string;
  summary: Record<string, number>;
  sent: boolean;
  error: unknown;
  priorStep?: ContinuationStep;
}): Promise<void> {
  const failure = failureDetails(input.error);
  const details = {
    ...failure.details,
    ...(failure.details.lastVerifiedStep || !input.priorStep
      ? {}
      : { lastVerifiedStep: input.priorStep }),
  };
  const definitive = !input.sent || failure.definitive;
  const errorText =
    input.sent && !failure.outcomeUnknown && !failure.definitive
      ? failure.errorText
      : failure.message;
  const uncertain: ContinuationUncertain | undefined =
    definitive || details.uncertain ? undefined : failureUncertain(details, errorText);
  await appendRemoteTaskEvent({
    taskId: input.taskId,
    kind: "tab.send",
    phase: definitive ? "result" : "outcome-unknown",
    remote: input.remoteName,
    requestId: input.requestId,
    host: input.host,
    summary: { ...input.summary, ok: false },
    error: errorText,
    ...details,
    ...(uncertain ? { uncertain } : {}),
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
