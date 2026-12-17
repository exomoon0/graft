// `graft tab send --to <remote>` lands here on the remote daemon: the request is validated against
// a strict schema, secret-named fields and credential-looking values are refused, http(s) tabs are
// opened in the remote Chrome, and the public ability/note bundle is saved to remote-inbox/.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CoreTabReceiveRequestSchema,
  CoreTabReceiveResultSchema,
  assertNoSealedSecrets,
  findForbiddenHandoffKeyPath,
  isForbiddenHandoffKey,
  isSensitiveUrlParam,
  scrubSecretText,
  scrubSecrets,
  type CoreTabReceiveRequest,
  type CoreTabReceiveResult,
} from "@graft/protocol";
import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import { callExternalTool } from "./external-tools.js";
import type { McpBridge } from "./mcp-code-bridge.js";

const MAX_CODE_CHARS = 14_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ReceiveContext {
  browser: BrowserControlService;
  directory: string;
  mcpBridge?: McpBridge;
}

interface OpenOutcome {
  opened: number;
  errors: string[];
}

export function handleCoreTabReceive(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
  directory: string,
  mcpBridge?: McpBridge,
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
  const context: ReceiveContext = {
    browser,
    directory,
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
  if (prior?.state === "complete") return prior.result;
  if (prior) return outcomeUnknown(request.requestId);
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
  try {
    assertNoSealedSecrets(request, "tab handoff");
  } catch {
    return "refused: payload carries a credential-looking value";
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
  { state: "complete"; result: CoreTabReceiveResult } | { state: "pending" } | { state: "unknown" };

const inFlightReceive = new Map<string, Promise<CoreTabReceiveResult>>();

function receiptPath(directory: string, requestId: string): string {
  return join(directory, "remote-inbox", `${requestId}.receipt.json`);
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
    const parsed = JSON.parse(text) as { state?: unknown; result?: unknown };
    if (parsed.state === "pending") return { state: "pending" };
    if (parsed.state === "complete") {
      const result = CoreTabReceiveResultSchema.safeParse(parsed.result);
      if (result.success && result.data.requestId === requestId)
        return { state: "complete", result: result.data };
    }
  } catch {
    // Fall through to fail closed: a corrupt receipt must not open the same tabs again.
  }
  return { state: "unknown" };
}

async function writeReceipt(
  directory: string,
  requestId: string,
  payload: { state: "pending" } | { state: "complete"; result: CoreTabReceiveResult },
): Promise<void> {
  const inbox = join(directory, "remote-inbox");
  await mkdir(inbox, { recursive: true, mode: 0o700 });
  const target = receiptPath(directory, requestId);
  const temporary = `${target}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, target);
}

function outcomeUnknown(requestId: string): CoreTabReceiveResult {
  return failure(
    requestId,
    "OUTCOME_UNKNOWN: a previous attempt with this request id may already have opened tabs; " +
      "inspect the remote browser before retrying with a new request.",
  );
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrubSecretText(message).slice(0, 2000);
}

async function receiveTabs(
  context: ReceiveContext,
  request: CoreTabReceiveRequest,
): Promise<CoreTabReceiveResult> {
  const clean = scrubSecrets(request);
  await saveInbox(context.directory, clean);
  await writeReceipt(context.directory, clean.requestId, { state: "pending" });
  const outcome = await openTabs(
    context,
    clean.tabs.map((tab) => tab.url),
  );
  const abilities = clean.sites.reduce((total, site) => total + site.abilities.length, 0);
  const notes = clean.sites.reduce((total, site) => total + site.notes.length, 0);
  const failed = outcome.errors.length > 0;
  const result: CoreTabReceiveResult = {
    kind: "core.tab.receive.result",
    requestId: clean.requestId,
    ok: !failed && outcome.opened === clean.tabs.length,
    opened: outcome.opened,
    tabs: clean.tabs.length,
    abilities,
    notes,
    ...(failed ? { error: outcome.errors.join("; ").slice(0, 2000) } : {}),
  };
  await writeReceipt(context.directory, clean.requestId, { state: "complete", result });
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
  };
  await writeFile(temporary, JSON.stringify(bundle, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, target);
}

function openTabs(context: ReceiveContext, urls: readonly string[]): Promise<OpenOutcome> {
  if (!urls.length) return Promise.resolve({ opened: 0, errors: [] });
  return openChunks(context, chunkUrls(urls));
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
): Promise<OpenOutcome> {
  let opened = 0;
  const errors: string[] = [];
  for (const chunk of chunks) {
    const outcome = await runChunk(context, chunk);
    opened += outcome.opened;
    errors.push(...outcome.errors);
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
