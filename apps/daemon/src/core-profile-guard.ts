// Enforces server-side profile authorization on the remote Core transport before any execution
// path runs: browser.run, tool.call, chat.pin and handoff start. A missing profile may default
// only when the host authorizes exactly one profile; multiple authorized profiles require an
// explicit choice, and an unauthorized profile is refused in the request's own reply shape.
import type { WebSocket } from "ws";
import { profileAuthorizationError } from "./remote-profile-auth.js";

export interface ProfileGuardResult {
  handled: boolean;
  candidate: unknown;
}

function deny(
  socket: WebSocket,
  kind: string,
  raw: Record<string, unknown>,
  error: string,
): ProfileGuardResult {
  const requestId = typeof raw.requestId === "string" ? raw.requestId : undefined;
  if (requestId && socket.readyState === 1) {
    if (kind === "core.browser.run")
      socket.send(JSON.stringify({ kind: "core.browser.result", requestId, error }));
    else if (kind === "core.tool.call")
      socket.send(
        JSON.stringify({
          kind: "core.tool.result",
          requestId,
          error,
          content: [{ type: "text", text: error }],
          isError: true,
        }),
      );
    else if (kind === "core.chat.pin")
      socket.send(
        JSON.stringify({
          kind: "core.chat.pinned",
          requestId,
          chatId: typeof raw.chatId === "string" ? raw.chatId : "",
          ok: false,
          error,
        }),
      );
    else if (kind === "core.handoff")
      socket.send(JSON.stringify({ kind: "core.handoff.result", requestId, error }));
  }
  return { handled: true, candidate: raw };
}

const GUARDED_KINDS = new Set(["core.browser.run", "core.tool.call", "core.chat.pin"]);

function guardsProfile(kind: string, raw: Record<string, unknown>): boolean {
  return GUARDED_KINDS.has(kind) || (kind === "core.handoff" && raw.handoff === "start");
}

function guardRequestedProfile(
  socket: WebSocket,
  kind: string,
  raw: Record<string, unknown>,
  allowedProfiles: readonly string[],
): ProfileGuardResult | undefined {
  const requested =
    typeof raw.browser === "string" && raw.browser.trim() ? raw.browser.trim() : undefined;
  if (!requested) {
    if (allowedProfiles.length === 1)
      return { handled: false, candidate: { ...raw, browser: allowedProfiles[0] } };
    return deny(
      socket,
      kind,
      raw,
      profileAuthorizationError(allowedProfiles, undefined) ??
        "REMOTE_PROFILE_REQUIRED: name an authorized profile.",
    );
  }
  const error = profileAuthorizationError(allowedProfiles, requested);
  return error ? deny(socket, kind, raw, error) : undefined;
}

/** Checks (and for a single-profile host fills in) the declared profile before execution. */
export function guardCoreProfile(
  socket: WebSocket,
  candidate: unknown,
  allowedProfiles: readonly string[] | undefined,
): ProfileGuardResult {
  if (!allowedProfiles?.length || !candidate || typeof candidate !== "object")
    return { handled: false, candidate };
  const raw = candidate as Record<string, unknown>;
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  if (!guardsProfile(kind, raw)) return { handled: false, candidate };
  return guardRequestedProfile(socket, kind, raw, allowedProfiles) ?? { handled: false, candidate };
}
