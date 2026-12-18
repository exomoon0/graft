// `graft tab send --to <remote>` lands here on the remote daemon: the request is validated against
// a strict schema, secret-named fields and credential-looking values are refused, http(s) tabs are
// opened in the remote Chrome, and the public ability/note bundle is saved to remote-inbox/.
// Each request id keeps one durable receipt carrying the checked-action receipt, the last verified
// step and any uncertain outcome, so a disconnect never replays a write blindly.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CheckedActionReceiptSchema,
  ContinuationStepSchema,
  CoreTabReceiveRequestSchema,
  CoreTabReceiveResultSchema,
  assertNoSealedSecrets,
  findForbiddenHandoffKeyPath,
  isForbiddenHandoffKey,
  isSensitiveUrlParam,
  scrubSecretText,
  scrubSecrets,
  type CheckedActionReceipt,
  type ContinuationStep,
  type ContinuationUncertain,
  type CoreTabReceiveRequest,
  type CoreTabReceiveResult,
  type RemoteActionRequest,
} from "@graft/protocol";
import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import { callExternalTool } from "./external-tools.js";
import { pin } from "./core-browsers.js";
import { sessionChatId } from "./site-browser.js";
import { profileAuthorizationError } from "./remote-profile-auth.js";
import type { McpBridge } from "./mcp-code-bridge.js";

const MAX_CODE_CHARS = 14_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRY_NOTE = "Inspect the result before retrying. The input may have been delivered.";

interface ReceiveContext {
  browser: BrowserControlService;
  directory: string;
  profile?: string;
  mcpBridge?: McpBridge;
}

interface OpenOutcome {
  opened: number;
  errors: string[];
}

interface ReceiptProgress {
  opened: number;
  total: number;
  lastVerifiedStep?: ContinuationStep;
  actionReceipt?: CheckedActionReceipt;
}

export function handleCoreTabReceive(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
  directory: string,
  mcpBridge?: McpBridge,
  allowedProfiles?: readonly string[],
): boolean {
  if (!candidate || typeof candidate !== "object") return false;
  const raw = candidate as Record<string, unknown>;
  if (raw.kind !== "core.tab.receive") return false;
  if (typeof raw.requestId !== "string" || !UUID.test(raw.requestId)) return true;
  const requestId = raw.requestId;
  const parsed = CoreTabReceiveRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    sendResult(socket, failure(requestId, schemaMessage(parsed.error.issues)));
    return true;
  }
  const refusal = refuseSecrets(parsed.data);
  if (refusal) {
    sendResult(socket, failure(requestId, refusal));
    return true;
  }
  const profileRefusal = profileAuthorizationError(allowedProfiles, parsed.data.profile);
  if (profileRefusal) {
    sendResult(socket, failure(requestId, profileRefusal));
    return true;
  }
  const context: ReceiveContext = {
    browser,
    directory,
    ...(parsed.data.profile ? { profile: parsed.data.profile } : {}),
    ...(mcpBridge ? { mcpBridge } : {}),
  };
  const key = `${directory}\u0000${requestId}`;
  let pending = inFlightReceive.get(key);
  if (!pending) {
    pending = receiveOnce(context, parsed.data);
    inFlightReceive.set(key, pending);
    void pending.then(
      () => {
        if (inFlightReceive.get(key) === pending) inFlightReceive.delete(key);
      },
      () => {
        if (inFlightReceive.get(key) === pending) inFlightReceive.delete(key);
      },
    );
  }
  void pending.then(
    (result) => sendResult(socket, result),
    (error: unknown) => sendResult(socket, failure(requestId, errorText(error))),
  );
  return true;
}

async function receiveOnce(
  context: ReceiveContext,
  request: CoreTabReceiveRequest,
): Promise<CoreTabReceiveResult> {
  const prior = await readReceipt(context.directory, request.requestId);
  if (prior?.state === "complete") {
    if ((prior.result.profile ?? undefined) !== (request.profile ?? undefined))
      return failure(
        request.requestId,
        "REQUEST_ID_CONFLICT: this request id was already used for a different destination profile.",
      );
    return prior.result;
  }
  if (prior?.state === "pending")
    return outcomeUnknown(
      request,
      prior.progress,
      (prior.profile ?? undefined) !== (request.profile ?? undefined)
        ? "this request id was already used for a different destination profile"
        : "a previous attempt with this request id may have run",
    );
  if (prior)
    return outcomeUnknown(request, undefined, "the previous receipt is unreadable", "ask_human");
  return receiveTabs(context, request);
}

