const status = document.getElementById("status");

// The WebAuthn proxy permission stays optional. When opted in via settings, opening the popup is
// a user gesture, so ask Chrome for the permission here without adding extra UI.
const WEBAUTHN_PROXY_KEY = "graftWebAuthenticationProxy";

async function requestWebAuthnProxyPermission(): Promise<void> {
  try {
    const stored = (await chrome.storage.local.get(WEBAUTHN_PROXY_KEY)) as Record<string, unknown>;
    if (stored[WEBAUTHN_PROXY_KEY] !== true) return;
    const has = await chrome.permissions.contains({ permissions: ["webAuthenticationProxy"] });
    if (!has) await chrome.permissions.request({ permissions: ["webAuthenticationProxy"] });
  } catch {
    // Denied or unavailable: the extension reports the proxy as unsupported/not attached.
  }
}

void requestWebAuthnProxyPermission();
void chrome.runtime
  .sendMessage({ kind: "bue.status" })
  .then((reply: { connected: boolean; error?: string; alerted?: boolean } | undefined) => {
    if (!status) return;
    if (reply?.connected) {
      status.innerHTML = '<span class="on">? Connected.</span> Agents can use this browser.';
      return;
    }
    status.innerHTML =
      '<span class="off">? Not connected.</span> Run <code>graft setup</code>, then reopen this popup.';
    if (reply?.alerted)
      status.innerHTML += " If this keeps happening, reload the extension in chrome://extensions.";
  });
