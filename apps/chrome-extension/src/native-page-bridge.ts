// Native page bridges for the panel/chrome surfaces: the current page in the side panel, the
// context-tab picker, and page tools. (Formerly the bottom half of project-bridge.ts; the
// project listeners that shared that file are removed with the Projects sidebar.)

window.addEventListener("graft.panel-current-page", (event) => {
  const detail = (event as CustomEvent).detail;
  void chrome.runtime
    .sendMessage({ kind: "graft.native.current-page" })
    .then(detail.resolve, detail.reject);
});

window.addEventListener("graft.context-picker", (event) => {
  const detail = (event as CustomEvent).detail;
  const message =
    detail.kind === "list"
      ? { kind: "graft.native.list-context-tabs" }
      : { kind: "graft.native.capture-page", tabId: detail.tabId };
  void chrome.runtime.sendMessage(message).then(detail.resolve, detail.reject);
});

window.addEventListener("graft.page-tool", (event) => {
  const detail = (event as CustomEvent).detail;
  void chrome.runtime
    .sendMessage({ kind: "graft.native.page-tool", tool: detail.tool })
    .then(detail.resolve, detail.reject);
});
