import type { DaemonUiRequest } from "@graft/protocol";
import type { GrantContext } from "./grant-authority.js";

type UiRequest = Exclude<DaemonUiRequest, { kind: "ping" }>;

const CATALOG_OPERATIONS = [
  "project.list",
  "project.create",
  "project.update",
  "project.pick-folder",
  "chat.create",
  "chat.list",
  "chat.model-catalog",
  "chat.model-login",
  "chat.update",
  "chat.delete",
  "management.home",
  // Home is the Settings page: blocked sites, the form profile and outside context.
  "settings.blocked-sites",
  "settings.form-profile",
  "settings.sign-in",
  "settings.outside-context",
  // Setup & Health's permanent Chrome relaunch and its flags verification.
  "chrome.relaunch",
  "chrome.verify-flags",
];
const MANAGEMENT_OPERATIONS = [
  "management.home",
  "management.get",
  "management.action",
  "chrome.relaunch",
  "chrome.verify-flags",
];

export function authorizeNativeUiScope(context: GrantContext, request: UiRequest): boolean {
  if (context.role !== "ui" || !context.scope) return false;
  if (context.scope.kind === "management") return isCommandFor(request, MANAGEMENT_OPERATIONS);
  if (context.scope.kind === "catalog") return isCommandFor(request, CATALOG_OPERATIONS);
  return authorizesChatScope(context.scope.chatId, request);
}

function isCommandFor(request: UiRequest, operations: readonly string[]): boolean {
  return request.kind === "command" && operations.includes(request.operation);
}

const CHAT_MANAGEMENT_ACTIONS = new Set(["create_routine", "report_wrong", "decline_offer"]);

function authorizesChatScope(chatId: string, request: UiRequest): boolean {
  // These two are about the machine's models, not one Chat, so a Chat page may ask too.
  if (isCommandFor(request, ["chat.model-catalog", "chat.model-login"])) return true;
  const requestedChatId = requestedChatIdOf(request);
  if (requestedChatId !== chatId || isGlobalChatCommand(request)) return false;
  if (request.kind === "command" && request.operation === "management.action") {
    return CHAT_MANAGEMENT_ACTIONS.has(request.payload.action);
  }
  return true;
}

function requestedChatIdOf(request: UiRequest): string | undefined {
  if (request.kind !== "command") return request.chatId;
  return "chatId" in request.payload ? request.payload.chatId : undefined;
}

function isGlobalChatCommand(request: UiRequest): boolean {
  return (
    request.kind === "command" &&
    (request.operation === "chat.create" ||
      request.operation === "chat.list" ||
      request.operation === "management.home" ||
      request.operation === "management.get")
  );
}
