import { randomUUID } from "node:crypto";
import { flag, has, type Args } from "browserkit/dist/args.js";
import type { Command } from "browserkit/dist/usage.js";
import {
  CheckedActionReceiptSchema,
  ContinuationStepSchema,
  ContinuationUncertainSchema,
  buildExecutionReceipt,
  executionReceiptStatus,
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
import { resolveHostTarget, resolveRemoteProfile } from "./remotes.js";
import {
  assertRemoteReplayAllowedIndex,
  completeRemoteTask,
  findRemoteTaskOperation,
  markRemoteTaskDispatched,
  prepareRemoteTask,
  priorVerifiedStepForTask,
  readRemoteTaskIndex,
  reconcileRemoteTasks,
  type RemoteTaskIndex,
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

export const TAB_SEND_HELP = `Usage: graft tab send --to <remote> [--browser <profile>] [--tab <id>] [--group <id|title>] [--request-id <uuid>] [--outcome-checked] [--preview] [--json]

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
  index: RemoteTaskIndex,
  remoteName: string,
): { requestId: string; taskId: string } {
  const supplied = requestIdFlag(args);
  const requestId = supplied ?? randomUUID();
  assertRemoteReplayAllowedIndex({
    index,
    remote: remoteName,
    ...(supplied ? { requestId: supplied } : {}),
    ...(has(args, "outcome-checked") ? { outcomeChecked: true } : {}),
  });
  const priorTask = findRemoteTaskOperation(index, requestId);
  return { requestId, taskId: priorTask?.taskId ?? randomUUID() };
}

async function recordSendResult(input: {
  taskId: string;
  remoteName: string;
  requestId: string;
  host: string;
  profile?: string;
  summary: Record<string, number>;
  result: Json;
}): Promise<void> {
  const details = journalDetails(input.result);
  const receiptStatus = executionReceiptStatus({
    ok: input.result.ok === true,
    ...(typeof input.result.error === "string" ? { error: input.result.error } : {}),
    ...(details.actionReceipt ? { actionReceipt: details.actionReceipt } : {}),
    ...(details.uncertain ? { uncertain: details.uncertain } : {}),
  });
  await completeRemoteTask(
    {
      taskId: input.taskId,
      kind: "tab.send",
      phase: "result",
      remote: input.remoteName,
      requestId: input.requestId,
      host: input.host,
      ...(input.profile ? { profile: { id: input.profile } } : {}),
      summary: {
        ...input.summary,
        ok: input.result.ok === true,
        opened: numeric(input.result.opened),
      },
      ...details,
      receiptStatus,
    },
    receiptStatus === "verified" ? "confirmed" : "outcome_unknown",
  );
}

async function sendDestination(args: Args, to: string) {
  const target = await resolveHostTarget(to, { dataDir: dataDirectory() });
  return { target, destinationProfile: resolveRemoteProfile(target, flag(args, "browser")) };
}

async function sendTabs(host: DaemonHost, args: Args): Promise<number> {
  const to = flag(args, "to");
  if (!to) {
    process.stderr.write(TAB_SEND_HELP + "\n");
    return 2;
  }
  const destination = has(args, "preview") ? undefined : await sendDestination(args, to);
  const collected = await collectLocalTabs(host);
  const tabs = selectTabs(collected.tabs, collected.groups, selectionOptions(args));
  const sites = await collectSiteCapabilities(tabs);
  const from = process.env.HOSTNAME || "graft-cli";
  if (!destination) {
    printPreview(args, to, tabSendPreview({ from, tabs, sites }));
    return 0;
  }
  const { target, destinationProfile } = destination;
  const body = buildTabSendBody({
    from,
    tabs,
    sites,
    ...(destinationProfile ? { profile: destinationProfile } : {}),
  });
  const remoteName = target.name ?? to;
  const index = await prepareSendIndex(args, remoteName);
  const { requestId, taskId } = requestIdentity(args, index, remoteName);
  const priorStep = priorVerifiedStepForTask(index, taskId);
  const summary = {
    tabs: tabs.length,
    abilities: sites.reduce((total, site) => total + site.abilities.length, 0),
    notes: sites.reduce((total, site) => total + site.notes.length, 0),
  };
  const eventBase = {
    taskId,
    kind: "tab.send" as const,
    remote: remoteName,
    requestId,
    host: from,
    ...(destinationProfile ? { profile: { id: destinationProfile } } : {}),
    summary,
  };
  await prepareRemoteTask(
    {
      ...eventBase,
      phase: "intent",
      ...(priorStep ? { lastVerifiedStep: priorStep } : {}),
    },
    dataDirectory(),
  );
  return dispatchRemoteSend({
    args,
    target,
    body,
    remoteName,
    from,
    tabsCount: tabs.length,
    summary,
    taskId,
    requestId,
    eventBase,
    ...(destinationProfile ? { destinationProfile } : {}),
    ...(priorStep ? { priorStep } : {}),
  });
}

async function prepareSendIndex(args: Args, remoteName: string) {
  let index = await readRemoteTaskIndex(dataDirectory());
  if (has(args, "outcome-checked")) {
    await reconcileRemoteTasks(
      remoteName,
      dataDirectory(),
      "outcome inspected via --outcome-checked",
    );
    index = await readRemoteTaskIndex(dataDirectory());
  }
  return index;
}

function printJsonFailure(args: Args, remoteName: string, requestId: string, error: unknown): void {
  if (!has(args, "json")) return;
  const failure = failureDetails(error);
  const receipt = buildExecutionReceipt({
    executionId: requestId,
    operation: "tab.send",
    surface: "cli",
    guarantee: "durable_boundary",
    ok: false,
    error: failure.message,
    reason: failure.errorText,
  });
  process.stdout.write(
    JSON.stringify(
      { ok: false, remote: remoteName, requestId, receipt, error: failure.message },
      null,
      2,
    ) + "\n",
  );
}

async function dispatchRemoteSend(input: {
  args: Args;
  target: Awaited<ReturnType<typeof resolveHostTarget>>;
  body: ReturnType<typeof buildTabSendBody>;
  remoteName: string;
  from: string;
  destinationProfile?: string;
  tabsCount: number;
  summary: Record<string, number>;
  taskId: string;
  requestId: string;
  eventBase: Omit<Parameters<typeof prepareRemoteTask>[0], "phase" | "lastVerifiedStep">;
  priorStep?: ContinuationStep;
}): Promise<number> {
  let remote: GraftClient | undefined;
  let sent = false;
  try {
    remote = await GraftClient.connect({
      endpoint: input.target.endpoint,
      token: input.target.token,
      invite: input.target.invite,
    });
    await markRemoteTaskDispatched({ ...input.eventBase, phase: "dispatched" }, dataDirectory());
    sent = true;
    // The remote receipt is required before reporting success; no source tab is closed here.
    const result = await remote.tabReceive({ ...input.body, requestId: input.requestId });
    await recordSendResult({
      taskId: input.taskId,
      remoteName: input.remoteName,
      requestId: input.requestId,
      host: input.from,
      ...(input.destinationProfile ? { profile: input.destinationProfile } : {}),
      summary: input.summary,
      result,
    });
    reportSend(input.args, input.remoteName, input.tabsCount, result, input.requestId);
    return 0;
  } catch (error) {
    await recordTabSendFailure({
      taskId: input.taskId,
      remoteName: input.remoteName,
      requestId: input.requestId,
      host: input.from,
      ...(input.destinationProfile ? { profile: input.destinationProfile } : {}),
      summary: input.summary,
      sent,
      error,
      ...(input.priorStep ? { priorStep: input.priorStep } : {}),
    });
    printJsonFailure(input.args, input.remoteName, input.requestId, error);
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

function failureOutcome(
  failure: ReturnType<typeof failureDetails>,
  sent: boolean,
  priorStep: ContinuationStep | undefined,
): {
  details: ReturnType<typeof journalDetails>;
  definitive: boolean;
  errorText: string;
  uncertain: ContinuationUncertain | undefined;
} {
  const details = {
    ...failure.details,
    ...(failure.details.lastVerifiedStep || !priorStep ? {} : { lastVerifiedStep: priorStep }),
  };
  const definitive = !sent || failure.definitive;
  const errorText =
    sent && !failure.outcomeUnknown && !failure.definitive ? failure.errorText : failure.message;
  const uncertain =
    definitive || details.uncertain ? undefined : failureUncertain(details, errorText);
  return { details, definitive, errorText, uncertain };
}

async function recordTabSendFailure(input: {
  taskId: string;
  remoteName: string;
  requestId: string;
  host: string;
  profile?: string;
  summary: Record<string, number>;
  sent: boolean;
  error: unknown;
  priorStep?: ContinuationStep;
}): Promise<void> {
  const failure = failureDetails(input.error);
  const outcome = failureOutcome(failure, input.sent, input.priorStep);
  await completeRemoteTask(
    {
      taskId: input.taskId,
      kind: "tab.send",
      phase: outcome.definitive ? "result" : "outcome-unknown",
      remote: input.remoteName,
      requestId: input.requestId,
      host: input.host,
      ...(input.profile ? { profile: { id: input.profile } } : {}),
      summary: { ...input.summary, ok: false },
      error: outcome.errorText,
      ...outcome.details,
      ...(outcome.uncertain ? { uncertain: outcome.uncertain } : {}),
      receiptStatus: outcome.definitive ? "failed" : "outcome_unknown",
    },
    outcome.definitive ? "failed_before_dispatch" : "outcome_unknown",
  );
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

function reportSend(
  args: Args,
  remoteName: string,
  tabCount: number,
  result: Json,
  requestId: string,
): void {
  if (has(args, "json")) {
    const receipt = buildExecutionReceipt({
      executionId: requestId,
      operation: "tab.send",
      surface: "cli",
      guarantee: "durable_boundary",
      ok: result.ok === true,
      ...(typeof result.error === "string" ? { error: result.error } : {}),
      ...journalDetails(result),
    });
    process.stdout.write(
      JSON.stringify({ remote: remoteName, ...result, receipt }, null, 2) + "\n",
    );
    return;
  }
  process.stdout.write(
    `Sent ${tabCount} tab(s) and ${String(result.abilities ?? 0)} abilities / ` +
      `${String(result.notes ?? 0)} notes to ${remoteName}; opened ${String(result.opened ?? 0)} tab(s).\n`,
  );
}

export const TAB_KEEP_HELP = `Usage: graft tab keep <live|throttled|frozen> [--tab <id>] [--json]

Sets the background keepalive mode for a tab:
  live       keep the tab active and prevent Chrome background throttling
  throttled  restore default Chrome background throttling (default)
  frozen     explicitly freeze an idle background tab`;

const TAB_KEEP_MODES = new Set(["live", "throttled", "frozen"]);

async function resolveKeepTabId(host: DaemonHost, args: Args): Promise<number | undefined> {
  const tabFlag = flag(args, "tab");
  if (tabFlag !== undefined) {
    const parsed = Number(tabFlag);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      process.stderr.write(`Invalid --tab id: ${tabFlag}\n`);
      return undefined;
    }
    return parsed;
  }
  const collected = await collectLocalTabs(host);
  const active =
    collected.tabs.find((tab) => tab.active && tab.id !== undefined) ??
    collected.tabs.find((tab) => tab.id !== undefined);
  if (active?.id === undefined) {
    process.stderr.write("No active tab found; pass --tab <id>.\n");
    return undefined;
  }
  return active.id;
}

async function applyKeepLifecycle(
  host: DaemonHost,
  tabId: number,
  lifecycleState: "active" | "frozen" | undefined,
): Promise<boolean> {
  if (!lifecycleState) return true;
  const code = `const tab = await browser.attachTab(${tabId}); const page = browser.page(tab); await page.cdp('Page.setWebLifecycleState', { state: ${JSON.stringify(lifecycleState)} }); return { ok: true };`;
  const reply = await host.runInBrowser(code, { session: "tab-keep" }).catch(() => undefined);
  return Boolean(reply);
}

async function keepTab(host: DaemonHost, args: Args): Promise<number> {
  const rawMode = String(args.positional[1] ?? "")
    .trim()
    .toLowerCase();
  if (!TAB_KEEP_MODES.has(rawMode)) {
    process.stderr.write(TAB_KEEP_HELP + "\n");
    return 2;
  }
  const mode = rawMode as "live" | "throttled" | "frozen";
  const tabId = await resolveKeepTabId(host, args);
  if (tabId === undefined) return flag(args, "tab") !== undefined ? 2 : 1;
  const lifecycleState = mode === "live" ? "active" : mode === "frozen" ? "frozen" : undefined;
  const applied = await applyKeepLifecycle(host, tabId, lifecycleState);
  const result = {
    ok: true,
    tabId,
    mode,
    applied,
    ...(lifecycleState ? { lifecycleState } : {}),
  };
  if (has(args, "json")) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    process.stdout.write(`Tab ${tabId} keepalive mode: ${mode}\n`);
  }
  return 0;
}

async function runTab(host: DaemonHost, args: Args): Promise<number> {
  if (args.positional[0] === "keep") return keepTab(host, args);
  if (args.positional[0] !== "send") {
    process.stderr.write(TAB_SEND_HELP + "\n\n" + TAB_KEEP_HELP + "\n");
    return 2;
  }
  return sendTabs(host, args);
}

export function tabCommand(host: DaemonHost): Command {
  return {
    name: "tab",
    group: "Browser",
    summary: "preview/send tabs to another Graft browser, or set tab keepalive mode",
    help: `${TAB_SEND_HELP}\n\n${TAB_KEEP_HELP}`,
    run: (args) => runTab(host, args),
  };
}
