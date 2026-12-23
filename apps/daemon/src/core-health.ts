import {
  CoreHealthRequestSchema,
  CoreHealthResultSchema,
  CorePingRequestSchema,
  CorePingResultSchema,
  SUPPORTED_PROTOCOL_VERSION,
} from "@graft/protocol";
import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import type { HealthReport } from "./health-ping.js";

/** The event loop answers this itself. A blocked loop cannot, which is the point. */
export function handleCorePing(socket: WebSocket, candidate: unknown): boolean {
  const request = CorePingRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  if (socket.readyState !== WebSocket.OPEN) return true;
  socket.send(
    JSON.stringify(
      CorePingResultSchema.parse({
        kind: "core.ping.result",
        requestId: request.data.requestId,
        ok: true,
      }),
    ),
  );
  return true;
}

/** `graft doctor` and any other core client: the same ping the supervisor sends. */
export function handleCoreHealth(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
  extra?: () => Record<string, unknown>,
): boolean {
  const request = CoreHealthRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const { requestId } = request.data;
  const installed =
    typeof browser.installedExtensionBuild === "function"
      ? browser.installedExtensionBuild()
      : Promise.resolve(undefined);
  void Promise.all([browser.pingHealth(), installed]).then(
    ([report, installed]) => send(socket, requestId, report, extra, installed),
    () => send(socket, requestId, missed(), extra),
  );
  return true;
}

function send(
  socket: WebSocket,
  requestId: string,
  report: HealthReport,
  extra?: () => Record<string, unknown>,
  installedExtensionBuild?: string,
): void {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(
    JSON.stringify(
      CoreHealthResultSchema.parse(healthResult(requestId, report, extra, installedExtensionBuild)),
    ),
  );
}

function healthResult(
  requestId: string,
  report: HealthReport,
  extra?: () => Record<string, unknown>,
  installed?: string,
): Record<string, unknown> {
  return {
    kind: "core.health.result",
    requestId,
    ok: report.ok,
    daemon: report.daemon,
    extension: report.extension,
    engine: report.engine,
    userScripts: report.userScripts,
    siteAccess: report.siteAccess,
    ...(report.extensionBuild !== undefined ? { extensionBuild: report.extensionBuild } : {}),
    ...(installed ? { installedExtensionBuild: installed } : {}),
    protocolVersion: report.protocolVersion,
    ms: report.ms,
    ...(report.engineProtocol ? { engineProtocol: report.engineProtocol } : {}),
    ...(report.cdpFailures?.length ? { cdpFailures: report.cdpFailures } : {}),
    ...(report.siteHealth ? { siteHealth: report.siteHealth } : {}),
    ...(report.adBlock ? { adBlock: report.adBlock } : {}),
    ...(extra?.() ?? {}),
  };
}

function missed(): HealthReport {
  return {
    ok: false,
    daemon: true,
    extension: false,
    engine: false,
    protocolVersion: SUPPORTED_PROTOCOL_VERSION,
    ms: 0,
  };
}
