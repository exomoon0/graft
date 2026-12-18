// Protocol frames for the opt-in remote WebAuthn proxy (chrome.webAuthenticationProxy).
// The extension receives create/get/isUvpaa requests from the remote Chrome page and forwards
// them over the executor socket; the daemon relays them to connected local Graft clients, which
// complete the ceremony locally and return the serialized PublicKeyCredential or DOMException.
import { z } from "zod";

export const WebAuthnProxyOperationSchema = z.enum(["create", "get", "isUvpaa"]);
export type WebAuthnProxyOperation = z.infer<typeof WebAuthnProxyOperationSchema>;

export const WebAuthnProxyErrorSchema = z
  .object({
    name: z.string().min(1).max(80),
    message: z.string().max(500),
  })
  .strict();
export type WebAuthnProxyError = z.infer<typeof WebAuthnProxyErrorSchema>;

const RequestDetailsSchema = z.string().max(64 * 1024);
const ResponseJsonSchema = z.string().max(64 * 1024);

/** Extension -> daemon: a page asked for a WebAuthn ceremony and the proxy needs the local client. */
export const BrowserWebAuthnRequestSchema = z
  .object({
    kind: z.literal("browser.webauthn.request"),
    requestId: z.string().uuid(),
    operation: WebAuthnProxyOperationSchema,
    /** PublicKeyCredentialCreationOptions/RequestOptions JSON for create/get; absent for isUvpaa. */
    requestDetailsJson: RequestDetailsSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.operation === "isUvpaa"
        ? value.requestDetailsJson === undefined
        : typeof value.requestDetailsJson === "string",
    { message: "create/get WebAuthn requests need requestDetailsJson; isUvpaa must not carry it" },
  );
export type BrowserWebAuthnRequest = z.infer<typeof BrowserWebAuthnRequestSchema>;

/** Extension -> daemon: the page aborted the request, so the local client should stop too. */
export const BrowserWebAuthnCancelSchema = z
  .object({
    kind: z.literal("browser.webauthn.cancel"),
    requestId: z.string().uuid(),
  })
  .strict();
export type BrowserWebAuthnCancel = z.infer<typeof BrowserWebAuthnCancelSchema>;

/** Extension -> daemon: capability and opt-in state of the proxy in this browser profile. */
export const BrowserWebAuthnStatusSchema = z
  .object({
    kind: z.literal("browser.webauthn.status"),
    enabled: z.boolean(),
    attached: z.boolean(),
    /** Whether chrome.webAuthenticationProxy exists in this browser and the permission is granted. */
    supported: z.boolean().optional(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type BrowserWebAuthnStatus = z.infer<typeof BrowserWebAuthnStatusSchema>;

/** Daemon -> extension: the local client's result, or an error/cancellation. */
export const NativeWebAuthnResultSchema = z
  .object({
    kind: z.literal("native.webauthn.result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    responseJson: ResponseJsonSchema.optional(),
    isUvpaa: z.boolean().optional(),
    error: WebAuthnProxyErrorSchema.optional(),
  })
  .strict()
  .refine((value) => (value.ok ? value.error === undefined : value.error !== undefined), {
    message: "ok results must not carry error; failed results must carry error",
  });
export type NativeWebAuthnResult = z.infer<typeof NativeWebAuthnResultSchema>;

/** Daemon -> local client: relay this WebAuthn ceremony and answer with core.webauthn.response. */
export const CoreWebAuthnRequestSchema = z
  .object({
    kind: z.literal("core.webauthn.request"),
    relayId: z.string().uuid(),
    operation: WebAuthnProxyOperationSchema,
    requestDetailsJson: RequestDetailsSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.operation === "isUvpaa"
        ? value.requestDetailsJson === undefined
        : typeof value.requestDetailsJson === "string",
    { message: "create/get WebAuthn requests need requestDetailsJson; isUvpaa must not carry it" },
  );
export type CoreWebAuthnRequest = z.infer<typeof CoreWebAuthnRequestSchema>;

/** Local client -> daemon: the serialized credential, DOMException or isUvpaa boolean. */
export const CoreWebAuthnResponseSchema = z
  .object({
    kind: z.literal("core.webauthn.response"),
    relayId: z.string().uuid(),
    responseJson: ResponseJsonSchema.optional(),
    isUvpaa: z.boolean().optional(),
    error: WebAuthnProxyErrorSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.responseJson !== undefined || value.isUvpaa !== undefined || value.error !== undefined,
    { message: "WebAuthn response needs responseJson, isUvpaa or error" },
  );
export type CoreWebAuthnResponse = z.infer<typeof CoreWebAuthnResponseSchema>;

export const CoreWebAuthnCancelReasonSchema = z.enum([
  "handled",
  "extension-canceled",
  "extension-disconnected",
  "timeout",
  "client-disconnected",
]);
export type CoreWebAuthnCancelReason = z.infer<typeof CoreWebAuthnCancelReasonSchema>;

/** Daemon -> local client: stop waiting on a ceremony that was canceled, timed out or handled. */
export const CoreWebAuthnCancelSchema = z
  .object({
    kind: z.literal("core.webauthn.cancel"),
    relayId: z.string().uuid(),
    reason: CoreWebAuthnCancelReasonSchema,
  })
  .strict();
export type CoreWebAuthnCancel = z.infer<typeof CoreWebAuthnCancelSchema>;