function schemaMessage(issues: readonly { path: PropertyKey[]; message: string }[]): string {
  const detail = issues
    .slice(0, 4)
    .map((issue) => `${issue.path.map(String).join(".") || "request"}: ${issue.message}`)
    .join("; ");
  return `INVALID_INPUT: ${detail}`.slice(0, 2000);
}

function refuseSecrets(request: CoreTabReceiveRequest): string | undefined {
  const keyPath = findForbiddenHandoffKeyPath(request);
  if (keyPath) return `refused: forbidden field at ${keyPath}`;
  for (const [index, tab] of request.tabs.entries()) {
    const problem = tabUrlProblem(tab.url);
    if (problem) return `refused: tabs[${index}].url ${problem}`;
  }
  for (const [index, site] of request.sites.entries()) {
    for (const note of site.notes) {
      if (isForbiddenHandoffKey(note.key) || isSensitiveUrlParam(note.key))
        return `refused: sites[${index}].notes carries a secret-named key`;
    }
  }
  const continuationProblem = continuationUrlProblem(request);
  if (continuationProblem) return `refused: continuation ${continuationProblem}`;
  try {
    assertNoSealedSecrets(request, "tab handoff");
  } catch {
    return "refused: payload carries a credential-looking value";
  }
  return undefined;
}

function continuationUrlProblem(request: CoreTabReceiveRequest): string | undefined {
  const continuation = request.continuation;
  if (!continuation) return undefined;
  const tabs = [
    ...continuation.tabs,
    ...(continuation.groups ?? []).flatMap((group) => group.tabs),
  ];
  for (const tab of tabs) {
    if (!tab.expected?.url) continue;
    const problem = tabUrlProblem(tab.expected.url);
    if (problem) return `live tab expected URL ${problem}`;
  }
  return undefined;
}

function tabUrlProblem(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "is not a URL";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "is not http(s)";
  if (url.username || url.password) return "carries a user name or password";
  if (url.hash) return "carries a fragment";
  for (const key of url.searchParams.keys())
    if (isSensitiveUrlParam(key)) return "carries an auth or signed query parameter";
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep the raw text for the credential check below.
  }
  if (scrubSecretText(raw) !== raw || scrubSecretText(decoded) !== decoded)
    return "carries a credential-looking value";
  return undefined;
}

function failure(requestId: string, error: string): CoreTabReceiveResult {
  return {
    kind: "core.tab.receive.result",
    requestId,
    ok: false,
    opened: 0,
    tabs: 0,
    abilities: 0,
    notes: 0,
    error: errorText(error),
  };
}

function sendResult(socket: WebSocket, result: CoreTabReceiveResult): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  try {
    socket.send(JSON.stringify(CoreTabReceiveResultSchema.parse(result)));
  } catch {
    socket.send(
      JSON.stringify({
        kind: "core.tab.receive.result",
        requestId: result.requestId,
        ok: false,
        opened: 0,
        tabs: 0,
        abilities: 0,
        notes: 0,
        error: "INTERNAL",
      }),
    );
  }
}

/**
 * Durable per-request receipt ledger in remote-inbox/. A request id is executed at most once:
 * a completed receipt is replayed without touching the browser, and a pending receipt (the
 * daemon crashed mid-open) returns OUTCOME_UNKNOWN instead of blindly opening duplicate tabs.
 */
type ReceiptState =
  | { state: "complete"; result: CoreTabReceiveResult; profile?: string }
  | { state: "pending"; progress?: ReceiptProgress; profile?: string }
  | { state: "unknown" };

const inFlightReceive = new Map<string, Promise<CoreTabReceiveResult>>();

function receiptPath(directory: string, requestId: string): string {
  return join(directory, "remote-inbox", `${requestId}.receipt.json`);
}

function validProgress(value: unknown): ReceiptProgress | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.opened !== "number" ||
    !Number.isSafeInteger(raw.opened) ||
    raw.opened < 0 ||
    typeof raw.total !== "number" ||
    !Number.isSafeInteger(raw.total) ||
    raw.total < 0
  )
    return undefined;
  const step = ContinuationStepSchema.safeParse(raw.lastVerifiedStep);
  const receipt = CheckedActionReceiptSchema.safeParse(raw.actionReceipt);
  return {
    opened: raw.opened,
    total: raw.total,
    ...(step.success ? { lastVerifiedStep: step.data } : {}),
    ...(receipt.success ? { actionReceipt: receipt.data } : {}),
  };
}

