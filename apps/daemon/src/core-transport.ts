import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { once } from "node:events";
import {
  CoreChatStopReplySchema,
  CoreChatStopRequestSchema,
  CoreHelloSchema,
  CoreOpenChatRequestSchema,
  CoreSettingsRequestSchema,
  CoreToolRequestSchema,
  SUPPORTED_PROTOCOL_VERSION,
} from "@graft/protocol";
import { WebSocket, WebSocketServer } from "ws";
import type { ChatService } from "./chat-service.js";
import type { BrowserControlService } from "./browser-control-service.js";
import type { ThreadCoordinationService } from "./thread-coordination-service.js";
import { attachDevChatCommands } from "./dev-chat-connection.js";
import { watchSocketHealth } from "./socket-health.js";
import { watchClientSocket } from "./client-liveness.js";
import { relayAgentSettings } from "./agent-settings.js";
import { startApprovalsServer, type ApprovalsServer } from "./approvals.js";
import { PATCH_DIRECTORY_NAME, startPatchesServer, type PatchesServer } from "./patches-server.js";
import { handleCoreFilm } from "./film-relay.js";
import { handleCoreLive, liveViewCall, liveViews } from "./live-view-route.js";
import { handleCoreHandoff } from "./tab-handoff.js";
import { useChangeSets, useDecisions, useLiveViews } from "@graft/pi-adapter";
import { SqliteChangeSetsStore, SqliteEventLog } from "@graft/store";
import { handleBlockedSites } from "./core-blocked-sites.js";
import { handleWaitingMessage } from "./core-waiting.js";
import { handleBrowsers, handleChatPin, pin } from "./core-browsers.js";
import { sessionChatId } from "@graft/pi-adapter";
import { handleBrowserRun } from "./core-browser.js";
import { handleCdpRequest } from "./core-cdp.js";
import { handleModelClassify, handleModelComplete } from "./core-model.js";
import { handleCoreHealth, handleCorePing } from "./core-health.js";
import { handleCoreActivity, idleActivity, type ActivityCounts } from "./daemon-activity.js";
import type { CoreAttention } from "./core-attention.js";
import { attachAttentionSocket, handleAttentionMessage } from "./core-attention-socket.js";

