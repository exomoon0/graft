const status = document.getElementById("status");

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