function receiptProfile(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function receiptStateFrom(
  parsed: { state?: unknown; result?: unknown; progress?: unknown; profile?: unknown },
  requestId: string,
): ReceiptState {
  const profile = receiptProfile(parsed.profile);
  if (parsed.state === "pending") {
    const progress = validProgress(parsed.progress);
    return {
      state: "pending",
      ...(progress ? { progress } : {}),
      ...(profile ? { profile } : {}),
    };
  }
  if (parsed.state === "complete") {
    const result = CoreTabReceiveResultSchema.safeParse(parsed.result);
    if (result.success && result.data.requestId === requestId)
      return {
        state: "complete",
        result: result.data,
        ...(profile ? { profile } : {}),
      };
  }
  return { state: "unknown" };
}

async function readReceipt(
  directory: string,
  requestId: string,
): Promise<ReceiptState | undefined> {
  let text: string;
  try {
    text = await readFile(receiptPath(directory, requestId), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { state: "unknown" };
  }
  try {
    return receiptStateFrom(
      JSON.parse(text) as {
        state?: unknown;
        result?: unknown;
        progress?: unknown;
        profile?: unknown;
      },
      requestId,
    );
  } catch {
    // Fall through to fail closed: a corrupt receipt must not open the same tabs again.
    return { state: "unknown" };
  }
}

async function writeReceipt(
  directory: string,
  requestId: string,
  payload:
    | { state: "pending"; progress?: ReceiptProgress; profile?: string }
    | { state: "complete"; result: CoreTabReceiveResult; profile?: string },
): Promise<void> {
  const inbox = join(directory, "remote-inbox");
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  const target = receiptPath(directory, requestId);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, target);
}

function unknownPrior(
  request: CoreTabReceiveRequest,
  progress: ReceiptProgress | undefined,
): ContinuationStep | undefined {
  return progress?.lastVerifiedStep ?? request.continuation?.lastVerifiedStep;
}

function unknownStepId(
  action: RemoteActionRequest | undefined,
  prior: ContinuationStep | undefined,
): string {
  return action?.stepId ?? prior?.id ?? "remote-write";
}

function unknownPostcondition(
  action: RemoteActionRequest | undefined,
  prior: ContinuationStep | undefined,
): RemoteActionRequest["postcondition"] {
  return action?.postcondition ?? prior?.postcondition;
}

function unknownReceipt(
  progress: ReceiptProgress | undefined,
  prior: ContinuationStep | undefined,
): CheckedActionReceipt | undefined {
  return progress?.actionReceipt ?? prior?.receipt;
}

function unknownParts(
  request: CoreTabReceiveRequest,
  progress: ReceiptProgress | undefined,
): {
  prior: ContinuationStep | undefined;
  stepId: string;
  postcondition: RemoteActionRequest["postcondition"];
  receipt: CheckedActionReceipt | undefined;
} {
  const prior = unknownPrior(request, progress);
  return {
    prior,
    stepId: unknownStepId(request.action, prior),
    postcondition: unknownPostcondition(request.action, prior),
    receipt: unknownReceipt(progress, prior),
  };
}

function buildUncertain(input: {
  stepId: string;
  reason: string;
  next?: ContinuationUncertain["next"];
  postcondition?: RemoteActionRequest["postcondition"];
  receipt?: CheckedActionReceipt;
}): ContinuationUncertain {
  const postcondition = input.postcondition;
  return {
    outcome: "outcome-unknown",
    stepId: input.stepId,
    reason: input.reason.slice(0, 300),
    next: input.next ?? (postcondition ? "inspect_postcondition" : "ask_human"),
    at: new Date().toISOString(),
    ...(input.receipt ? { receipt: input.receipt } : {}),
    ...(postcondition ? { postcondition } : {}),
  };
}

function outcomeUnknown(
  request: CoreTabReceiveRequest,
  progress: ReceiptProgress | undefined,
  reason: string,
  next?: ContinuationUncertain["next"],
): CoreTabReceiveResult {
  const parts = unknownParts(request, progress);
  const uncertain = buildUncertain({
    stepId: parts.stepId,
    reason,
    ...(next ? { next } : {}),
    ...(parts.postcondition ? { postcondition: parts.postcondition } : {}),
    ...(parts.receipt ? { receipt: parts.receipt } : {}),
  });
  return {
    ...failure(
      request.requestId,
      "OUTCOME_UNKNOWN: a previous attempt with this request id may already have run; " +
        "inspect the postcondition or ask the human before retrying with a new request.",
    ),
    opened: progress?.opened ?? 0,
    tabs: progress?.total ?? request.tabs.length,
    ...(request.profile ? { profile: request.profile } : {}),
    ...(parts.receipt ? { actionReceipt: parts.receipt } : {}),
    ...(parts.prior ? { lastVerifiedStep: parts.prior } : {}),
    uncertain,
  };
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecretText(message).slice(0, 2000);
}

function actionMeta(request: CoreTabReceiveRequest): {
  action: RemoteActionRequest;
  stepId: string;
  kind: "open" | "write" | "submit";
  idempotent: boolean;
} {
  const action =
    request.action ??
    ({
      stepId: "open-tabs",
      kind: "open",
      idempotent: true,
    } satisfies RemoteActionRequest);
  return {
    action,
    stepId: action.stepId,
    kind: action.kind,
    idempotent: action.idempotent,
  };
}

function makeActionReceipt(
  meta: { action: RemoteActionRequest; stepId: string; kind: string; idempotent: boolean },
  opened: number,
  total: number,
  failed: boolean,
): CheckedActionReceipt {
  const postcondition = meta.action.postcondition;
  const verification = postcondition
    ? failed
      ? "unknown"
      : "not_observed"
    : failed
      ? "unknown"
      : "not_requested";
  return {
    effect: failed || opened !== total ? "unverifiable" : "confirmed",
    outcome: opened > 0 ? "changed" : "unknown",
    verification,
    ...(failed || postcondition ? { next: RETRY_NOTE } : {}),
  };
}

function makeStep(
  meta: {
    action: RemoteActionRequest;
    stepId: string;
    kind: "open" | "write" | "submit";
    idempotent: boolean;
  },
  status: ContinuationStep["status"],
  receipt: CheckedActionReceipt,
): ContinuationStep {
  return {
    id: meta.stepId,
    action: meta.kind === "open" ? "write" : meta.kind,
    idempotent: meta.idempotent,
    status,
    receipt,
    ...(meta.action.postcondition ? { postcondition: meta.action.postcondition } : {}),
    at: new Date().toISOString(),
  };
}

async function writeProgress(
  context: ReceiveContext,
  requestId: string,
  meta: ReturnType<typeof actionMeta>,
  opened: number,
  total: number,
): Promise<void> {
  const receipt = makeActionReceipt(meta, opened, total, opened !== total);
  const step = makeStep(meta, opened === total ? "verified" : "unverified", receipt);
  await writeReceipt(context.directory, requestId, {
    state: "pending",
    ...(context.profile ? { profile: context.profile } : {}),
    progress: { opened, total, lastVerifiedStep: step, actionReceipt: receipt },
  });
}

function failedUncertain(
  meta: ReturnType<typeof actionMeta>,
  receipt: CheckedActionReceipt,
  errors: readonly string[],
): ContinuationUncertain {
  const postcondition = meta.action.postcondition;
  const reason = errors.join("; ") || "the remote browser did not confirm every tab";
  return buildUncertain({
    stepId: meta.stepId,
    reason,
    receipt,
    ...(postcondition
      ? { postcondition, next: "inspect_postcondition" as const }
      : { next: "ask_human" as const }),
  });
}

function buildReceiveResult(input: {
  request: CoreTabReceiveRequest;
  meta: ReturnType<typeof actionMeta>;
  outcome: OpenOutcome;
  priorStep: ContinuationStep | undefined;
  abilities: number;
  notes: number;
}): CoreTabReceiveResult {
  const { request, meta, outcome, priorStep } = input;
  const failed = outcome.errors.length > 0 || outcome.opened !== request.tabs.length;
  const actionReceipt = makeActionReceipt(meta, outcome.opened, request.tabs.length, failed);
  const currentStep = makeStep(meta, failed ? "unverified" : "verified", actionReceipt);
  const uncertain = failed ? failedUncertain(meta, actionReceipt, outcome.errors) : undefined;
  const lastVerifiedStep = failed ? (priorStep ?? currentStep) : currentStep;
  const error = outcome.errors.length ? outcome.errors.join("; ").slice(0, 2000) : undefined;
  return {
    kind: "core.tab.receive.result",
    requestId: request.requestId,
    ok: !failed,
    opened: outcome.opened,
    tabs: request.tabs.length,
    abilities: input.abilities,
    notes: input.notes,
    ...(request.profile ? { profile: request.profile } : {}),
    actionReceipt,
    lastVerifiedStep,
    ...(uncertain ? { uncertain } : {}),
    ...(error ? { error } : {}),
  };
}

async function receiveTabs(
  context: ReceiveContext,
  request: CoreTabReceiveRequest,
): Promise<CoreTabReceiveResult> {
  const clean = scrubSecrets(request);
  if (clean.profile) {
    try {
      await pin(
        context.browser,
        context.directory,
        sessionChatId("external", "remote-tab-receive"),
        clean.profile,
      );
    } catch (error) {
      return failure(clean.requestId, `PROFILE_UNAVAILABLE: ${errorText(error)}`);
    }
  }
  await saveInbox(context.directory, clean);
  const meta = actionMeta(clean);
  const priorStep = clean.continuation?.lastVerifiedStep;
  const initialProgress: ReceiptProgress = {
    opened: 0,
    total: clean.tabs.length,
    ...(priorStep ? { lastVerifiedStep: priorStep } : {}),
  };
  await writeReceipt(context.directory, clean.requestId, {
    state: "pending",
    ...(clean.profile ? { profile: clean.profile } : {}),
    progress: initialProgress,
  });
  const outcome = await openTabs(
    context,
    clean.tabs.map((tab) => tab.url),
    (opened) => writeProgress(context, clean.requestId, meta, opened, clean.tabs.length),
  );
  const abilities = clean.sites.reduce((total, site) => total + site.abilities.length, 0);
  const notes = clean.sites.reduce((total, site) => total + site.notes.length, 0);
  const result = buildReceiveResult({
    request: clean,
    meta,
    outcome,
    priorStep,
    abilities,
    notes,
  });
  await writeReceipt(context.directory, clean.requestId, {
    state: "complete",
    ...(clean.profile ? { profile: clean.profile } : {}),
    result,
  });
  return result;
}

async function saveInbox(directory: string, request: CoreTabReceiveRequest): Promise<void> {
  const inbox = join(directory, "remote-inbox");
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  const target = join(inbox, `${request.requestId}.json`);
  const temporary = `${target}.${process.pid}.tmp`;
  const bundle = {
    version: 1,
    receivedAt: new Date().toISOString(),
    from: request.from ?? null,
    tabs: request.tabs,
    sites: request.sites,
    ...(request.action ? { action: request.action } : {}),
    ...(request.continuation ? { continuation: request.continuation } : {}),
  };
  await writeFile(temporary, JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, target);
}

function openTabs(
  context: ReceiveContext,
  urls: readonly string[],
  onProgress?: (opened: number) => Promise<void>,
): Promise<OpenOutcome> {
  if (!urls.length) return Promise.resolve({ opened: 0, errors: [] });
  return openChunks(context, chunkUrls(urls), onProgress);
}

interface ChunkOutcome {
  opened: number;
  errors: string[];
  fatal: boolean;
}

async function runChunk(context: ReceiveContext, chunk: readonly string[]): Promise<ChunkOutcome> {
  const result = await callExternalTool(
    {
      browser: context.browser,
      dataDirectory: context.directory,
      ...(context.mcpBridge ? { mcpBridge: context.mcpBridge } : {}),
    },
    "browser_code",
    "remote-tab-receive",
    { code: openTabsCode(chunk), timeoutMs: 120_000 },
  );
  const text = result.content
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .join("");
  if (result.isError)
    return { opened: 0, errors: [errorText(text || "opening tabs failed")], fatal: true };
  const value = (result.value ?? parseValue(text)) as
    { opened?: unknown; errors?: unknown } | undefined;
  const count = Array.isArray(value?.opened) ? value.opened.length : 0;
  const errors = Array.isArray(value?.errors) ? value.errors.map((item) => errorText(item)) : [];
  if (count === 0 && !Array.isArray(value?.errors))
    errors.push("the remote browser did not report opened tabs");
  return { opened: count, errors, fatal: false };
}

async function openChunks(
  context: ReceiveContext,
  chunks: readonly string[][],
  onProgress?: (opened: number) => Promise<void>,
): Promise<OpenOutcome> {
  let opened = 0;
  const errors: string[] = [];
  for (const chunk of chunks) {
    const outcome = await runChunk(context, chunk);
    opened += outcome.opened;
    errors.push(...outcome.errors);
    await onProgress?.(opened).catch(() => undefined);
    if (outcome.fatal) break;
  }
  return { opened, errors: errors.slice(0, 10) };
}

function parseValue(text: string): unknown {
  try {
    const parsed = JSON.parse(text) as { value?: unknown };
    return parsed && typeof parsed === "object" ? parsed.value : undefined;
  } catch {
    return undefined;
  }
}

function chunkUrls(urls: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const url of urls) {
    const next = JSON.stringify(url).length + 2;
    if (current.length && size + next > MAX_CODE_CHARS) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(url);
    size += next;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function openTabsCode(urls: readonly string[]): string {
  return `const urls = ${JSON.stringify(urls)};
const opened = [];
const errors = [];
for (const url of urls) {
  try {
    await browser.openTab(url, { newTab: true, quiet: true, present: false });
    opened.push(url);
  } catch (error) {
    errors.push(String((error && error.message) || error).slice(0, 160));
  }
}
return { opened, errors };`;
}
