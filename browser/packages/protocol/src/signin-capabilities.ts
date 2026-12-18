// Honest capability matrix for remote sign-in surfaces. CDP Page.startScreencast paints only the
// page's own render tree: page forms and in-page overlays are visible, browser chrome (toolbar
// extension popups, native dialogs) and OS prompts are not. The daemon reports this matrix with
// explicit runtime detection so CLI/MCP clients and the remote viewer never over-promise.
import { z } from "zod";

/** Inventory capability string reported when chrome.webAuthenticationProxy is available. */
export const WEBAUTHN_PROXY_CAPABILITY = "webauthn-proxy-v1";

export const SigninCapabilitySupportSchema = z.enum(["works", "limited", "unsupported"]);
export type SigninCapabilitySupport = z.infer<typeof SigninCapabilitySupportSchema>;

export const SigninCapabilitySchema = z
  .object({
    id: z.string().min(1).max(60),
    surface: z.string().min(1).max(200),
    support: SigninCapabilitySupportSchema,
    /** Whether CDP Page.startScreencast can paint this surface into the remote viewer. */
    inScreencast: z.boolean(),
    note: z.string().min(1).max(1000),
  })
  .strict();
export type SigninCapability = z.infer<typeof SigninCapabilitySchema>;

export const REMOTE_SIGNIN_CAPABILITY_MATRIX: readonly SigninCapability[] = Object.freeze([
  Object.freeze({
    id: "page-forms",
    surface: "Page sign-in forms",
    support: "works",
    inScreencast: true,
    note: "Rendered page content (username, password, OTP and consent forms) is captured by CDP screencast and accepts fenced pointer/keyboard input.",
  }),
  Object.freeze({
    id: "in-page-overlay",
    surface: "Password-manager menu painted inside the tab",
    support: "works",
    inScreencast: true,
    note: "In-page overlays (closed shadow roots or extension iframes anchored to the field) are page content and appear in the screencast. Graft can list suggestions via protocol and ask the person to choose when several accounts exist.",
  }),
  Object.freeze({
    id: "extension-popup",
    surface: "Toolbar extension popup / browser chrome popover",
    support: "limited",
    inScreencast: false,
    note: "A toolbar popup lives outside the tab's render tree and is not captured by CDP screencast. Open the password manager's full page in a remote tab or answer the structured hand-off choice; the popup itself stays local to the host.",
  }),
  Object.freeze({
    id: "browser-native-dialogs",
    surface: "Chrome-native prompts (saved passwords, WebAuthn dialog, permissions)",
    support: "unsupported",
    inScreencast: false,
    note: "Chrome's own dialogs are browser UI outside CDP page capture and cannot be clicked through the viewer. Use the opt-in WebAuthn proxy where available or finish the prompt on the host.",
  }),
  Object.freeze({
    id: "os-dialogs",
    surface: "Operating-system prompts (Touch ID, keychain, system dialogs)",
    support: "unsupported",
    inScreencast: false,
    note: "OS-level prompts are outside Chrome entirely; no page or extension API can render or drive them remotely.",
  }),
  Object.freeze({
    id: "webauthn-proxy",
    surface: "Remote passkeys / security keys via chrome.webAuthenticationProxy",
    support: "limited",
    inScreencast: false,
    note: "When the remote extension is opted in and a local Graft client is connected, WebAuthn create/get requests can be relayed to the local device. Native Chrome/OS pickers are still not shown in screencast and the local client must complete the ceremony.",
  }),
]);

export const WebAuthnProxyRuntimeSchema = z.enum([
  "ready",
  "no-local-client",
  "opt-in-required",
  "extension-unsupported",
  "no-browser",
]);
export type WebAuthnProxyRuntime = z.infer<typeof WebAuthnProxyRuntimeSchema>;

export const RemoteSigninCapabilitiesSchema = z
  .object({
    screencast: z
      .object({
        pageForms: SigninCapabilitySupportSchema,
        inPageOverlay: SigninCapabilitySupportSchema,
        extensionPopup: SigninCapabilitySupportSchema,
        browserNativeDialogs: SigninCapabilitySupportSchema,
        osDialogs: SigninCapabilitySupportSchema,
      })
      .strict(),
    webauthnProxy: z
      .object({
        support: SigninCapabilitySupportSchema,
        optIn: z.boolean(),
        runtime: WebAuthnProxyRuntimeSchema,
      })
      .strict(),
    matrix: z.array(SigninCapabilitySchema).max(20),
  })
  .strict();
export type RemoteSigninCapabilities = z.infer<typeof RemoteSigninCapabilitiesSchema>;

/** What the daemon knows about the connected browsers and local clients right now. */
export interface SigninCapabilityEnvironment {
  /** Connected browser executors (0 means no browser to inspect). */
  executorCount?: number;
  /** Whether any connected extension reports the webAuthenticationProxy API and relay support. */
  webAuthnProxySupported?: boolean;
  /** Whether an extension reports the proxy attached (the user opted in). */
  webAuthnProxyEnabled?: boolean;
  /** Connected local Graft clients able to complete a WebAuthn ceremony. */
  localClients?: number;
}

/**
 * Stable capability snapshot. Static matrix entries say what is theoretically visible; the
 * WebAuthn runtime field says what is actually usable with the current browsers and clients.
 */
export function detectRemoteSigninCapabilities(
  environment: SigninCapabilityEnvironment = {},
): RemoteSigninCapabilities {
  const executorCount = Math.max(0, environment.executorCount ?? 0);
  const localClients = Math.max(0, environment.localClients ?? 0);
  let runtime: WebAuthnProxyRuntime;
  if (executorCount === 0) runtime = "no-browser";
  else if (!environment.webAuthnProxySupported) runtime = "extension-unsupported";
  else if (!environment.webAuthnProxyEnabled) runtime = "opt-in-required";
  else if (localClients === 0) runtime = "no-local-client";
  else runtime = "ready";
  return {
    screencast: {
      pageForms: "works",
      inPageOverlay: "works",
      extensionPopup: "limited",
      browserNativeDialogs: "unsupported",
      osDialogs: "unsupported",
    },
    webauthnProxy: { support: "limited", optIn: true, runtime },
    matrix: [...REMOTE_SIGNIN_CAPABILITY_MATRIX],
  };
}