export async function startCoreTransport(
  directory: string,
  service: ChatService,
  browser: BrowserControlService,
  threads: ThreadCoordinationService,
  attention: CoreAttention,
  activity: () => ActivityCounts = idleActivity,
): Promise<{ close(): Promise<void>; approvalsUrl?: string; patchesUrl?: string }> {
  const token = randomBytes(32).toString("base64url");
  browser.tabHandoffs().setDataDirectory(directory);
  useLiveViews(liveViewCall);
  const changeSets = new SqliteChangeSetsStore(directory);
  useChangeSets(changeSets);
  // The append-only event log: this daemon's epoch fences out any older owner's late writes.
  const events = new SqliteEventLog(directory);
  const record = (kind: string, body: unknown) => {
    try {
      events.append(kind, body);
    } catch {
      // A fenced (replaced) daemon stops logging; its work is ending anyway.
    }
  };
  record("core.start", { pid: process.pid, epoch: events.epoch });
  // browser.decide() and sweep `judge` from chats, jobs and watcher checks: the decision model,
  // each call written to the spend ledger by the adapter.
  useDecisions(async (context, owner) => {
    const result = await service.modelClassify(context);
    record("decision", { owner, provider: result.provider, model: result.model });
    return result;
  });
  // SQLite upkeep every 6 h: checkpoint, optimize, prune, vacuum when a quarter is free.
  const hygiene = setInterval(
    () => {
      events.maintain();
      changeSets.maintain();
    },
    6 * 60 * 60 * 1000,
  );
  hygiene.unref();
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path: "/core/v1",
    maxPayload: 4 * 1024 * 1024,
    perMessageDeflate: false,
    verifyClient: (info, callback) =>
      callback(!info.req.headers.origin, 403, "NATIVE_CLIENT_REQUIRED"),
  });
  server.on("connection", (socket) =>
    authenticate(socket, token, service, browser, threads, attention, directory, activity),
  );
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Core endpoint unavailable");
  const path = join(directory, "core-connection.json");
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(
      path + ".tmp",
      JSON.stringify({
        protocolVersion: SUPPORTED_PROTOCOL_VERSION,
        endpoint: `ws://127.0.0.1:${address.port}/core/v1`,
        token,
        pid: process.pid,
      }),
      { mode: 0o600 },
    );
    await rename(path + ".tmp", path);
  } catch (error) {
    server.close();
    throw error;
  }
  const approvals = await startApprovalsInbox(directory, browser, attention.waiting);
  const patches = await startPatchesMount(directory);
  return {
    ...(approvals ? { approvalsUrl: approvals.url } : {}),
    ...(patches ? { patchesUrl: patches.url } : {}),
    close: async () => {
      await unlink(path).catch(() => undefined);
      await unlink(join(directory, "approvals-connection.json")).catch(() => undefined);
      await unlink(join(directory, `${PATCH_DIRECTORY_NAME}-connection.json`)).catch(
        () => undefined,
      );
      await approvals?.close().catch(() => undefined);
      await patches?.close().catch(() => undefined);
      // Viewers belong to this daemon: they close with it.
      await liveViews.closeAll();
      await browser.tabHandoffs().closeAll();
      useChangeSets(undefined);
      useDecisions(undefined);
      clearInterval(hygiene);
      record("core.stop", { pid: process.pid });
      changeSets.close();
      events.close();
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
/**
 * The approvals inbox rides this daemon: it reads the waiting runtime the production runtime
 * installs, and its link is left beside the core connection file (mode 0600, like that file).
 * Hand Back asks the entry's browser to bring its tab forward; the entry stays waiting.
 */
async function startApprovalsInbox(
  directory: string,
  browser: BrowserControlService,
  waiting: CoreAttention["waiting"],
): Promise<ApprovalsServer | undefined> {
  if (!waiting) return undefined;
  const approvals = await startApprovalsServer({
    waiting,
    focus: (entry) => {
      const socket = browser.executorSocket(entry.clientInstanceId);
      if (socket?.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify({ kind: "browser.code.handoff-focus", tabId: entry.tabId }));
      return true;
    },
  }).catch(() => undefined);
  if (!approvals) return undefined;
  const approvalsPath = join(directory, "approvals-connection.json");
  await writeFile(
    approvalsPath + ".tmp",
    JSON.stringify({
      url: approvals.url,
      origin: approvals.origin,
      port: approvals.port,
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(approvalsPath + ".tmp", approvalsPath))
    .catch(() => undefined);
  return approvals;
}

/**
 * The patches mount rides this daemon like the approvals inbox: a loopback-only static server
 * for `<dataDir>/patches/<slug>/`, its base link left beside the core connection file (0600).
 */
async function startPatchesMount(directory: string): Promise<PatchesServer | undefined> {
  const patches = await startPatchesServer({ dataDirectory: directory }).catch(() => undefined);
  if (!patches) return undefined;
  const patchesPath = join(directory, `${PATCH_DIRECTORY_NAME}-connection.json`);
  await writeFile(
    patchesPath + ".tmp",
    JSON.stringify({
      url: patches.url,
      origin: patches.origin,
      port: patches.port,
      pid: process.pid,
    }),
    { mode: 0o600 },
  )
    .then(() => rename(patchesPath + ".tmp", patchesPath))
    .catch(() => undefined);
  return patches;
}

function authenticate(
  socket: WebSocket,
  token: string,
  service: ChatService,
  browser: BrowserControlService,
  threads: ThreadCoordinationService,
  attention: CoreAttention,
  directory: string,
  activity: () => ActivityCounts,
): void {
  const timer = setTimeout(() => socket.close(1008, "AUTHENTICATION_TIMEOUT"), 3000);
  socket.once("close", () => clearTimeout(timer));
  const onMessage = (data: Buffer | string, binary: boolean): void => {
    let candidate: unknown;
    try {
      candidate = JSON.parse(data.toString()) as unknown;
    } catch {
      socket.off("message", onMessage);
      clearTimeout(timer);
      socket.close(1008, "INVALID_HELLO");
      return;
    }
    if (handleCorePing(socket, candidate)) return;
    socket.off("message", onMessage);
    clearTimeout(timer);
    const hello = CoreHelloSchema.safeParse(candidate);
    if (binary || !hello.success || !equalToken(token, hello.data.token))
      return socket.close(1008, "AUTHENTICATION_FAILED");
    const version = hello.data.protocolVersion;
    if (
      version.major !== SUPPORTED_PROTOCOL_VERSION.major ||
      version.minor > SUPPORTED_PROTOCOL_VERSION.minor
    )
      // Name the daemon's version in the close reason so an older CLI can say what to update.
      return socket.close(
        1008,
        `UPDATE_REQUIRED:${SUPPORTED_PROTOCOL_VERSION.major}.${SUPPORTED_PROTOCOL_VERSION.minor}`,
      );
    watchSocketHealth(socket);
    // A killed CLI can leave its socket half-open: its work stops when its pid is gone too.
    watchClientSocket(socket, hello.data.clientPid);
    socket.send(
      JSON.stringify({ kind: "core.ready", protocolVersion: SUPPORTED_PROTOCOL_VERSION }),
    );
    attachAttentionSocket(socket, attention);
    attachDevChatCommands(
      socket,
      service,
      () => true,
      (chatId, target, url) => browser.attachContext(chatId, target, url),
      threads,
      (candidate) =>
        routeAuthenticated(socket, candidate, attention, service, browser, directory, activity),
    );
  };
  socket.on("message", onMessage);
}

function routeAuthenticated(
  socket: WebSocket,
  candidate: unknown,
  attention: CoreAttention,
  service: ChatService,
  browser: BrowserControlService,
  directory: string,
  activity: () => ActivityCounts,
): boolean {
  const routes = [
    () => handleCoreActivity(socket, candidate, activity),
    () => handleAttentionMessage(socket, candidate, attention),
    () => handleWaitingMessage(socket, candidate, attention.waiting),
    () => handleOpenChat(socket, candidate, service, browser),
    () => handleChatStop(socket, candidate, service, browser),
    () => handleSettings(socket, candidate, browser),
    () => handleCoreFilm(socket, candidate, () => browser.executorSockets()),
    () => handleCoreLive(socket, candidate),
    () => handleCoreHandoff(socket, candidate, browser.tabHandoffs()),
    () => handleBrowserRun(socket, candidate, browser, directory, service),
    () => handleCdpRequest(socket, candidate, browser, directory),
    () => handleModelComplete(socket, candidate, service),
    () => handleModelClassify(socket, candidate, service),
    () => handleBlockedSites(socket, candidate, browser),
    () => handleBrowsers(socket, candidate, browser, directory),
    () => handleChatPin(socket, candidate, browser, directory),
    () => handleCorePing(socket, candidate),
    () => handleCoreHealth(socket, candidate, browser),
    () =>
      handleToolRequest(socket, candidate, service, (session, name) =>
        pin(browser, directory, sessionChatId("external", session), name),
      ),
  ];
  return routes.some((route) => route());
}

function handleOpenChat(
  socket: WebSocket,
  candidate: unknown,
  service: ChatService,
  browser: BrowserControlService,
): boolean {
  const request = CoreOpenChatRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const known = Boolean(
    service.getChat(request.data.chatId as Parameters<ChatService["getChat"]>[0]),
  );
  const { chatId, active, typed } = request.data;
  if (known && typed) {
    void browser.openTypedChat(chatId, typed).then((result) =>
      socket.send(
        JSON.stringify({
          kind: "core.chat.opened",
          chatId,
          browsers: result.ok ? 1 : 0,
          typed: result.ok,
          ...(result.recording !== undefined ? { recording: result.recording } : {}),
          ...(result.error ? { error: result.error } : {}),
        }),
      ),
    );
    return true;
  }
  if (known) {
    void browser
      .openChatAndWait(chatId, active)
      .then((opened) =>
        socket.send(JSON.stringify({ kind: "core.chat.opened", chatId, ...opened })),
      );
    return true;
  }
  socket.send(JSON.stringify({ kind: "core.chat.opened", chatId, browsers: 0 }));
  return true;
}

/** `graft stop`: stop the chat's Pi run and tidy the tabs it left open. */
function handleChatStop(
  socket: WebSocket,
  candidate: unknown,
  service: ChatService,
  browser: BrowserControlService,
): boolean {
  const request = CoreChatStopRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId, chatId } = request.data;
  void service.stop(chatId as Parameters<ChatService["stop"]>[0]).then(
    (wasRunning) => {
      browser.tidyChat(chatId);
      socket.send(
        JSON.stringify(
          CoreChatStopReplySchema.parse({
            kind: "core.chat.stopped",
            requestId,
            chatId,
            stopped: true,
            wasRunning,
          }),
        ),
      );
    },
    (error: unknown) => {
      socket.send(
        JSON.stringify({
          kind: "core.chat.stopped",
          requestId,
          chatId,
          stopped: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  );
  return true;
}
/** `graft settings`: read or change the agent settings in every connected Chrome. */
function handleSettings(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
): boolean {
  const request = CoreSettingsRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId, set } = request.data;
  void relayAgentSettings(browser.executorSockets(), set).then((browsers) =>
    socket.send(JSON.stringify({ kind: "core.settings.result", requestId, browsers })),
  );
  return true;
}
/** External tool calls still running, by request id, so a core.tool.cancel can stop one. */
const runningTools = new Map<string, AbortController>();

interface RunningTool {
  requestId: string;
  controller: AbortController;
}

/** A socket's running tools, aborted when it closes: a gone client must not keep driving Chrome. */
const toolsBySocket = new WeakMap<WebSocket, Set<RunningTool>>();

function trackTool(socket: WebSocket, requestId: string, controller: AbortController): () => void {
  let running = toolsBySocket.get(socket);
  if (!running) {
    const set = new Set<RunningTool>();
    running = set;
    toolsBySocket.set(socket, set);
    socket.once("close", () => {
      for (const tool of set) tool.controller.abort();
      set.clear();
    });
  }
  const entry = { requestId, controller };
  running.add(entry);
  runningTools.set(requestId, controller);
  return () => {
    running?.delete(entry);
    runningTools.delete(requestId);
  };
}

/** The chat tools for agents outside Graft: listed, or called in a named session. */
export function handleToolRequest(
  socket: WebSocket,
  candidate: unknown,
  service: ChatService,
  pinSession: (session: string, browser: string) => Promise<void>,
): boolean {
  const request = CoreToolRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId } = request.data;
  const send = (body: Record<string, unknown>) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ kind: "core.tool.result", requestId, ...body }));
  };
  if (request.data.kind === "core.tool.list") {
    send({ tools: service.externalTools() });
    return true;
  }
  if (request.data.kind === "core.tool.cancel") {
    runningTools.get(requestId)?.abort();
    return true;
  }
  const { tool, session, browser, arguments: input } = request.data;
  const controller = new AbortController();
  const done = trackTool(socket, requestId, controller);
  (browser ? pinSession(session, browser) : Promise.resolve())
    .then(() => service.callExternalTool(tool, session, input, controller.signal))
    .finally(done)
    .then(
      (result) => send(result),
      (error: unknown) =>
        send({
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true,
        }),
    );
  return true;
}
function equalToken(expected: string, actual: string): boolean {
  const left = Buffer.from(expected),
    right = Buffer.from(actual);
  return left.length === right.length && timingSafeEqual(left, right);
}
