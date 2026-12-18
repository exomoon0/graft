import {
  CoreSigninCapabilitiesRequestSchema,
  CoreSigninCapabilitiesResultSchema,
  detectRemoteSigninCapabilities,
} from "@graft/protocol";
import { WebSocket } from "ws";
import type { BrowserControlService } from "./browser-control-service.js";
import { webAuthnRelay } from "./webauthn-proxy-relay.js";

/** `core.signin-capabilities`: static screencast matrix + live WebAuthn proxy runtime detection. */
export function handleCoreSigninCapabilities(
  socket: WebSocket,
  candidate: unknown,
  browser: BrowserControlService,
): boolean {
  const request = CoreSigninCapabilitiesRequestSchema.safeParse(candidate);
  if (!request.success) return false;
  const executor = webAuthnRelay.executorEnvironment(browser.executorSockets());
  const capabilities = detectRemoteSigninCapabilities({
    executorCount: executor.executorCount,
    webAuthnProxySupported: executor.webAuthnProxySupported,
    webAuthnProxyEnabled: executor.webAuthnProxyEnabled,
    localClients: webAuthnRelay.localClientCount(),
  });
  if (socket.readyState === WebSocket.OPEN)
    socket.send(
      JSON.stringify(
        CoreSigninCapabilitiesResultSchema.parse({
          kind: "core.signin-capabilities.result",
          requestId: request.data.requestId,
          ok: true,
          capabilities,
        }),
      ),
    );
  return true;
}
